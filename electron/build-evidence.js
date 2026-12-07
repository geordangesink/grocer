'use strict'

const fs = process.versions.electron ? require('original-fs') : require('node:fs')
const path = require('node:path')
const yauzl = require('yauzl')
const { buildDrive, channelMap } = require('./channels')

const disk = fs.promises
const manifestLimit = 2 * 1024 ** 2

function updateLink(value) {
  const drive = buildDrive(value)
  if (!drive) return null
  const pin = /^pear:\/\/(\d+)\.(\d+)\./.exec(value)
  return pin ? 'pear://' + Number(pin[1]) + '.' + Number(pin[2]) + '.' + drive.slice(7) : drive
}

function channelName(value) {
  return typeof value === 'string' && /^[a-z][a-z0-9_-]*$/i.test(value) ? value.toLowerCase() : null
}

async function jsonFile(dir, name, optional = false) {
  const file = path.join(dir, name)
  const info = await disk.lstat(file).catch(err => {
    if (err.code === 'ENOENT' && optional) return null
    throw err
  })
  if (!info) return null
  if (!info.isFile() || info.size > manifestLimit) throw new Error('Invalid ' + name + '.')
  const raw = await disk.readFile(file)
  const data = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''))
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid ' + name + '.')
  return { data, raw }
}

async function msixInfo(file) {
  const header = Buffer.alloc(4)
  const handle = await disk.open(file)
  try { await handle.read(header, 0, 4, 0) } finally { await handle.close() }
  if (header.readUInt32LE(0) !== 0x04034b50) return {}
  const zip = await yauzl.openPromise(file, { strictFileNames: true })
  const info = {}
  try {
    if (zip.entryCount > 150000) throw new Error('Too many files in the Windows package.')
    for await (const entry of zip.eachEntry()) {
      const match = /^(?:app\/)?resources\/app\/(package|build)\.json$/i.exec(entry.fileName)
      const identity = /^AppxManifest\.xml$/i.test(entry.fileName)
      if (!identity && !match) continue
      if (entry.uncompressedSize > manifestLimit) throw new Error('Invalid manifest in Windows package.')
      const stream = await zip.openReadStreamPromise(entry)
      const chunks = []
      for await (const chunk of stream) chunks.push(chunk)
      const text = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '')
      if (identity) {
        const tag = /<Identity\b[^>]*>/i.exec(text)?.[0]
        const arch = /\bProcessorArchitecture\s*=\s*["'](arm64|x64)["']/i.exec(tag || '')?.[1]
        if (arch) info.arch = 'win32-' + arch.toLowerCase()
      } else {
        const name = match[1].toLowerCase()
        if (Object.hasOwn(info, name)) throw new Error('Ambiguous manifest in Windows package.')
        info[name] = JSON.parse(text)
      }
    }
  } finally { zip.close() }
  return info
}

async function macInfo(file) {
  const dir = path.join(file, 'Contents', 'Resources', 'app')
  const real = await disk.realpath(dir).catch(err => {
    if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err
  })
  if (!real) return {}
  const relative = path.relative(await disk.realpath(file), real)
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('External Electron resources directory.')
  const [pkg, build] = await Promise.all([jsonFile(real, 'package.json', true), jsonFile(real, 'build.json', true)])
  return { package: pkg?.data, build: build?.data }
}

function mappedChannel(map, link) {
  if (!map || !link || typeof map !== 'object' || Array.isArray(map)) return null
  const drive = buildDrive(link)
  const names = Object.entries(map).filter(([name, value]) => name !== 'default' && buildDrive(value) === drive)
  return names.length === 1 ? channelName(names[0][0]) : null
}

async function inspectInputs(inputs, run = {}, attested = new Map()) {
  const links = new Set(), labels = new Set(), sources = new Set()
  let complete = inputs.length > 0, unresolvedPackage = false, packaged = null
  for (const [arch, file] of inputs) {
    const binary = arch.startsWith('darwin-') && file.endsWith('.app') ? await macInfo(file)
      : arch.startsWith('win32-') && file.toLowerCase().endsWith('.msix') ? await msixInfo(file) : {}
    if (binary.arch && binary.arch !== arch) throw new Error('Windows package architecture differs from the selected build.')
    const pkg = binary.package, metadata = attested.get(arch)
    if (pkg?.name && pkg.version) {
      if (packaged && ['name', 'productName', 'version'].some(key => (packaged[key] ?? '') !== (pkg[key] ?? ''))) {
        throw new Error('The packaged applications have different names or versions.')
      }
      packaged ||= pkg
    }
    const embedded = updateLink(pkg?.upgrade), recorded = updateLink(metadata?.upgrade), runLink = updateLink(run.upgrade)
    const unresolved = pkg && !embedded
    const link = unresolved ? null : embedded || recorded || runLink
    if (unresolved) unresolvedPackage = true
    if (!link) complete = false
    if (!unresolved) {
      if (embedded && recorded && embedded !== recorded) throw new Error('The packaged application and its artifact metadata report different update links.')
      if (link) links.add(link)
      if (embedded) sources.add('Packaged app')
      else if (recorded) sources.add('Artifact metadata')
      else if (runLink) sources.add('Build metadata')
    }
    const label = (pkg && mappedChannel(channelMap(pkg), link)) || mappedChannel(run.upgrades, link) ||
      channelName(binary.build?.channel) || channelName(metadata?.channel) || channelName(run.channel)
    if (label) labels.add(label)
  }
  if (links.size > 1) throw new Error('The selected build artifacts report different update links. Prepare matching builds for a single update channel.')
  const buildEvidence = { link: [...links][0] || null, channel: labels.size === 1 ? [...labels][0] : null, source: [...sources].join(' and ') || null, complete }
  if (unresolvedPackage) buildEvidence.unresolvedPackage = true
  return { buildEvidence, packaged }
}

module.exports = { inspectInputs, jsonFile, msixInfo, updateLink }
