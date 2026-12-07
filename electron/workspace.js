'use strict'

const fs = process.versions.electron ? require('original-fs') : require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { EventEmitter } = require('node:events')
const { Pear, discover, isDrive } = require('./pear')
const { loadChannels, writeChannels, validatePolicy, derivePolicyLink, isTemplatePolicy, prepareUpgrade, listedPublicKey, buildDrive } = require('./channels')
const { WorkflowBuilds } = require('./workflow-builds')
const { SignedBuilds, installGateway } = require('./signed-builds')
const { inspectBuildEvidence } = require('./ci-build')
const { requireBuildChannel } = require('./build-channel')

const disk = fs.promises
const stopped = () => ({ status: 'stopped', peers: 0, error: null })
const targets = data => data.apps.flatMap(app => app.targets)
const now = () => new Date().toISOString()
const newTarget = (platform, folder) => ({ id: randomUUID(), platform, path: folder, devLink: null, latest: null })

async function readJson(dir, name) {
  const file = path.join(dir, name)
  try {
    const result = JSON.parse((await disk.readFile(file, 'utf8')).replace(/^\uFEFF/, ''))
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error()
    return result
  } catch {
    throw new Error(`Could not read a valid ${name} in ${dir}.`)
  }
}

async function projectMetadata(dir, pear) {
  const { pkg, config, channels, map } = await loadChannels(dir)
  const upgrade = channels.active || channels.default || channels.production
  let policy = null
  if (config.multisig && !isTemplatePolicy(config.multisig)) {
    policy = { ...validatePolicy(config.multisig), derivedLink: null, matchesUpgrade: null, error: null }
    if (pear.status.available) {
      try {
        policy.derivedLink = await derivePolicyLink(pear, policy)
        if (!channels.production && channels.activeDrive === policy.derivedLink) channels.production = policy.derivedLink
        if (channels.production) policy.matchesUpgrade = channels.production === policy.derivedLink
      } catch (err) { policy.error = err.message }
    }
  }
  const stageChannels = Object.fromEntries(Object.entries(map).map(([name, value]) => [name, buildDrive(value, false)]).filter(([name, link]) =>
    /^[a-z][a-z0-9_-]*$/i.test(name) && !['production', 'default', 'candidate', 'constructor', 'prototype'].includes(name.toLowerCase()) &&
    link && link !== buildDrive(channels.production) && link !== policy?.derivedLink))
  return { packageName: pkg.name || null, version: pkg.version || null, upgrade, channels, policy, stageChannels,
    minver: config.updates?.minver || null, error: null }
}

function assignExistingDrive(snapshot, links, { existingChannel = 'auto' }) {
  const { activeDrive } = snapshot.channels
  if (existingChannel === 'auto') {
    const mapped = Object.values(snapshot.map)
    if (activeDrive && !links.dev && ![...Object.values(links), ...mapped].some(link => buildDrive(link) === activeDrive)) links.dev = activeDrive
    return
  }
  if (!activeDrive) throw new Error('The current upgrade value does not identify a Pear drive.')
  if (existingChannel === 'separate') return
  if (existingChannel === 'production') {
    if (activeDrive !== links.production) throw new Error('This link does not match the production signing policy. Check the namespace, signers and quorum.')
    return
  }
  if (!['dev', 'provision'].includes(existingChannel)) throw new Error('Choose a channel for the existing upgrade link.')
  if (activeDrive === links.production) throw new Error('The existing link is the production multisig drive. Use it for Production.')
  links[existingChannel] = activeDrive
}

async function hasPayload(dir, mobile) {
  for (const entry of await disk.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (entry.name.startsWith('.')) continue
    const file = path.join(dir, entry.name)
    if (entry.isFile() && (!mobile || entry.name === 'app.bundle') && (await disk.stat(file)).size > 0) return true
    if (entry.isDirectory() && await hasPayload(file, mobile)) return true
  }
  return false
}

async function artifact(dir, platform) {
  const pkg = await readJson(dir, 'package.json')
  if (!pkg.version || typeof pkg.version !== 'string') throw new Error('The deployment package needs a version.')
  const byArch = path.join(dir, 'by-arch')
  const entries = await disk.readdir(byArch, { withFileTypes: true }).catch(() => [])
  const platforms = [], families = new Set()
  for (const entry of entries.filter(e => e.isDirectory())) {
    const arch = entry.name
    const desktop = /^(darwin|linux|win32)-(arm64|x64)$/.test(arch)
    const mobile = /^(ios-arm64|ios-(arm64|x64)-simulator|android-arm64)$/.test(arch)
    if (!desktop && !mobile) continue
    if (!await hasPayload(path.join(byArch, arch, 'app'), mobile)) {
      throw new Error('The ' + arch + ' app folder has no ' + (mobile ? 'app.bundle' : 'built app') + '.')
    }
    platforms.push(arch)
    families.add(desktop ? 'desktop' : 'mobile')
  }
  if (!families.has(platform)) throw new Error('Choose an assembled ' + platform + ' deployment with its build under by-arch/<platform>/app/.')
  return { path: dir, platforms: platforms.sort(), version: pkg.version, name: pkg.productName || pkg.name || path.basename(dir),
    upgrade: typeof pkg.upgrade === 'string' ? pkg.upgrade : null,
    upgradeFormat: pkg.upgrade && typeof pkg.upgrade === 'object' && !Array.isArray(pkg.upgrade) ? 'map' : 'scalar' }
}

function canRecover(intent, observation, version) {
  if (!intent || intent.version !== version || observation.totalChanges !== 0) return false
  const parse = link => /^pear:\/\/(\d+)\.(\d+)\.([a-z0-9]+)$/.exec(link)
  const original = parse(intent.base), observed = parse(observation.base)
  return !!original && !!observed && original[3] === observed[3] && original[1] === observed[1] &&
    Number(observed[2]) > 0 && (Number(observed[2]) > Number(original[2]) || intent.totalChanges === 0)
}

async function copyArtifact(source, dest) {
  const inside = file => {
    const relative = path.relative(source, file)
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
  }
  await disk.cp(source, dest, { recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE,
    async filter(file) {
      const stat = await disk.lstat(file)
      if (stat.isDirectory() || stat.isFile()) return true
      if (stat.isSymbolicLink()) {
        const link = await disk.readlink(file)
        const real = await disk.realpath(file)
        if (!path.isAbsolute(link) && inside(path.resolve(path.dirname(file), link)) && inside(real)) return true
      }
      throw new Error('The deployment contains an external link or special file: ' + path.relative(source, file))
    }
  })
}

class Workspace extends EventEmitter {
  constructor(dir) {
    super()
    this.file = path.join(dir, 'workspace.json')
    this.snapshots = path.join(dir, 'stage-previews')
    this.pear = new Pear()
    this.metadata = new Map()
    this.projectFolders = new Set()
    this.artifactFolders = new Map()
    this.previews = new Map()
    this.seeds = new Map()
    this.jobs = new Map()
    this.installJob = null
    this.driveWrites = new Set()
    this.builds = new WorkflowBuilds(this, artifact, projectMetadata)
    this.signed = new SignedBuilds(this)
    fs.mkdirSync(dir, { recursive: true })
    this.data = fs.existsSync(this.file)
      ? JSON.parse(fs.readFileSync(this.file, 'utf8'))
      : { version: 1, pearPath: null, apps: [] }
    if (this.data.version !== 1 || !Array.isArray(this.data.apps)) throw new Error('Unsupported Grocer workspace format.')
  }

  async init() {
    await disk.mkdir(this.snapshots, { recursive: true, mode: 0o700 })
    await this.cleanSnapshots()
    return this.refresh()
  }

  async cleanSnapshots() {
    const keep = new Set(targets(this.data).flatMap(target => [target.pendingStage, ...(target.unconfirmedStages || [])].map(intent => intent?.snapshotId)))
    const entries = await disk.readdir(this.snapshots).catch(() => [])
    await Promise.all(entries.filter(id => !keep.has(id)).map(id => disk.rm(path.join(this.snapshots, id), { recursive: true, force: true })))
  }

  getState() {
    return { pear: this.pear.status, desktopInstall: this.installJob?.status || null, apps: this.data.apps.map(app => ({ ...app, targets: app.targets.map(target => ({
      ...this.withDevelopmentLink(target), ...this.metadata.get(target.id), stageChannels: this.stageChannels(target),
      preparedBuild: target.preparedBuild ? this.builds.view(target, target.preparedBuild) : null,
      seed: this.seedState(this.withDevelopmentLink(target).devLink),
      signedGateway: target.platform === 'mobile' ? installGateway(target) : null,
      signedSeed: this.seedState(target.signedCatalog?.link),
      buildProgress: this.builds.progress.get(target.id) || null,
      ciReleases: (target.ciReleases || []).map(release => ({ ...release, seed: this.seedState(release.link) })),
      busy: this.jobs.get(target.id)?.label || null
    })) })) }
  }

  notify() { this.emit('state', this.getState()) }

  save(edit) {
    const next = structuredClone(this.data)
    edit(next)
    const temp = this.file + '.tmp'
    fs.writeFileSync(temp, JSON.stringify(next, null, 2), { mode: 0o600 })
    fs.renameSync(temp, this.file)
    this.data = next
    this.notify()
  }

  target(id) {
    const found = targets(this.data).find(target => target.id === id)
    if (!found) throw new Error('Target not found.')
    return this.withDevelopmentLink(found)
  }

  withDevelopmentLink(target) {
    const metadata = this.metadata.get(target.id)
    const links = metadata?.channels
    if (target.devLink || !isDrive(links?.dev) || [links.production, links.provision, metadata.policy?.derivedLink].includes(links.dev)) return target
    return { ...target, devLink: links.dev }
  }

  stageChannels(target) {
    const meta = this.metadata.get(target.id)
    if (!meta || meta.error || meta.policy?.error) return {}
    const channels = { ...meta.stageChannels }
    if (meta.channels?.dev) return channels
    const dev = target.devLink
    if (isDrive(dev) && ![buildDrive(meta.channels?.production), meta.policy?.derivedLink, meta.channels?.provision].includes(dev)) channels.dev = dev
    return channels
  }

  patchTarget(id, update) {
    this.save(next => Object.assign(targets(next).find(t => t.id === id), update))
  }

  async updateWorkflow(target, change) {
    const next = { ...target, ...change }
    const source = target.signedPrepared?.workflowUrl
    const discard = source && source !== next.workflow?.url && source !== next.signedWorkflow?.url
    if (discard && target.signedPublishing) throw new Error('Resume staging the signed build before changing its workflow.')
    if (Object.hasOwn(change, 'workflow')) await this.clearPreview(target.id)
    this.patchTarget(target.id, discard ? { ...change, signedPrepared: null } : change)
    if (discard) await this.signed.prune(this.target(target.id))
  }

  async refreshMetadata(target) {
    try { this.metadata.set(target.id, await projectMetadata(target.path, this.pear)) }
    catch (err) {
      const missing = !(await disk.stat(target.path).catch(() => null))?.isDirectory()
      this.metadata.set(target.id, { packageName: null, version: null, upgrade: null, policy: null, minver: null, error: err.message, missing })
    }
  }

  async refresh() {
    this.pear.status = await discover(this.data.pearPath)
    await Promise.all(targets(this.data).map(async target => {
      await this.refreshMetadata(target)
      await this.reconcile(target.id)
      if (target.preparedBuild && !target.preparedBuild.buildEvidence && !this.jobs.has(target.id)) {
        this.job(target.id, 'Reading build channel', async current => {
          if (current.preparedBuild?.id === target.preparedBuild.id) await this.builds.restoreEvidence(current, current.preparedBuild)
        }).catch(() => {}) // A stage or prepare retry surfaces missing or changed files.
      }
    }))
    this.notify()
    return this.getState()
  }

  async setPear(file) {
    if (this.installJob || this.jobs.size || [...this.seeds.values()].some(seed => seed.process)) throw new Error('Finish the current Pear operation before switching executables.')
    const status = await discover(file)
    if (!status.available) throw new Error(status.error)
    this.pear.status = status
    this.save(next => { next.pearPath = file })
    return this.refresh()
  }

  async installDesktopApp(link) {
    if (this.closing) throw new Error('Grocer is closing.')
    if (this.installJob) throw new Error('A desktop installation is already running.')
    if (typeof link !== 'string') throw new Error('Enter a Pear drive link.')
    const job = { status: { link: link.trim(), host: '', bytes: 0, speed: 0, peers: 0, app: '' }, promise: null }
    this.installJob = job
    job.promise = Promise.resolve().then(() => this.pear.install(link, progress => {
      Object.assign(job.status, progress)
      this.notify()
    }))
    this.notify()
    try { return await job.promise }
    finally { this.installJob = null; this.notify() }
  }

  async selectProject(folder) {
    const dir = await disk.realpath(folder)
    const pkg = await readJson(dir, 'package.json')
    this.projectFolders.add(dir)
    return { path: dir, name: pkg.productName || pkg.name || path.basename(dir), version: pkg.version || null }
  }

  async selectArtifact(id, folder) {
    const target = this.target(id)
    const dir = await disk.realpath(folder)
    const details = await artifact(dir, target.platform)
    this.artifactFolders.set(id, dir)
    return details
  }

  async importTarget(platform, dir) {
    if (!['desktop', 'mobile'].includes(platform) || !this.projectFolders.has(dir)) throw new Error('Select the project folder first.')
    const target = newTarget(platform, dir)
    const metadata = await projectMetadata(dir, this.pear)
    this.metadata.set(target.id, metadata)
    return target
  }

  async addApp(input) {
    const name = typeof input?.name === 'string' ? input.name.trim() : ''
    if (!name || name.length > 100) throw new Error('Enter an app name of up to 100 characters.')
    const imports = ['desktop', 'mobile'].filter(k => input[k + 'Path']).map(k => this.importTarget(k, input[k + 'Path']))
    if (!imports.length) throw new Error('Select a desktop or mobile project folder.')
    const app = { id: randomUUID(), name, createdAt: now(), targets: await Promise.all(imports) }
    this.save(next => {
      if (app.targets.some(t => targets(next).some(other => t.path === other.path && t.platform === other.platform))) {
        throw new Error('That project folder is already attached to an app for this platform.')
      }
      next.apps.push(app)
    })
    return this.getState().apps.find(a => a.id === app.id)
  }

  async attachTarget(id, platform, dir) {
    const existing = this.data.apps.find(a => a.id === id)?.targets.find(t => t.platform === platform)
    if (existing && this.jobs.has(existing.id)) throw new Error('Finish the current operation before reconnecting this project.')
    if (existing && (await disk.stat(existing.path).catch(() => null))?.isDirectory()) throw new Error('This platform is already attached.')
    const target = await this.importTarget(platform, dir)
    this.save(next => {
      const app = next.apps.find(a => a.id === id)
      if (!app) throw new Error('App not found.')
      if (targets(next).some(t => t.platform === platform && t.path === dir)) throw new Error('This project folder is already attached.')
      const current = app.targets.find(t => t.platform === platform)
      if (current && (!existing || current.path !== existing.path)) throw new Error('This platform is already attached.')
      if (current) {
        if (this.jobs.has(current.id)) throw new Error('Finish the current operation before reconnecting this project.')
        if (current.preparedBuild) {
          const build = current.preparedBuild
          current.preparedBuild = path.dirname(build.path) === path.join(current.path, 'dist')
            ? { ...build, path: path.join(dir, 'dist', path.basename(build.path)) } : null
        }
        current.path = dir
        this.metadata.set(current.id, this.metadata.get(target.id))
        this.metadata.delete(target.id)
      } else app.targets.push(target)
    })
    if (existing) await this.clearPreview(existing.id)
    return this.getState().apps.find(a => a.id === id)
  }

  async removeApp(id) {
    const app = this.data.apps.find(a => a.id === id)
    if (!app) throw new Error('App not found.')
    if (app.targets.some(t => this.jobs.has(t.id) || [this.withDevelopmentLink(t).devLink, t.signedCatalog?.link, ...(t.ciReleases || []).map(r => r.link)].some(link => this.seeds.get(link)?.process))) {
      throw new Error('Finish the current operation and stop seeding before removing this app.')
    }
    this.save(next => { next.apps = next.apps.filter(a => a.id !== id) })
    for (const { id, pendingStage, unconfirmedStages = [] } of app.targets) {
      this.metadata.delete(id)
      this.artifactFolders.delete(id)
      await disk.rm(path.join(this.signed.root, id), { recursive: true, force: true })
      await this.clearPreview(id)
      await this.removeEvidence(pendingStage)
      for (const intent of unconfirmedStages) await this.removeEvidence(intent)
    }
    return this.getState()
  }

  async job(id, label, fn) {
    const target = this.target(id)
    if (this.jobs.has(id)) throw new Error('A Pear operation is already running for this target.')
    for (const running of this.jobs.values()) {
      if (running.path === target.path && (running.label === 'Saving channels' || label === 'Saving channels')) {
        throw new Error('Another operation is using this project folder. Try again when it finishes.')
      }
    }
    const promise = Promise.resolve().then(() => fn(target))
    this.jobs.set(id, { label, promise, path: target.path })
    this.notify()
    try { return await promise } finally { this.jobs.delete(id); this.notify() }
  }

  async createDrive(id, { useExisting = false, revision } = {}) {
    return this.job(id, 'Creating drive', async target => {
      if (useExisting) {
        const { channels, config } = await loadChannels(target.path)
        if (revision !== channels.revision) throw new Error('Project files changed. Refresh the project before choosing its development drive.')
        const link = channels.activeDrive
        if (!link) throw new Error('The project has no existing upgrade drive to reuse.')
        if (channels.production === link || channels.provision === link) throw new Error('The existing link is assigned to production or provision.')
        if ((target.devLink && target.devLink !== link) || (channels.dev && channels.dev !== link)) {
          throw new Error('This target already has a different development drive.')
        }
        if (config.multisig && !isTemplatePolicy(config.multisig) && await derivePolicyLink(this.pear, config.multisig) === link) {
          throw new Error('The existing link is the production multisig drive.')
        }
        this.patchTarget(id, { devLink: link })
        return link
      }
      if (target.devLink) return target.devLink
      const link = target.channelDraft?.dev || await this.touchDrive()
      this.patchTarget(id, { devLink: link })
      return link
    })
  }

  async touchDrive() {
    const result = await this.pear.run(['touch', '--json'])
    if (!isDrive(result.final?.link)) throw new Error('Pear did not return a new drive link.')
    return result.final.link
  }

  async signers() {
    const result = await this.pear.run(['multisig', 'keys', 'list', '--json'])
    if (!Array.isArray(result.list?.keys)) throw new Error('Pear did not return its public signing keys.')
    return result.list.keys
      .filter(key => typeof key?.name === 'string' && key.name.length > 0)
      .map(({ name, publicKey, owned }) => ({ name, publicKey: listedPublicKey(publicKey), owned: owned === true }))
      .filter(key => isDrive('pear://' + key.publicKey))
      .sort((a, b) => Number(b.owned) - Number(a.owned) ||
        Number(b.name === 'default') - Number(a.name === 'default') || a.name.localeCompare(b.name))
  }

  async saveChannels(id, input) {
    return this.job(id, 'Saving channels', async target => {
      try {
        const snapshot = await loadChannels(target.path)
        const { channels, config } = snapshot
        if (input?.revision !== channels.revision) throw new Error('Project files changed. Reopen upgrade channels to review the current links.')
        const policy = validatePolicy(input.policy || config.multisig, input.selectedSignerKeys)
        if (config.multisig && !isTemplatePolicy(config.multisig) && JSON.stringify(validatePolicy(config.multisig)) !== JSON.stringify(policy)) {
          throw new Error('This project already has a different production signing policy.')
        }
        const production = await derivePolicyLink(this.pear, policy)
        if (isDrive(channels.production) && production !== channels.production) {
          throw new Error('The signing policy derives a different production link. Use the signers, namespace and quorum for the existing production drive.')
        }
        const links = { production }
        const draft = { ...target.channelDraft }
        for (const channel of ['dev', 'provision']) {
          if (typeof input[channel] !== 'string') throw new Error('Enter a Pear link or leave the channel blank to create a drive.')
          links[channel] = input[channel].trim() || (channel === 'dev' && target.devLink) || draft[channel] || null
        }
        if (!channels.dev && links.dev === production && target.devLink === production && channels.activeDrive === production) {
          links.dev = draft.dev && draft.dev !== production ? draft.dev : null
        }
        assignExistingDrive(snapshot, links, input)
        for (const channel of ['dev', 'provision']) {
          if (!links[channel]) continue
          const drive = buildDrive(links[channel], false)
          if (drive) links[channel] = drive
          else if (links[channel] !== snapshot.map[channel] || !buildDrive(links[channel])) {
            throw new Error('Enter a valid ' + channel + ' drive link.')
          }
        }
        if (target.devLink && target.devLink !== buildDrive(links.dev) && (target.latest || target.pendingStage || this.seeds.get(target.devLink)?.process)) {
          throw new Error('This target has a release on its current development drive. Keep that drive as the development link.')
        }
        const assigned = Object.values(links).filter(Boolean).map(link => buildDrive(link))
        assigned.forEach(link => this.assertUpdateDrive(link))
        if (new Set(assigned).size !== assigned.length) throw new Error('Each upgrade channel needs its own drive.')
        const upgrade = prepareUpgrade(snapshot, links, input.existingChannel === 'separate')
        for (const channel of ['dev', 'provision']) {
          if (links[channel]) continue
          const link = await this.touchDrive()
          if (assigned.includes(link)) throw new Error('Pear returned an already assigned drive. Try again.')
          assigned.push(link)
          upgrade[channel] = link
          draft[channel] = link
          this.patchTarget(id, { channelDraft: draft })
        }
        await writeChannels(snapshot, { upgrade, policy })
        const devLink = buildDrive(upgrade.dev, false) || (buildDrive(upgrade.dev) === target.devLink ? target.devLink : null)
        if (target.devLink !== devLink) await this.clearPreview(id)
        this.patchTarget(id, { devLink, channelDraft: null })
      } finally {
        await Promise.all(targets(this.data).filter(t => t.path === target.path).map(t => this.refreshMetadata(t)))
      }
      return this.getState()
    })
  }

  async inspect(id) {
    await this.reconcile(id)
    const t = this.target(id)
    const link = t.devLink || this.metadata.get(id)?.upgrade
    if (!isDrive(link)) throw new Error('This target has no inspectable Pear drive.')
    const result = await this.pear.run(['info', '--metadata', '--json', link], { timeout: 20000 })
    if (!result.empty && !result.info) throw new Error('Pear returned no drive metadata.')
    const info = result.info || {}
    return { link, verlink: info.verlink || null, version: info.version || null,
      writable: info.writable ?? null, targets: (info.targets || []).map(t => t.platform), empty: !!result.empty }
  }

  async clearPreview(id) {
    const previous = this.previews.get(id)
    this.previews.delete(id)
    if (previous) await disk.rm(previous.snapshot, { recursive: true, force: true })
  }

  evidence(intent) {
    if (typeof intent?.snapshotId === 'string' && /^[a-f0-9-]{36}$/.test(intent.snapshotId)) return path.join(this.snapshots, intent.snapshotId)
  }

  async removeEvidence(intent) {
    const dir = this.evidence(intent)
    if (dir) await disk.rm(dir, { recursive: true, force: true })
  }

  async recordStage(id, intent, verlink, extra = {}) {
    const latest = { version: intent.version, artifactPath: intent.artifactPath, verlink, stagedAt: now(), ...extra }
    if (intent.updateChannel) latest.updateChannel = intent.updateChannel
    let release
    const target = this.target(id)
    const current = target.pendingStage?.snapshotId === intent.snapshotId
    const update = current ? { pendingStage: null } : { unconfirmedStages: (target.unconfirmedStages || []).filter(item => item.snapshotId !== intent.snapshotId) }
    if ((!intent.build || intent.build.channel === 'dev') && (!target.latest || current)) update.latest = latest
    if (intent.build) {
      release = { ...intent.build, ...latest, link: intent.link }
      update.ciReleases = [release, ...(target.ciReleases || [])]
    }
    this.patchTarget(id, update)
    await this.removeEvidence(intent)
    return release || latest
  }

  async reconcile(id) {
    const target = this.target(id)
    const intents = [target.pendingStage, ...(target.unconfirmedStages || [])].filter(Boolean)
    if (!intents.length || !this.pear.status.available || this.jobs.has(id)) return
    await this.job(id, 'Checking interrupted stage', async () => {
      for (const intent of intents) {
        if (!this.evidence(intent) || !isDrive(intent.link) || this.driveWrites.has(intent.link)) continue
        let observation
        try { observation = await this.pear.stage(this.evidence(intent), intent.link, true) } catch { continue }
        if (canRecover(intent, observation, intent.version)) {
          await this.recordStage(id, intent, observation.base, { recovered: true })
        } else if (observation.base === intent.base && observation.totalChanges > 0) {
          const current = this.target(id)
          this.patchTarget(id, current.pendingStage?.snapshotId === intent.snapshotId ? { pendingStage: null }
            : { unconfirmedStages: current.unconfirmedStages.filter(item => item.snapshotId !== intent.snapshotId) })
          await this.removeEvidence(intent)
        }
      }
    })
  }

  assertUpdateDrive(link) {
    if (targets(this.data).some(target => target.signedCatalog?.link === link)) throw new Error('Use a separate drive for application updates. This drive is a signed build catalog.')
  }

  async previewInput(target, dir, link, build = null) {
    this.assertUpdateDrive(link)
    const id = target.id
    await this.clearPreview(id)
    const snapshot = path.join(this.snapshots, randomUUID())
    try {
      await copyArtifact(dir, snapshot)
      const input = await artifact(snapshot, target.platform)
      if (build) await this.builds.verifySnapshot(target, snapshot, build)
      const evidence = build ? null : await inspectBuildEvidence(snapshot, target.platform)
      const updateChannel = build?.updateChannel || this.builds.resolveChannel(target, evidence)
      const inspection = await this.pear.stage(snapshot, link, true)
      const intent = target.pendingStage
      const sameInput = intent && intent.link === link && intent.build?.preparedId === build?.preparedId
      const preview = { ...inspection, id: randomUUID(), path: dir, version: input.version, upgrade: input.upgrade, upgradeFormat: input.upgradeFormat,
          platforms: input.platforms, link, updateChannel, recoverable: !!sameInput && canRecover(intent, inspection, input.version) }
      this.previews.set(id, { snapshot, preview, build, evidence })
      return preview
    } catch (err) { await disk.rm(snapshot, { recursive: true, force: true }); throw err }
  }

  async previewStage(id, dir) {
    return this.job(id, 'Previewing stage', async target => {
      if (!target.devLink) throw new Error('Create the development drive first.')
      if (this.artifactFolders.get(id) !== dir) throw new Error('Select the deployment folder for this target.')
      if (target.latest && (await this.inspect(id)).writable === false) throw new Error('This Pear installation cannot write to the development drive.')
      return this.previewInput(target, dir, target.devLink)
    })
  }

  async stage(id, previewId, confirmedChannel) {
    return this.job(id, 'Staging', target => this.publishPreview(target, previewId, false, confirmedChannel))
  }

  async publishPreview(target, previewId, fromWorkflow, confirmedChannel) {
    const id = target.id
    const entry = this.previews.get(id)
    if (!entry || entry.preview.id !== previewId || !!entry.build !== fromWorkflow) throw new Error('Preview the stage again.')
    const { preview, snapshot, build } = entry
    const link = preview.link
    this.assertUpdateDrive(link)
    if (this.driveWrites.has(link)) throw new Error('Another stage is using this drive.')
    this.driveWrites.add(link)
    try {
      if (build) await this.builds.checkDestination(target, build, link)
      else {
        await this.refreshMetadata(target)
        if (this.target(id).devLink !== link) throw new Error('The development drive changed. Preview the stage again.')
        const selected = requireBuildChannel(this.builds.resolveChannel(target, entry.evidence, confirmedChannel))
        if (preview.updateChannel.source === 'artifact' && preview.updateChannel.name !== selected.name) throw new Error('The build channel changed. Preview the build again.')
        preview.updateChannel = selected
      }
      const check = await this.pear.stage(snapshot, link, true)
      if (check.base !== preview.base) {
        await this.clearPreview(id)
        throw new Error('The drive changed. Preview its new diff before staging.')
      }
      const pending = target.pendingStage
      if (preview.recoverable && canRecover(pending, check, preview.version)) {
        const receipt = await this.recordStage(id, pending, check.base, { recovered: true })
        await this.clearPreview(id)
        return receipt
      }
      const retain = pending && (pending.link !== link || pending.base !== check.base)
      const intent = { version: preview.version, artifactPath: preview.path, base: preview.base, link, build, updateChannel: preview.updateChannel,
        snapshotId: path.basename(snapshot), totalChanges: preview.totalChanges, startedAt: now() }
      const update = { pendingStage: intent }
      if (build?.channel === 'dev' || !build) update.devLink = link
      if (retain) update.unconfirmedStages = [...(target.unconfirmedStages || []), pending]
      this.patchTarget(id, update)
      this.previews.delete(id)
      if (!retain) await this.removeEvidence(pending)
      const result = await this.pear.stage(snapshot, link, false)
      const extra = result.base === preview.base ? {} : { conflict: { expectedBase: preview.base, actualBase: result.base } }
      return this.recordStage(id, intent, result.verlink, extra)
    } finally { this.driveWrites.delete(link) }
  }

  seedState(link) {
    return this.seeds.get(link)?.state || stopped()
  }

  async startSeed(id) {
    const target = this.target(id)
    if (!target.devLink || !target.latest) throw new Error('Stage a development release before seeding it.')
    return this.startDriveSeed(target.devLink)
  }

  startDriveSeed(link) {
    const active = this.seeds.get(link)
    if (active?.process) return active.state
    const seed = { state: { status: 'starting', peers: 0, error: null }, process: null }
    const update = (status, peers = 0, error = null) => {
      if (seed.state.status === status && seed.state.peers === peers && seed.state.error === error) return
      seed.state = { status, peers, error }
      this.notify()
    }
    seed.process = this.pear.start(['seed', '--json', link], { timeout: 0,
      onEvent(tag, data) {
        if (tag === 'announced' || tag === 'key') update('running', seed.state.peers)
        if (tag === 'stats') update('running', Number(data.peers) || 0)
      }
    })
    this.seeds.set(link, seed)
    this.notify()
    seed.process.done.then(() => { seed.process = null; update('stopped') },
      err => { seed.process = null; update('error', 0, err.message) })
    return seed.state
  }

  async stopSeed(id) {
    return this.stopDriveSeed(this.target(id).devLink)
  }

  async stopDriveSeed(link) {
    const seed = this.seeds.get(link)
    if (seed?.process) {
      const proc = seed.process
      proc.stop()
      await proc.done
    }
    return seed?.state || stopped()
  }

  async close() {
    this.closing = true
    for (const download of this.builds.downloads) download.abort()
    const jobs = [...this.jobs.values()]
    if (this.installJob) await this.installJob.promise.catch(() => {})
    await Promise.allSettled(jobs.filter(job => ['Staging', 'Creating drive', 'Saving channels', 'Staging candidate', 'Staging signed builds'].includes(job.label)).map(job => job.promise))
    this.pear.close()
    await Promise.allSettled(jobs.map(job => job.promise))
    await this.cleanSnapshots()
  }
}

module.exports = { Workspace }
