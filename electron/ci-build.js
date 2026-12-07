'use strict'

const fs = process.versions.electron ? require('original-fs') : require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { extract } = require('./ci-archive')
const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
const { inspectInputs, jsonFile, msixInfo, updateLink } = require('./build-evidence')
const { channelMap } = require('./channels')

const exec = promisify(execFile)

const disk = fs.promises
const desktopArch = /^(darwin|linux|win32)-(arm64|x64)$/
const mobileArch = /^(ios-arm64|ios-(?:arm64|x64)-simulator|android-arm64)$/
const versionFormat = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

function planBuild(artifacts, platform) {
  const builds = [], stages = []
  for (const artifact of artifacts) {
    if (artifact.expired) continue
    const name = artifact.name.toLowerCase()
    if (/(?:^|[._-])(?:unsigned|symbols|debug|logs|metadata|dsym)(?:[._-]|$)/.test(name)) continue
    const isMobile = /(?:^|[-_])mobile(?:[-_]|$)/.test(name)
    if (/(?:^|[-_])stage$/.test(name) && isMobile === (platform === 'mobile')) {
      stages.push({ ...artifact, arch: null, kind: 'stage' })
      continue
    }
    if (platform !== 'desktop') continue
    const match = /(?:^|[-_])(darwin|macos|linux|win32|windows)[-_](arm64|x64)(?:[-_.](app\.zip|appimage|msix))?$/.exec(name)
    if (match) {
      const os = ({ macos: 'darwin', windows: 'win32' })[match[1]] || match[1]
      const kind = ({ darwin: 'app.zip', linux: 'appimage', win32: 'msix' })[os]
      if (!match[3] || match[3] === kind) builds.push({ ...artifact, arch: os + '-' + match[2], kind })
      continue
    }
    const filename = /(?:^|[-_])(arm64|x64)\.(appimage|dmg|app\.zip)$/.exec(name)
    if (filename && (filename[2] !== 'dmg' || process.platform === 'darwin')) {
      const os = filename[2] === 'appimage' ? 'linux' : 'darwin'
      builds.push({ ...artifact, arch: os + '-' + filename[1], kind: filename[2] })
    } else if (name.endsWith('.msix')) {
      const arch = /(?:^|[-_])(?:win32[-_])?(arm64|x64)(?:[-_.]|$)/.exec(name)
      builds.push({ ...artifact, arch: arch ? 'win32-' + arch[1] : 'win32', kind: 'msix' })
    }
  }
  const eligible = builds.filter(build => build.kind !== 'dmg' || !builds.some(other => other.arch === build.arch && other.kind === 'app.zip'))
  return eligible.length ? eligible : stages
}

async function hashFile(file) {
  const hash = createHash('sha256')
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

async function treeDigest(directory) {
  const root = await disk.realpath(directory)
  const hash = createHash('sha256')
  const record = fields => hash.update(JSON.stringify(fields) + '\n')
  async function visit(dir) {
    for (const name of (await disk.readdir(dir)).sort()) {
      const file = path.join(dir, name)
      const relative = path.relative(root, file).split(path.sep).join('/')
      const stat = await disk.lstat(file)
      if (stat.isDirectory()) {
        record([relative, 'dir'])
        await visit(file)
      } else if (stat.isFile()) {
        record([relative, 'file', stat.mode & 0o111, await hashFile(file)])
      } else if (stat.isSymbolicLink()) {
        const link = await disk.readlink(file)
        const resolved = path.relative(root, await disk.realpath(file))
        const lexical = path.relative(root, path.resolve(path.dirname(file), link))
        if (path.isAbsolute(link) || [resolved, lexical].some(p => p === '..' || p.startsWith('..' + path.sep) || path.isAbsolute(p))) {
          throw new Error('External symlink in deployment: ' + relative)
        }
        record([relative, 'link', link])
      } else throw new Error('Special file in deployment: ' + relative)
    }
  }
  await visit(root)
  return hash.digest('hex')
}

async function fetchArchive(artifact, dir, download) {
  const zip = dir + '.zip'
  await download(artifact, zip)
  await extract(zip, dir)
  await disk.unlink(zip)
}

async function oneFile(dir, matches, description) {
  const files = []
  async function visit(root) {
    for (const entry of await disk.readdir(root, { withFileTypes: true })) {
      const file = path.join(root, entry.name)
      if (entry.isDirectory()) await visit(file)
      else if (entry.isFile() && matches(entry.name)) files.push(file)
    }
  }
  await visit(dir)
  if (files.length !== 1) throw new Error(`Expected one ${description} in the build artifact.`)
  return files[0]
}

function checkIdentity(source, expected) {
  for (const [field, value] of Object.entries(expected)) {
    if (value == null) continue
    const repository = field === 'repository' || field === 'buildRepository'
    const matches = repository ? String(source[field]).toLowerCase() === value.toLowerCase() : String(source[field]) === String(value)
    if (!matches) throw new Error(`Artifact ${field} does not match the selected build.`)
  }
}

async function verifyPayload(dir, file, expected, attempt) {
  const metadata = (await jsonFile(dir, 'artifact-metadata.json', true))?.data
  if (!metadata) return
  checkIdentity(metadata, expected)
  if (attempt && (!/^[1-9]\d*$/.test(metadata.runAttempt) || Number(metadata.runAttempt) > attempt)) {
    throw new Error('Artifact attempt does not match the selected run.')
  }
  const record = metadata.files?.find(item => item.name === path.basename(file))
  if (!record || record.size !== (await disk.stat(file)).size || record.sha256 !== await hashFile(file)) {
    throw new Error(`Build artifact checksum failed for ${path.basename(file)}.`)
  }
  return metadata
}

async function stageInputs(stage, platform) {
  const byArch = path.join(stage, 'by-arch')
  if (!(await disk.lstat(byArch)).isDirectory()) throw new Error('Expected by-arch in the deployment artifact.')
  const inputs = []
  for (const arch of await disk.readdir(byArch, { withFileTypes: true })) {
    if (!arch.isDirectory() || !(platform === 'mobile' ? mobileArch : desktopArch).test(arch.name)) continue
    const dir = path.join(byArch, arch.name, 'app')
    if (!(await disk.lstat(dir)).isDirectory()) throw new Error('Missing app directory for ' + arch.name)
    for (const entry of await disk.readdir(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || (!entry.isFile() && !entry.isDirectory())) continue
      const file = path.join(dir, entry.name)
      if (platform === 'mobile') {
        if (!entry.isDirectory()) continue
        const bundle = await disk.lstat(path.join(file, 'app.bundle'))
        if (!bundle.isFile() || !bundle.size) throw new Error('Missing OTA bundle for ' + arch.name)
      }
      inputs.push([arch.name, file])
    }
  }
  if (!inputs.length) throw new Error('No matching Pear builds in the deployment artifact.')
  return inputs
}

async function macApp(dir) {
  const apps = (await disk.readdir(dir, { withFileTypes: true })).filter(e => e.isDirectory() && e.name.endsWith('.app'))
  if (apps.length !== 1) throw new Error('Expected one .app bundle in the macOS artifact.')
  return path.join(dir, apps[0].name)
}

async function dmgApp(file, dir) {
  const mount = path.join(dir, 'volume')
  await disk.mkdir(mount)
  await exec('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-noautoopen', '-noautofsck', '-mountpoint', mount, file], { timeout: 120000 })
  try {
    const source = await macApp(mount)
    const dest = path.join(dir, path.basename(source))
    await disk.cp(source, dest, { recursive: true, verbatimSymlinks: true })
    await treeDigest(dest)
    return dest
  } finally {
    await exec('/usr/bin/hdiutil', ['detach', mount], { timeout: 60000 }).catch(() =>
      exec('/usr/bin/hdiutil', ['detach', '-force', mount], { timeout: 60000 }))
  }
}

async function desktopInput(build, dir, expected, attempt) {
  const ext = build.kind === 'app.zip' ? '.zip' : '.' + build.kind
  const file = await oneFile(dir, name => name.toLowerCase().endsWith(ext), build.kind)
  const target = build.arch === 'win32' ? (await msixInfo(file)).arch : build.arch
  if (!target) throw new Error('Could not determine the architecture in the Windows package manifest.')
  const [platform, arch] = target.split('-')
  const metadata = await verifyPayload(dir, file, { ...expected, kind: 'desktop', platform, arch,
    state: platform === 'linux' ? undefined : 'signed' }, attempt)
  let app = file
  if (build.kind === 'appimage') await disk.chmod(file, 0o755)
  if (build.kind === 'dmg') app = await dmgApp(file, dir)
  if (build.kind === 'app.zip') {
    const unpacked = path.join(dir, 'macos')
    await extract(file, unpacked)
    app = await macApp(unpacked)
  }
  return { target, app, metadata }
}

async function inspectBuildEvidence(dir, platform) {
  return (await inspectInputs(await stageInputs(dir, platform))).buildEvidence
}

async function normalizedInput(file, pkg, dir) {
  const ext = path.extname(file)
  const productName = pkg.productName || pkg.name
  const name = path.basename(file, ext)
  if (name === productName || (pkg.bin && typeof pkg.bin === 'object' && Object.hasOwn(pkg.bin, name))) return file
  if (!['.appimage', '.msix'].includes(ext.toLowerCase())) return file
  if (typeof productName !== 'string' || !productName || /[\\/:\x00-\x1f]/.test(productName) || ['.', '..'].includes(productName)) throw new Error('Invalid deployment product name.')
  const suffix = name.slice(productName.length)
  if (name.slice(0, productName.length).toLowerCase() !== productName.toLowerCase() || (suffix && !/^[-_.]/.test(suffix))) {
    throw new Error(`The runtime filename ${name} does not match the deployment product ${productName}.`)
  }
  await disk.mkdir(dir)
  const dest = path.join(dir, productName + ext)
  await disk.link(file, dest)
  return dest
}

async function publish(output, preferred, runId, digest) {
  const place = async destination => {
    const stat = await disk.lstat(destination).catch(err => { if (err.code !== 'ENOENT') throw err })
    if (!stat) {
      try {
        await disk.rename(output, destination)
        return true
      } catch (err) {
        if (!['EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EPERM', 'EISDIR'].includes(err.code)) throw err
        if (!(await disk.lstat(destination)).isDirectory()) return false
      }
    } else if (!stat.isDirectory()) {
      return false
    }
    try { return await treeDigest(destination) === digest } catch { return false }
  }
  if (await place(preferred)) return preferred
  const alternate = preferred + '-run-' + runId + '-' + digest.slice(0, 16)
  if (await place(alternate)) return alternate
  throw new Error(`The prepared build folder has been changed. Move ${alternate} before preparing this selection again.`)
}

async function prepareBuild({ target, version, runId, workflow, attempt, artifacts, allArtifacts, download, pear, validate, onAssemble }) {
  if (typeof version !== 'string' || version.length > 128 || !versionFormat.test(version)) throw new Error('Enter the release version, for example 1.2.3.')
  if (!Number.isSafeInteger(runId) || runId < 1) throw new Error('Invalid workflow run ID.')
  const { platform } = target
  const available = planBuild(allArtifacts, platform)
  const selected = artifacts.map(a => available.find(item => item.id === a.id))
  if (!selected.length || selected.some(a => !a)) throw new Error('Select available build artifacts for this target.')
  if (new Set(selected.map(a => a.arch)).size !== selected.length) throw new Error('Select one build per architecture.')
  const project = await disk.realpath(target.path)
  const local = await jsonFile(project, 'package.json')
  const dist = path.join(project, 'dist')
  await disk.mkdir(dist, { recursive: true })
  if (!(await disk.lstat(dist)).isDirectory()) throw new Error('The project dist path must be a directory.')
  const temp = await disk.mkdtemp(path.join(dist, '.grocer-build-'))
  const output = path.join(temp, 'output'), destination = path.join(dist, version)
  try {
    const metadata = allArtifacts.find(a => !a.expired && a.name.toLowerCase() === platform + '-source-metadata') ||
      allArtifacts.find(a => !a.expired && a.name.toLowerCase() === 'source-metadata')
    let source, manifest, config, releaseManifest
    const attested = new Map()
    if (metadata) {
      const dir = path.join(temp, 'source')
      await fetchArchive(metadata, dir, download)
      source = (await jsonFile(dir, 'source.json')).data
      checkIdentity(source, { version })
      manifest = await jsonFile(dir, 'source-package.json', true)
      releaseManifest = manifest
      config = await jsonFile(dir, 'pear.json', true)
    }
    const buildRepository = workflow && new URL(workflow).pathname.split('/').slice(1, 3).join('/')
    const expected = { version, runId, buildRepository, repository: source?.repository, commit: source?.commit }
    const inputs = []
    for (const [index, build] of selected.entries()) {
      const dir = path.join(temp, 'artifact-' + index)
      await fetchArchive(build, dir, download)
      if (build.kind !== 'stage') {
        const { target, app, metadata } = await desktopInput(build, dir, expected, attempt)
        if (inputs.some(([arch]) => arch === target)) throw new Error('Select one build per architecture.')
        inputs.push([target, app])
        attested.set(target, metadata)
        continue
      }
      const file = await oneFile(dir, n => /\.(tar\.gz|tgz)$/i.test(n), 'stage tarball')
      const bundledSource = (await jsonFile(dir, 'source.json', true))?.data
      if (bundledSource) {
        checkIdentity(bundledSource, { version, repository: source?.repository, commit: source?.commit })
        const sourceLink = updateLink(source?.upgrade), bundledLink = updateLink(bundledSource.upgrade)
        if (sourceLink && bundledLink && sourceLink !== bundledLink) throw new Error('The deployment artifact reports a different update link from the build metadata.')
      }
      const release = { ...expected,
        repository: bundledSource?.repository || expected.repository, commit: bundledSource?.commit || expected.commit }
      if (platform === 'mobile') Object.assign(release, { kind: 'updates', platform: 'mobile' })
      const metadata = await verifyPayload(dir, file, release, attempt)
      const stage = path.join(dir, 'stage')
      await extract(file, stage)
      manifest = await jsonFile(stage, 'package.json')
      config = await jsonFile(stage, 'pear.json', platform !== 'mobile') || config
      const entries = await stageInputs(stage, platform)
      for (const [arch] of entries) attested.set(arch, metadata)
      inputs.push(...entries)
      source = { ...source, ...bundledSource }
      if (platform === 'mobile') releaseManifest = manifest
    }
    const run = { upgrade: updateLink(source?.upgrade) || (platform === 'mobile' ? updateLink(releaseManifest?.data.upgrade) : null),
      channel: source?.channel, upgrades: releaseManifest && channelMap(releaseManifest.data) }
    const { buildEvidence, packaged } = await inspectInputs(inputs, run, attested)
    if (!manifest && packaged) manifest = { data: packaged, raw: JSON.stringify(packaged, null, 2) + '\n' }
    manifest ||= local
    const projectName = local.data.name || local.data.productName
    for (const data of [manifest.data, packaged].filter(Boolean)) {
      if (!projectName || (data.name || data.productName) !== projectName || data.version !== version) {
        throw new Error(`The deployment manifest must match ${projectName || 'this project'} ${version}. Check out that version or use a run with a matching source manifest.`)
      }
    }
    config ||= await jsonFile(project, 'pear.json', platform === 'desktop')
    const pkgFile = path.join(temp, 'package.json')
    const deployment = { ...manifest.data }
    if (buildEvidence.complete) deployment.upgrade = buildEvidence.link
    if (packaged?.productName) deployment.productName = packaged.productName
    const raw = deployment.upgrade !== manifest.data.upgrade || deployment.productName !== manifest.data.productName
      ? JSON.stringify(deployment, null, 2) + '\n' : manifest.raw
    await disk.writeFile(pkgFile, raw)
    const args = ['build', '--json', '--package', pkgFile, '--target', output]
    if (config) {
      const configFile = path.join(temp, 'pear.json')
      await disk.writeFile(configFile, config.raw)
      args.push('--config', configFile)
    }
    for (const [arch, file] of inputs) {
      const input = platform === 'desktop'
        ? await normalizedInput(file, deployment, path.join(temp, 'pear-' + arch)) : file
      args.push('--' + arch + (platform === 'desktop' ? '-app' : ''), input)
    }
    onAssemble?.()
    const result = await pear.run(args, { cwd: temp, timeout: 0 })
    if (!result.final?.success) throw new Error('Pear did not confirm the build completed.')
    const details = await validate(output, platform)
    const archs = [...new Set(inputs.map(([arch]) => arch))].sort()
    if (details.version !== version || JSON.stringify(details.platforms) !== JSON.stringify(archs)) {
      throw new Error('Pear assembled different platforms or a different version than requested.')
    }
    const digest = await treeDigest(output)
    const saved = await publish(output, destination, runId, digest)
    return { ...details, path: saved, digest, buildEvidence }
  } finally { await disk.rm(temp, { recursive: true, force: true, maxRetries: 3 }) }
}

module.exports = { hashFile, planBuild, prepareBuild, treeDigest, inspectBuildEvidence }
