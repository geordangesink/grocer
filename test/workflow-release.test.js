const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { Workspace } = require('../electron/workspace')
const { treeDigest } = require('../electron/ci-build')

const dev = 'pear://' + 'y'.repeat(52)
const production = 'pear://' + 'o'.repeat(52)
const rc = 'pear://' + 'e'.repeat(51) + 'y'
const candidate = 'pear://' + 'b'.repeat(51) + 'y'
const workflow = 'https://github.com/example/app/actions/workflows/build.yml'
const revision = (link, length) => 'pear://0.' + length + '.' + link.slice(7)

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'grocer-workflow-release-')))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const project = path.join(root, 'project')
  const dir = path.join(project, 'dist', '1.2.0')
  const file = path.join(dir, 'by-arch/linux-x64/app/Example.AppImage')
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, 'original')
  const pkg = JSON.stringify({ name: 'example', version: '1.2.0', upgrade: { dev, rc, production, alias: production } })
  await fs.writeFile(path.join(project, 'package.json'), pkg)
  await fs.writeFile(path.join(dir, 'package.json'), pkg)
  const store = path.join(root, 'store'), ws = new Workspace(store)
  await fs.mkdir(ws.snapshots)
  const { targets: [target] } = await ws.addApp({ name: 'Example', desktopPath: (await ws.selectProject(project)).path })
  const { id } = target
  await ws.builds.setWorkflow(id, workflow)
  ws.patchTarget(id, { preparedBuild: { id: 'build', digest: await treeDigest(dir), version: '1.2.0', path: dir,
    buildEvidence: { link: dev, channel: null, source: 'CI release metadata', complete: true },
    runId: 25, attempt: 2, workflowUrl: workflow, artifactIds: [17] } })
  ws.pear.assertWritable = async key => assert([dev, rc, candidate].includes(key))
  const heads = new Map()
  ws.pear.stage = async (dir, key, dry) => {
    const n = heads.get(key) || 0
    const base = revision(key, n)
    if (dry) return { base, totalChanges: n ? 0 : 3 }
    heads.set(key, n + 4)
    return { base, verlink: revision(key, n + 4) }
  }
  return { ws, id, ci: ws.builds, file, store }
}

test('workflow stage checks the configured channel and records the reviewed snapshot and attempt', async t => {
  const { ci, ws, id, file } = await fixture(t)
  assert.deepEqual(ws.getState().apps[0].targets[0].stageChannels, { dev, rc })
  for (const name of ['production', 'alias', 'constructor', 'candidate']) {
    await assert.rejects(ci.previewBuild(id, 'build', name))
  }
  const preview = await ci.previewBuild(id, 'build', 'rc')
  await fs.writeFile(file, 'changed after review')
  await assert.rejects(ws.stage(id, preview.id), /Preview/)
  const stage = ws.pear.stage.bind(ws.pear)
  ws.pear.stage = async (snapshot, ...args) => {
    assert.equal(await fs.readFile(path.join(snapshot, 'by-arch/linux-x64/app/Example.AppImage'), 'utf8'), 'original')
    return stage(snapshot, ...args)
  }
  const receipt = await ci.stageBuild(id, preview.id)
  assert.equal(receipt.link, rc)
  assert.equal(receipt.attempt, 2)
  assert.equal(ws.target(id).latest, null)
  await assert.rejects(ci.previewBuild(id, 'build', 'dev'), /changed since preparation/)
  await ci.setWorkflow(id, null)
  assert.equal(ws.target(id).preparedBuild, null)
  assert.equal(ws.target(id).ciReleases[0].verlink, revision(rc, 4))
})

test('fresh multisig sources recover an interrupted stage and seed the same drive on retry', async t => {
  const { ci, ws, id, store } = await fixture(t)
  let touches = 0, writes = 0
  ws.touchDrive = async () => { touches++; return candidate }
  const stage = ws.pear.stage.bind(ws.pear)
  ws.pear.stage = async (dir, key, dry) => {
    const result = await stage(dir, key, dry)
    if (dry) return result
    writes++
    throw new Error('receipt lost')
  }
  await assert.rejects(ci.stageAndSeedCandidate(id, 'build'), /receipt lost/)
  await ws.close()
  const reopened = new Workspace(store)
  reopened.pear.status.available = true
  reopened.pear.stage = ws.pear.stage
  reopened.touchDrive = async () => assert.fail('allocated a second drive')
  const seeded = []
  reopened.startDriveSeed = key => seeded.push(key)
  const release = await reopened.builds.stageAndSeedCandidate(id, 'build')
  assert.equal(release.recovered, true)
  assert.equal(release.verlink, revision(candidate, 4))
  assert.equal((await reopened.builds.stageAndSeedCandidate(id, 'build')).id, release.id)
  assert.deepEqual(seeded, [candidate, candidate])
  assert.equal(touches, 1)
  assert.equal(writes, 1)
  assert.equal(reopened.target(id).ciReleases.length, 1)
  assert.equal(reopened.target(id).latest, null)
  assert.deepEqual(await fs.readdir(reopened.snapshots), [])
})

test('an unchanged head after an interrupted write releases the pending intent for another workflow', async t => {
  const { ws, ci, id } = await fixture(t)
  ws.pear.status.available = true
  const stage = ws.pear.stage.bind(ws.pear)
  ws.pear.stage = (dir, key, dry) => dry ? stage(dir, key, dry) : Promise.reject(new Error('not written'))
  const preview = await ci.previewBuild(id, 'build', 'rc')
  await assert.rejects(ci.stageBuild(id, preview.id), /not written/)
  assert(ws.target(id).pendingStage)
  await ws.reconcile(id)
  assert.equal(ws.target(id).pendingStage, null)
  assert.deepEqual(await fs.readdir(ws.snapshots), [])
  assert.equal(ws.target(id).ciReleases, undefined)
})

test('relocating a project keeps its prepared build address and invalidates the old preview', async t => {
  const { ws, ci, id } = await fixture(t)
  const preview = await ci.previewBuild(id, 'build', 'dev')
  const target = ws.target(id)
  const moved = target.path + '-moved'
  await fs.rename(target.path, moved)
  const selected = await ws.selectProject(moved)
  await ws.attachTarget(ws.data.apps[0].id, 'desktop', selected.path)
  assert.equal(ws.target(id).preparedBuild.path, path.join(selected.path, 'dist', '1.2.0'))
  await assert.rejects(ci.stageBuild(id, preview.id), /Preview/)
  await ci.previewBuild(id, 'build', 'rc')
})

test('preparing the same run and unchanged project reuses the verified local deployment', async t => {
  const { ws, ci, id } = await fixture(t)
  const { loadChannels } = require('../electron/channels')
  const target = ws.target(id)
  const { channels } = await loadChannels(target.path)
  const prepared = { ...target.preparedBuild, artifactIds: ['17'], projectRevision: channels.revision }
  ws.patchTarget(id, { preparedBuild: prepared })
  ci.github.run = async () => ({ id: 25, attempt: 2, version: '1.2.0', status: 'completed', conclusion: 'success' })
  ci.github.artifacts = async () => [{ id: 17, name: 'linux-x64-appimage', expired: false }]
  ci.github.download = async () => assert.fail('unnecessary download')
  const reused = await ci.prepareBuild(id, 25, [17], '1.2.0')
  assert.equal(reused.id, prepared.id)
  assert.equal(reused.updateChannel.name, 'dev')
})

test('changing the configured development drive invalidates its outstanding workflow preview', async t => {
  const { ws, ci, id } = await fixture(t)
  ws.patchTarget(id, { devLink: dev })
  const preview = await ci.previewBuild(id, 'build', 'dev')
  const pkg = path.join(ws.target(id).path, 'package.json')
  const manifest = JSON.parse(await fs.readFile(pkg, 'utf8'))
  manifest.upgrade.dev = rc
  await fs.writeFile(pkg, JSON.stringify(manifest))
  await assert.rejects(ci.stageBuild(id, preview.id), /channel has changed/)
  assert.equal(ws.target(id).latest, null)
  assert.equal(ws.getState().apps[0].targets[0].stageChannels.dev, rc)
})

test('a candidate keeps the build update drive separate from the signing policy derived for its frozen files', async t => {
  const { ws, ci, id } = await fixture(t)
  const build = ws.target(id).preparedBuild
  const pkg = path.join(build.path, 'package.json')
  const manifest = JSON.parse(await fs.readFile(pkg, 'utf8'))
  manifest.upgrade = dev
  await fs.writeFile(pkg, JSON.stringify(manifest))
  await fs.writeFile(path.join(build.path, 'pear.json'), JSON.stringify({ multisig: { namespace: 'example', quorum: 1, publicKeys: [rc.slice(7)] } }))
  ws.patchTarget(id, { preparedBuild: { ...build, digest: await treeDigest(build.path) } })
  ws.pear.status.available = true
  ws.pear.run = async args => {
    assert.deepEqual(args.slice(0, 2), ['multisig', 'link'])
    return { final: { link: production } }
  }
  ws.startDriveSeed = () => {}
  ws.touchDrive = async () => candidate
  const receipt = await ci.stageAndSeedCandidate(id, build.id)
  assert.equal(receipt.production, production)
  assert.equal(receipt.updateDrive, dev)
  assert.equal(receipt.link, candidate)
})

test('the compiled update link determines the channel even when CI names a different one', async t => {
  const { ws, ci, id } = await fixture(t)
  const build = { ...ws.target(id).preparedBuild, workflowChannel: 'production' }
  ws.patchTarget(id, { preparedBuild: build })
  const { updateChannel } = ws.getState().apps[0].targets[0].preparedBuild
  assert.equal(updateChannel.name, 'dev')
  assert.equal(updateChannel.source, 'artifact')
  assert.equal(updateChannel.drive, dev)
  await assert.rejects(ci.setBuildChannel(id, build.id, 'production'), /already identified/)
  const preview = await ci.previewBuild(id, build.id, 'rc')
  const receipt = await ci.stageBuild(id, preview.id)
  assert.equal(receipt.channel, 'rc')
  assert.equal(receipt.updateChannel.name, 'dev')
})

test('inconclusive builds need their own confirmation before allocating or staging a drive', async t => {
  const { ws, ci, id, store } = await fixture(t)
  const build = { ...ws.target(id).preparedBuild, buildEvidence: { complete: false, link: null }, workflowChannel: 'stage' }
  ws.patchTarget(id, { preparedBuild: build })
  ws.touchDrive = () => assert.fail('allocated before confirmation')
  await assert.rejects(ci.stageAndSeedCandidate(id, build.id), /Confirm which update channel/)
  await assert.rejects(ci.previewBuild(id, build.id, 'dev'), /Confirm which update channel/)
  assert.equal(ws.getState().apps[0].targets[0].preparedBuild.updateChannel.suggested, 'stage')
  const digest = await treeDigest(build.path)
  const saved = await ci.setBuildChannel(id, build.id, 'stage')
  assert.equal(saved.updateChannel.name, 'stage')
  assert.equal(saved.updateChannel.source, 'manual')
  assert.equal(saved.updateChannel.drive, null)
  const reopened = new Workspace(store)
  assert.equal(reopened.getState().apps[0].targets[0].preparedBuild.updateChannel.name, 'stage')
  const preview = await ci.previewBuild(id, build.id, 'rc')
  await ci.setBuildChannel(id, build.id, 'dev')
  await assert.rejects(ci.stageBuild(id, preview.id), /Preview/)
  assert.equal(await treeDigest(build.path), digest)
  ws.patchTarget(id, { preparedBuild: { ...build, id: 'another-build' } })
  assert.equal(ws.getState().apps[0].targets[0].preparedBuild.updateChannel.name, null)
})

test('a known link on only some platforms limits the confirmation choices', async t => {
  const { ws, ci, id } = await fixture(t)
  const build = { ...ws.target(id).preparedBuild, buildEvidence: { complete: false, link: dev } }
  ws.patchTarget(id, { preparedBuild: build })
  const { updateChannel } = ws.getState().apps[0].targets[0].preparedBuild
  assert.equal(updateChannel.name, null)
  assert.equal(updateChannel.suggested, 'dev')
  await assert.rejects(ci.setBuildChannel(id, build.id, 'production'), /compatible/)
  assert.equal((await ci.setBuildChannel(id, build.id, 'dev')).updateChannel.source, 'manual')
})

test('an old prepared channel map needs run evidence even when its production link is set', async t => {
  const { ws, ci, id } = await fixture(t)
  const build = { ...ws.target(id).preparedBuild }
  delete build.buildEvidence
  build.signing = { updateDrive: production, production }
  ws.patchTarget(id, { preparedBuild: build })
  const view = ws.getState().apps[0].targets[0].preparedBuild
  assert.equal(view.updateChannel.name, null)
  assert.equal(view.signing.updateDrive, null)
  const run = { id: build.runId, version: build.version, attempt: build.attempt, sourceDrives: { desktop: dev } }
  const restored = await ci.restoreEvidence(ws.target(id), build, run)
  assert.equal(ci.view(ws.target(id), restored).updateChannel.name, 'dev')
})

test('only metadata from the same run attempt completes previously cached partial evidence', async t => {
  const { ws, ci, id } = await fixture(t)
  let build = { ...ws.target(id).preparedBuild, buildEvidence: { complete: false, link: dev } }
  const run = { id: build.runId, version: build.version, attempt: build.attempt, sourceDrives: { desktop: dev }, workflowChannel: 'dev' }
  ws.patchTarget(id, { preparedBuild: build })
  build = await ci.restoreEvidence(ws.target(id), build, { ...run, attempt: run.attempt + 1 })
  assert.equal(build.buildEvidence.complete, false)
  assert.equal(build.workflowChannel, null)
  build = await ci.restoreEvidence(ws.target(id), build, run)
  assert.equal(build.buildEvidence.complete, true)
  assert.equal(ci.view(ws.target(id), build).updateChannel.name, 'dev')
})

test('a publisher can name a nonstandard channel for an opaque build without overriding a conflicting drive', async t => {
  const { ws, ci, id } = await fixture(t)
  const build = { ...ws.target(id).preparedBuild, buildEvidence: { complete: false, link: dev }, workflowChannel: 'production' }
  ws.patchTarget(id, { preparedBuild: build })
  for (const label of ['PRODUCTION', 'toString', 'invalid / channel']) {
    await assert.rejects(ci.setBuildChannel(id, build.id, label), /compatible/)
  }
  const confirmed = await ci.setBuildChannel(id, build.id, 'nightly')
  assert.equal(confirmed.updateChannel.name, 'nightly')
  assert.equal(confirmed.updateChannel.drive, dev)
  assert.equal(confirmed.updateChannel.source, 'manual')
  assert(confirmed.updateChannel.blocked.includes('production'))
})

test('archived metadata cannot turn an unresolved packaged upgrade map into an active updater', async t => {
  const { ws, ci, id } = await fixture(t)
  const build = { ...ws.target(id).preparedBuild }
  delete build.buildEvidence
  await fs.rm(path.join(build.path, 'by-arch'), { recursive: true })
  const pkgDir = path.join(build.path, 'by-arch', 'darwin-arm64', 'app', 'Example.app', 'Contents', 'Resources', 'app')
  await fs.mkdir(pkgDir, { recursive: true })
  await fs.writeFile(path.join(pkgDir, 'package.json'), JSON.stringify({ upgrade: { dev, production } }))
  build.digest = await treeDigest(build.path)
  ws.patchTarget(id, { preparedBuild: build })
  const restored = await ci.restoreEvidence(ws.target(id), build,
    { attempt: build.attempt, version: build.version, id: build.runId, sourceDrives: { desktop: dev }, workflowChannel: 'dev' })
  const { updateChannel } = ci.view(ws.target(id), restored)
  assert.equal(updateChannel.name, null)
  assert.equal(updateChannel.drive, null)
  assert.equal(updateChannel.unresolvedPackage, true)
  assert.equal(updateChannel.suggested, 'dev')
})
