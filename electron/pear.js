'use strict'

const { spawn, execFile } = require('node:child_process')
const { access, mkdir } = require('node:fs/promises')
const { constants } = require('node:fs')
const { createInterface } = require('node:readline')
const { promisify } = require('node:util')
const os = require('node:os')
const path = require('node:path')

const exec = promisify(execFile)
const driveKey = '[ybndrfg8ejkmcpqxot1uwisza345h769]{51}[yo]'
const isDrive = value => typeof value === 'string' && new RegExp('^pear://' + driveKey + '$').test(value)
const isRevision = (value, drive) => typeof value === 'string' &&
  new RegExp('^pear://\\d+\\.\\d+\\.' + driveKey + '$').test(value) && value.endsWith('.' + drive.slice(7))

function installOrigin(input) {
  const link = typeof input === 'string' ? input.trim().replace(/\/$/, '').toLowerCase() : ''
  if (isDrive(link) || /^pear:\/\/[a-f0-9]{64}$/.test(link)) return link
  if (/^pear:\/\/\d+\.\d+\./.test(link)) {
    throw new Error('Pear installs the current release. Use the unversioned drive link.')
  }
  throw new Error('Enter a pear:// drive link without a path, query, or fragment.')
}

async function discover(configuredPath) {
  const home = os.homedir()
  const name = process.platform === 'win32' ? 'pear.exe' : 'pear'
  const dirs = [...(process.env.PATH || '').split(path.delimiter), path.join(home, '.local', 'bin'),
    '/opt/homebrew/bin', '/usr/local/bin', path.join(home, 'AppData', 'Local', 'Programs', 'pear')]
  const candidates = configuredPath ? [configuredPath] : [...new Set(dirs.filter(path.isAbsolute).map(dir => path.join(dir, name)))]
  for (const binary of candidates) {
    try {
      await access(binary, constants.X_OK)
      const { stdout } = await exec(binary, ['-v'], { timeout: 8000, windowsHide: true })
      const version = stdout.match(/(?:SemVer=|\/ v)(\d+\.\d+\.\d+[^\s]*)/)?.[1]
      if (version) return { available: true, path: binary, version, error: null }
    } catch {}
  }
  return { available: false, path: configuredPath || null, version: null,
    error: configuredPath ? 'The selected executable could not report its Pear version.' : 'Locate your installed Pear executable.' }
}

class Pear {
  constructor() {
    this.children = new Set()
    this.status = { available: false, path: null, version: null, error: 'Checking Pear…' }
  }

  start(args, { onEvent = () => {}, timeout = 60000, cwd } = {}) {
    if (this.closed) throw new Error('Grocer is closing.')
    if (!this.status.available) throw new Error('Connect an installed Pear executable first.')
    const child = spawn(this.status.path, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], cwd })
    this.children.add(child)
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    let failure, diagnostic = '', stopped = false
    const stop = () => {
      stopped = true
      child.kill()
      const force = setTimeout(() => { if (this.children.has(child)) child.kill('SIGKILL') }, 1500)
      force.unref()
    }
    lines.on('line', line => {
      let event
      try { event = JSON.parse(line) } catch {
        if (line.trim()) diagnostic = line.trim().slice(0, 500)
        return
      }
      if (event?.tag === 'error' || event?.data?.success === false) {
        failure ||= event.data?.message || event.data?.code || 'Pear reported an error.'
      }
      if (typeof event?.tag === 'string') {
        try { onEvent(event.tag, event.data) }
        catch { failure = 'Pear returned an unreadable ' + event.tag + ' event.' }
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', data => { diagnostic = (diagnostic + data).slice(-1600) })
    const timer = timeout && setTimeout(() => {
      failure = 'Pear timed out. Check your connection and try again.'
      child.kill('SIGKILL')
    }, timeout)
    const done = new Promise((resolve, reject) => {
      child.once('error', err => { failure = err.message })
      child.once('close', code => {
        clearTimeout(timer)
        this.children.delete(child)
        if (stopped) return resolve()
        if (failure || code !== 0) return reject(new Error(failure || diagnostic.trim().split('\n')[0] || 'Pear exited before completing the operation.'))
        resolve()
      })
    })
    return { done, stop }
  }

  async run(args, options) {
    const events = {}
    await this.start(args, { ...options, onEvent: (tag, data) => { events[tag] = data ?? true } }).done
    return events
  }

  async install(input, onStatus = () => {}) {
    const link = installOrigin(input)
    if (this.closed) throw new Error('Grocer is closing.')
    if (!this.status.available) throw new Error('Connect an installed Pear executable first.')
    // pear-install moves macOS bundles into this folder and expects it to exist.
    if (process.platform === 'darwin') await mkdir(path.join(os.homedir(), 'Applications'), { recursive: true })
    const status = { host: '', bytes: 0, speed: 0, peers: 0, app: '' }
    const apps = []
    let final
    await this.start(['install', '--json', link], {
      timeout: 0,
      onEvent(tag, data) {
        if (tag === 'installing') status.host = data.host
        else if (tag === 'stats') {
          status.bytes = data.download?.bytes ?? 0
          status.speed = data.download?.speed ?? 0
          status.peers = data.peers ?? 0
        } else if (tag === 'app') {
          if (typeof data.app !== 'string' || !data.app ||
              !(typeof data.dest === 'string' && path.isAbsolute(data.dest) ||
                process.platform === 'win32' && data.dest === null)) throw new Error('Invalid install target')
          status.app = data.app
          apps.push({ name: data.app, version: data.version || '', destination: data.dest })
        } else {
          if (tag === 'final') final = data
          return
        }
        onStatus({ ...status })
      }
    }).done
    if (final?.success !== true || !apps.length || final.installed !== apps.length) {
      throw new Error('Pear did not confirm a completed installation.')
    }
    for (const { destination } of apps) {
      if (destination) {
        try { await access(destination) }
        catch { throw new Error('Could not verify the installed file at ' + destination + '.') }
      }
    }
    const existing = (final.exists || []).map(target => target.dest || target.filename + target.ext)
    return { installed: final.installed, apps, existing }
  }

  async assertWritable(link) {
    let writable = false
    await this.start(['cores', '--all-cores', '--json'], {
      onEvent(tag, core) {
        if (tag === 'core' && core?.link === link && !core.blobs) writable = core.writable === true
      }
    }).done
    if (!writable) throw new Error('This Pear installation does not own the selected drive.')
  }

  async stage(dir, link, dryRun, { skipPackageJson = false, trackPaths } = {}) {
    const changes = [], counts = { add: 0, change: 0, remove: 0 }
    let base, verlink, complete = false
    const flags = dryRun ? ['--dry-run', '--json'] : ['--json']
    if (skipPackageJson) flags.push('--skip-package-json')
    await this.start(['stage', ...flags, link, dir], { cwd: dir, timeout: dryRun ? 180000 : 0,
      onEvent(tag, data) {
        if (tag === 'staging') base = data.verlink
        if (tag === 'addendum') verlink = data.verlink
        if (tag === 'complete') complete = true
        if (tag !== 'byte-diff') return
        const type = { '-1': 'remove', '0': 'change', '1': 'add' }[data.type]
        if (!type) return
        counts[type]++
        if (changes.length < 1000 || trackPaths?.has(data.message)) changes.push({ type, path: data.message })
      }
    }).done
    if (!complete || !isRevision(base, link) || (!dryRun && !isRevision(verlink, link))) {
      throw new Error('Pear did not return the expected stage revision. Inspect the drive before retrying.')
    }
    return { base, verlink, changes, counts, totalChanges: counts.add + counts.change + counts.remove }
  }

  close() {
    this.closed = true
    for (const child of this.children) child.kill()
  }
}

module.exports = { Pear, discover, isDrive }
