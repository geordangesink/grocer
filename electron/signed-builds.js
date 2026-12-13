'use strict'

const fs = process.versions.electron ? require('original-fs') : require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { extract } = require('./ci-archive')
const { hashFile } = require('./ci-build')
const { parseWorkflow } = require('./github-actions')
const { projectDisplay, saveDisplay } = require('./catalog-package')

const disk = fs.promises
const filenames = { ios: 'app.ipa', android: 'app.apk' }
const catalogName = 'grocer-releases.json'
const hostedGateway = 'https://realpainpoints.com/grocer'
const catalogFiles = new Set(['/' + catalogName, '/package.json', '/icon.png'])

function installGateway(target) {
  if (target.signedGateway !== undefined) return target.signedGateway
  // An interrupted stage created before the hosted default used a phone-local manifest.
  if (target.signedPublishing) return null
  return target.signedCatalog?.iosGateway || hostedGateway
}

function platformOf(name) {
  return /^grocer-(ios|android)$/.exec(name)?.[1]
}

function installerArtifact(item) {
  const arch = platformOf(item.name)
  return arch ? { ...item, arch, kind: 'installer' } : item
}

function gatewayUrl(input) {
  if (input === '') return null
  let url
  try { url = new URL(input) } catch {}
  if (!url || url.protocol !== 'https:' || !url.hostname || url.username || url.password || /[?#\\\x00-\x1f\x7f]/.test(input) || url.href.length > 256) {
    throw new Error('Enter an HTTPS gateway URL without credentials, a query, or a fragment.')
  }
  return url.href.replace(/\/+$/, '')
}

function readRelease(data, platform) {
  if (!data || typeof data !== 'object') throw new Error('Expected signed release metadata.')
  const { schema, title, version, build, appId, sha256, size, distribution } = data
  const filename = filenames[platform]
  if (schema !== 1 || data.platform !== platform || !filename || data.filename !== filename ||
      ![title, version, build, appId].every(value => typeof value === 'string' && value.trim() && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value)) ||
      !/^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9_-]+)+$/.test(appId) ||
      typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256) || !Number.isSafeInteger(size) || size <= 0 || size > 4 * 1024 ** 3 ||
      (platform === 'ios' && !['ad-hoc', 'enterprise'].includes(distribution))) {
    throw new Error('Invalid signed ' + platform + ' release metadata.')
  }
  return { platform, version, build, appId, title, path: '/builds/' + sha256 + '/' + filename, sha256, size,
    ...(platform === 'ios' ? { distribution } : {}) }
}

async function verifyFile(file, entry) {
  const stat = await disk.lstat(file)
  if (!stat.isFile() || stat.size !== entry.size || await hashFile(file) !== entry.sha256) {
    throw new Error('The ' + entry.platform + ' build does not match its release digest. Prepare the artifacts again.')
  }
}

function mergedReleases(existing, selected) {
  const result = new Map()
  for (const entry of [...selected, ...existing]) {
    const match = result.get(entry.sha256)
    if (!match) result.set(entry.sha256, entry)
    else if (JSON.stringify(match) !== JSON.stringify(entry)) throw new Error('The same package was supplied with conflicting release metadata.')
  }
  return [...result.values()]
}

class SignedBuilds {
  constructor(workspace) {
    this.ws = workspace
    this.root = path.join(path.dirname(workspace.file), 'signed-builds')
  }

  target(id) {
    const target = this.ws.target(id)
    if (target.platform !== 'mobile') throw new Error('Select a mobile project to manage signed builds.')
    return target
  }

  workflow(id, url) {
    const target = this.target(id)
    const workflow = url === undefined ? target.signedWorkflow :
      [target.signedWorkflow, target.workflow].find(connection => connection?.url === url)
    if (!workflow) throw new Error('Add the workflow that builds signed mobile packages.')
    return parseWorkflow(workflow.url)
  }

  setWorkflow(id, url) {
    this.target(id)
    return this.ws.job(id, 'Saving signed workflow', async target => {
      const signedWorkflow = url === null ? null : parseWorkflow(url)
      if (target.signedWorkflow?.url === signedWorkflow?.url) return
      if (target.signedPublishing) throw new Error('Resume staging the signed build before changing its workflow.')
      await this.ws.updateWorkflow(target, { signedWorkflow })
    })
  }

  setGateway(id, input) {
    this.target(id)
    return this.ws.job(id, 'Saving iOS gateway', target => {
      if (target.signedPublishing) throw new Error('Resume staging the signed build before editing its gateway.')
      this.ws.patchTarget(id, { signedGateway: gatewayUrl(input) })
    })
  }

  runs(id, page = 1) {
    return this.ws.builds.github.runs(this.workflow(id), page)
  }

  async artifacts(id, runId, workflowUrl) {
    const entries = await this.ws.builds.github.artifacts(this.workflow(id, workflowUrl), runId)
    return entries.map(installerArtifact)
  }

  async prepare(id, runId, artifactIds, workflowUrl) {
    const workflow = this.workflow(id, workflowUrl)
    const ws = this.ws, github = ws.builds.github
    return ws.job(id, 'Preparing signed builds', async target => {
      if (target.signedPublishing) throw new Error('Resume staging the current signed build before preparing another one.')
      const run = await github.run(workflow, runId)
      if (run.status !== 'completed' || run.conclusion !== 'success') throw new Error('Choose a successful signed build run.')
      if (!Array.isArray(artifactIds) || !artifactIds.length || artifactIds.length > 2) throw new Error('Select an iOS or Android package.')
      const available = await this.artifacts(id, runId, workflow.url)
      const selected = available.filter(item => item.kind === 'installer' && !item.expired && artifactIds.includes(item.id))
      if (selected.length !== artifactIds.length || new Set(selected.map(item => item.arch)).size !== selected.length) throw new Error('Choose one available artifact per platform from this run.')
      const controller = new AbortController()
      if (ws.closing) throw new Error('Grocer is closing.')
      const temp = await disk.mkdtemp(path.join(ws.snapshots, 'signed-'))
      ws.builds.downloads.add(controller)
      const releases = []
      const local = path.join(this.root, id)
      let display
      const getDisplay = () => (display ||= projectDisplay(target.path))
      try {
        for (const item of selected) {
          const progress = (downloaded, total) => {
            const previous = ws.builds.progress.get(id)
            const time = Date.now()
            if (previous?.name === item.name && downloaded !== total && previous.time + 900 > time) return
            ws.builds.progress.set(id, { name: item.name, downloaded, total, time })
            ws.notify()
          }
          const archive = await github.download(workflow, run.id, item, temp, progress, run.attempt, controller.signal)
          const dir = path.join(temp, item.arch)
          await extract(archive, dir, { 'release.json': 16384, [filenames[item.arch]]: 4 * 1024 ** 3 })
          const files = await disk.readdir(dir, { withFileTypes: true })
          if (files.length !== 2 || !files.every(file => file.isFile() && [filenames[item.arch], 'release.json'].includes(file.name))) {
            throw new Error('Expected release.json and ' + filenames[item.arch] + ' in ' + item.name + '.')
          }
          const manifest = path.join(dir, 'release.json')
          const entry = readRelease(JSON.parse(await disk.readFile(manifest, 'utf8')), item.arch)
          const file = path.join(dir, filenames[item.arch])
          await verifyFile(file, entry)
          const folder = path.join(local, entry.sha256)
          await disk.mkdir(folder, { recursive: true, mode: 0o700 })
          await disk.rename(file, path.join(folder, filenames[item.arch]))
          await saveDisplay(folder, entry.version, getDisplay)
          releases.push(entry)
        }
        mergedReleases(target.signedCatalog?.releases || [], releases)
        const prepared = { id: randomUUID(), workflowUrl: workflow.url, runId: run.id, attempt: run.attempt, releases }
        ws.patchTarget(id, { signedPrepared: prepared })
        return prepared
      } finally {
        ws.builds.downloads.delete(controller)
        ws.builds.progress.delete(id)
        await disk.rm(temp, { recursive: true, force: true })
        await this.prune(this.target(id))
      }
    })
  }

  async prune(target) {
    const keep = new Set([...(target.signedCatalog?.releases || []), ...(target.signedPrepared?.releases || [])].map(entry => entry.sha256))
    const local = path.join(this.root, target.id)
    const folders = await disk.readdir(local).catch(err => { if (err.code === 'ENOENT') return []; throw err })
    for (const name of folders) {
      if (/^[0-9a-f]{64}$/.test(name) && !keep.has(name)) await disk.rm(path.join(local, name), { recursive: true, force: true })
    }
  }

  async stage(id, preparedId) {
    this.target(id)
    const ws = this.ws
    return ws.job(id, 'Staging signed builds', async target => {
      const prepared = target.signedPrepared
      const catalog = target.signedCatalog || { releases: [] }
      const iosGateway = installGateway(target)
      const publishCatalog = !prepared && !preparedId && catalog.verlink && (!catalog.displayVersion || iosGateway !== (catalog.iosGateway || null))
      if (!publishCatalog && (!prepared || prepared.id !== preparedId ||
          ![target.workflow?.url, target.signedWorkflow?.url].includes(prepared.workflowUrl))) {
        throw new Error('Prepare the selected signed builds first.')
      }
      const releases = mergedReleases(catalog.releases, prepared?.releases || [])
      const name = ws.data.apps.find(app => app.targets.some(t => t.id === id)).name
      const title = name.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 256) || releases[0].title
      const includeDisplay = !target.signedPublishing || !!target.signedPublishingDisplay
      let previous = catalog.previous
      if (includeDisplay && catalog.verlink && (!catalog.displayVersion || title !== catalog.title || iosGateway !== (catalog.iosGateway || null) ||
          releases.some((release, i) => release.sha256 !== catalog.releases[i]?.sha256))) {
        const [fork, length] = catalog.verlink.slice(7).split('.').map(Number)
        previous = { fork, length }
      }
      const temp = await disk.mkdtemp(path.join(ws.snapshots, 'signed-stage-'))
      let display
      const getDisplay = () => (display ||= projectDisplay(target.path))
      try {
        for (const entry of releases) {
          const filename = filenames[entry.platform]
          const buildDir = path.join(this.root, id, entry.sha256)
          const source = path.join(buildDir, filename)
          await verifyFile(source, entry)
          const folder = path.join(temp, 'builds', entry.sha256)
          await disk.mkdir(folder, { recursive: true })
          await disk.copyFile(source, path.join(folder, filename), fs.constants.COPYFILE_FICLONE)
          if (includeDisplay) {
            const metadata = await saveDisplay(buildDir, entry.version, getDisplay)
            const pkg = path.join(metadata, 'package.json')
            await disk.copyFile(pkg, path.join(folder, 'package.json'))
            if (entry === releases[0]) {
              await disk.copyFile(pkg, path.join(temp, 'package.json'))
              await disk.copyFile(path.join(metadata, 'icon.png'), path.join(temp, 'icon.png')).catch(error => {
                if (error.code !== 'ENOENT') throw error
              })
            }
          }
        }
        const manifest = JSON.stringify({ schema: 1, title, ...(iosGateway ? { iosGateway } : {}), ...(previous ? { previous } : {}), releases }) + '\n'
        if (Buffer.byteLength(manifest) > 4 * 1024 ** 2) throw new Error('The mobile catalog exceeds 4 MiB.')
        await disk.writeFile(path.join(temp, catalogName), manifest)
        const link = catalog.link || await ws.touchDrive()
        if (!catalog.link) ws.patchTarget(id, { signedCatalog: { ...catalog, link } })
        await ws.pear.assertWritable(link)
        const preview = await ws.pear.stage(temp, link, true, { skipPackageJson: true, trackPaths: catalogFiles })
        if (catalog.verlink && catalog.verlink !== preview.base && !(target.signedPublishing && !preview.totalChanges)) {
          throw new Error('The catalog drive has changed outside Grocer. Staging stopped to preserve its contents.')
        }
        if (preview.counts.remove !== preview.changes.filter(change => change.type === 'remove' && change.path === '/icon.png').length ||
            preview.counts.change !== preview.changes.filter(change => change.type === 'change' && catalogFiles.has(change.path)).length) {
          throw new Error('Staging would replace a signed package or remove files from the catalog.')
        }
        if (!target.signedPublishing) ws.patchTarget(id, { signedPublishing: preparedId || 'gateway', signedPublishingDisplay: true, signedGateway: iosGateway })
        let result = preview
        if (preview.totalChanges) {
          try { result = await ws.pear.stage(temp, link, false, { skipPackageJson: true }) }
          catch (error) {
            const observed = await ws.pear.stage(temp, link, true, { skipPackageJson: true }).catch(() => null)
            if (observed?.base === preview.base) ws.patchTarget(id, { signedPublishing: null, signedPublishingDisplay: null })
            throw error
          }
        }
        if (result.base !== preview.base) throw new Error('The catalog changed during staging. Check the drive and retry.')
        const next = { link, iosGateway, verlink: result.verlink || result.base, releases, stagedAt: new Date().toISOString(),
          ...(includeDisplay ? { displayVersion: 1, title, previous } : {}) }
        ws.patchTarget(id, { signedCatalog: next, signedPublishing: null, signedPublishingDisplay: null, signedPrepared: null })
        this.seed(id, true)
        return next
      } finally { await disk.rm(temp, { recursive: true, force: true }) }
    })
  }

  seed(id, start) {
    const { signedCatalog } = this.target(id)
    if (!signedCatalog?.verlink) throw new Error('Stage at least one signed build before seeding the catalog.')
    if (!start) return this.ws.stopDriveSeed(signedCatalog.link)
    const state = this.ws.startDriveSeed(signedCatalog.link)
    if (signedCatalog.iosGateway === hostedGateway) {
      const release = signedCatalog.releases?.find(entry => entry.platform === 'ios')
      if (release) {
        const key = encodeURIComponent(signedCatalog.link.slice(7))
        const digest = encodeURIComponent(release.sha256)
        // The installer can also request this manifest on demand if the gateway is offline.
        void fetch(`${hostedGateway}/v1/${key}/manifest/${digest}.plist`, {
          method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(30000)
        }).catch(() => {})
      }
    }
    return state
  }
}

module.exports = { SignedBuilds, installerArtifact, installGateway }
