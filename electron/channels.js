'use strict'

const fs = process.versions.electron ? require('original-fs') : require('node:fs')
const { createHash, randomUUID } = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')
const os = require('node:os')
const path = require('node:path')
const { isDrive } = require('./pear')

const disk = fs.promises
const names = ['production', 'dev', 'provision']
const saving = new Set()
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const placeholder = value => typeof value === 'string' && /^(?:pear:\/\/)?(?:<[^<>]+>|\.{3})$/.test(value.trim())
const hasBuildLink = value => typeof value === 'string' && value.trim() !== '' && value.trim() !== 'pear://' && !placeholder(value)
const configured = value => value != null && (typeof value !== 'string' || hasBuildLink(value))
const isTemplatePolicy = policy => object(policy) && Array.isArray(policy.publicKeys) &&
  policy.publicKeys.length > 0 && policy.publicKeys.every(placeholder)

function encodePublicKey(bytes) {
  const alphabet = 'ybndrfg8ejkmcpqxot1uwisza345h769'
  let encoded = '', buffer = 0, bits = 0
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte
    bits += 8
    while (bits >= 5) {
      bits -= 5
      encoded += alphabet[(buffer >>> bits) & 31]
    }
  }
  return encoded + alphabet[(buffer << (5 - bits)) & 31]
}

function normalizeKey(value) {
  const key = typeof value === 'string' ? value.trim() : ''
  return /^[\da-f]{64}$/i.test(key) ? encodePublicKey(Buffer.from(key, 'hex')) : key
}

function listedPublicKey(value) {
  if (typeof value === 'string') return normalizeKey(value)
  const bytes = value?.type === 'Buffer' ? value.data : value
  if (!Array.isArray(bytes) || bytes.length !== 32 ||
      !bytes.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255)) return null
  return encodePublicKey(bytes)
}

function buildDrive(link, allowRevision = true) {
  if (typeof link !== 'string') return null
  const match = /^pear:\/\/(?:(\d+)\.(\d+)\.)?([a-zA-Z0-9]+)$/.exec(link)
  if (!match) return null
  if (match[1] && (!allowRevision || !Number.isSafeInteger(Number(match[1])) || !Number.isSafeInteger(Number(match[2])))) return null
  const drive = 'pear://' + normalizeKey(match[3])
  return isDrive(drive) ? drive : null
}

function validatePolicy(policy, selectedSignerKeys = []) {
  if (!object(policy) || typeof policy.namespace !== 'string' || !policy.namespace.trim()) {
    throw new Error('Enter a namespace for the production multisig.')
  }
  if (!Array.isArray(policy.publicKeys) || !Array.isArray(selectedSignerKeys)) throw new Error('Provide a list of public signing keys.')
  const manualKeys = policy.publicKeys.map(normalizeKey)
  if (new Set(manualKeys).size !== manualKeys.length) throw new Error('Each signer needs a different public key.')
  const publicKeys = [...new Set([...manualKeys, ...selectedSignerKeys.map(normalizeKey)])]
  if (!publicKeys.length) throw new Error('Select a signing key on this machine or add a public signing key.')
  if (publicKeys.some(key => !/^[ybndrfg8ejkmcpqxot1uwisza345h769]{51}[yo]$/.test(key))) {
    throw new Error('Enter a public signing key from Pear or Pearpen in z-base-32 or hexadecimal for each signer.')
  }
  if (!Number.isInteger(policy.quorum) || policy.quorum < 1 || policy.quorum > publicKeys.length) {
    throw new Error('The required signatures must be between one and the number of signers.')
  }
  return { namespace: policy.namespace, publicKeys, quorum: policy.quorum }
}

async function derivePolicyLink(pear, policy) {
  const multisig = validatePolicy(policy)
  const dir = await disk.mkdtemp(path.join(os.tmpdir(), 'grocer-multisig-'))
  try {
    const file = path.join(dir, 'pear.json')
    await disk.writeFile(file, JSON.stringify({ multisig }), { mode: 0o600 })
    const result = await pear.run(['multisig', 'link', '--config', file, '--json'], { cwd: dir, timeout: 12000 })
    if (!isDrive(result.final?.link)) throw new Error('Pear did not return a production multisig link.')
    return result.final.link
  } finally {
    await disk.rm(dir, { recursive: true, force: true })
  }
}

async function manifest(dir, name, optional = false) {
  const file = path.join(dir, name)
  let stat
  try { stat = await disk.lstat(file) } catch (err) {
    if (optional && err.code === 'ENOENT') return { file, text: null, mode: null, json: {} }
    throw err
  }
  const real = stat.isSymbolicLink() ? await disk.realpath(file) : file
  if (real !== file) stat = await disk.stat(real)
  if (!stat.isFile()) throw new Error(name + ' must be a regular file.')
  const text = await disk.readFile(real, 'utf8')
  let json
  try { json = JSON.parse(text.replace(/^\uFEFF/, '')) } catch {}
  if (!object(json)) throw new Error('Could not read a valid ' + name + ' in ' + dir + '.')
  return { file: real, text, mode: stat.mode & 0o7777, json }
}

function channelMap(pkg) {
  const direct = object(pkg?.upgrade) ? pkg.upgrade : {}
  const legacy = object(pkg?.grocer?.upgrades) ? pkg.grocer.upgrades : {}
  const map = { ...legacy, ...direct }
  for (const [name, value] of Object.entries(legacy)) {
    if (!configured(map[name])) map[name] = value
  }
  return map
}

async function loadChannels(dir) {
  dir = await disk.realpath(dir)
  const [packageFile, configFile] = await Promise.all([manifest(dir, 'package.json'), manifest(dir, 'pear.json', true)])
  const pkg = packageFile.json, config = configFile.json
  const format = object(pkg.upgrade) ? 'map' : 'scalar'
  const map = channelMap(pkg)
  const active = typeof pkg.upgrade === 'string' ? pkg.upgrade : null
  const channels = { format, active, activeDrive: buildDrive(active), default: buildDrive(map.default) ? map.default : null }
  for (const name of names) channels[name] = hasBuildLink(map[name]) ? buildDrive(map[name], false) || map[name] : null
  const files = [packageFile, configFile].map(({ file, mode, text }) => [file, mode, text])
  channels.revision = createHash('sha256').update(JSON.stringify(files)).digest('hex')
  return { dir, pkg, config, channels, map, packageFile, configFile }
}

function sameLink(a, b) {
  if (a === b) return true
  const drive = buildDrive(a, false)
  return drive !== null && drive === buildDrive(b, false)
}

function prepareUpgrade({ pkg, channels, map }, links, keepDefault) {
  if (pkg.upgrade != null && typeof pkg.upgrade !== 'string' && !object(pkg.upgrade)) {
    throw new Error('Fix the upgrade field in package.json before saving the channels.')
  }
  const legacy = pkg.grocer?.upgrades
  if (legacy !== undefined && !object(legacy)) {
    throw new Error('Fix the grocer.upgrades section of package.json before migrating the channels.')
  }
  if (object(pkg.upgrade) && legacy) {
    for (const [name, value] of Object.entries(legacy)) {
      const current = pkg.upgrade[name]
      if (Object.hasOwn(pkg.upgrade, name) && configured(current) && configured(value) &&
          !isDeepStrictEqual(current, value) && !sameLink(current, value)) {
        throw new Error('Resolve the conflicting ' + name + ' entries in upgrade and grocer.upgrades before saving.')
      }
    }
  }
  const upgrade = { ...map, ...links }
  for (const name of names) {
    const previous = map[name]
    if (previous != null && (typeof previous !== 'string' ||
        (name === 'production' && hasBuildLink(previous) && !buildDrive(previous, false)))) {
      throw new Error('Fix the existing ' + name + ' channel in package.json before saving.')
    }
  }
  if (hasBuildLink(channels.active) && (keepDefault || !Object.values(upgrade).some(value => sameLink(value, channels.active)))) {
    if (!channels.activeDrive) throw new Error('Fix the existing upgrade link in package.json before saving the channels.')
    if (configured(upgrade.default) && !sameLink(upgrade.default, channels.active)) {
      throw new Error('The default channel already has a different link. Keep the existing upgrade link under a named channel before saving.')
    }
    upgrade.default = channels.active
  }
  return upgrade
}

function updatedPackage(pkg, upgrade) {
  const next = { ...pkg, upgrade }
  if (pkg.grocer && Object.hasOwn(pkg.grocer, 'upgrades')) {
    next.grocer = { ...pkg.grocer }
    delete next.grocer.upgrades
    if (!Object.keys(next.grocer).length) delete next.grocer
  }
  return next
}

function updatedConfig(config, policy) {
  if (!policy) return config
  const normalized = validatePolicy(policy)
  if (Object.hasOwn(config, 'multisig') && !isTemplatePolicy(config.multisig)) {
    if (JSON.stringify(validatePolicy(config.multisig)) !== JSON.stringify(normalized)) {
      throw new Error('The project already has a different production signing policy.')
    }
    return config
  }
  return { ...config, multisig: { ...config.multisig, ...normalized } }
}

function serialize(value, original) {
  if (original === null) return JSON.stringify(value, null, 2) + '\n'
  const newline = original.includes('\r\n') ? '\r\n' : '\n'
  const indent = original.match(/\n([ \t]+)"/)?.[1] || ''
  const bom = original.startsWith('\uFEFF') ? '\uFEFF' : ''
  return bom + JSON.stringify(value, null, indent).replaceAll('\n', newline) + (original.match(/\s*$/)?.[0] || '')
}

async function prepare(dir, file, json) {
  if (JSON.stringify(file.json) === JSON.stringify(json)) return null
  const relative = path.relative(dir, file.file)
  if (relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('The manifest links to a file outside the project.')
  const temp = path.join(path.dirname(file.file), '.grocer-' + randomUUID())
  const handle = await disk.open(temp, 'wx', 0o600)
  try {
    try {
      await handle.writeFile(serialize(json, file.text))
      await handle.chmod(file.mode ?? (0o666 & ~process.umask()))
      await handle.sync()
    } finally { await handle.close() }
  } catch (err) {
    await disk.rm(temp, { force: true })
    throw err
  }
  return { temp, file }
}

async function apply(change) {
  if (change.file.text === null) await disk.link(change.temp, change.file.file)
  else await disk.rename(change.temp, change.file.file)
}

async function writeChannels(snapshot, { upgrade, policy = null }) {
  const { dir, channels, packageFile, configFile } = snapshot
  if (saving.has(dir)) throw new Error('Upgrade channels are already being saved for this checkout.')
  if (packageFile.file === configFile.file) throw new Error('package.json and pear.json must be separate files.')
  saving.add(dir)
  let packageChange, configChange, policySaved = false
  try {
    const pkg = updatedPackage(snapshot.pkg, upgrade)
    const config = updatedConfig(snapshot.config, policy)
    packageChange = await prepare(dir, packageFile, pkg)
    configChange = await prepare(dir, configFile, config)
    const current = await loadChannels(dir)
    if (current.channels.revision !== channels.revision) throw new Error('The project files changed. Refresh the channels and try again.')
    if (configChange) {
      await apply(configChange)
      policySaved = true
      const after = await loadChannels(dir)
      if (packageFile.text !== after.packageFile.text || packageFile.file !== after.packageFile.file ||
          packageFile.mode !== after.packageFile.mode || after.configFile.file !== configFile.file ||
          after.configFile.text !== serialize(config, configFile.text)) {
        throw new Error('A project file changed during setup.')
      }
    }
    if (packageChange) await apply(packageChange)
    return await loadChannels(dir)
  } catch (err) {
    if (policySaved) throw new Error('The signing policy was saved. Refresh the channels and retry. ' + err.message, { cause: err })
    throw err
  } finally {
    saving.delete(dir)
    await Promise.all([configChange, packageChange].filter(Boolean).map(change => disk.rm(change.temp, { force: true })))
  }
}

module.exports = { channelMap, loadChannels, writeChannels, validatePolicy, derivePolicyLink, isTemplatePolicy, prepareUpgrade, listedPublicKey, buildDrive }
