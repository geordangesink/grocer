const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { Workspace } = require('../electron/workspace')
const { zip } = require('../test-fixtures/zip')

const signedUrl = 'https://github.com/example/app/actions/workflows/signed.yml'
const otaUrl = 'https://github.com/example/app/actions/workflows/ota.yml'
const catalogLink = 'pear://' + 'b'.repeat(51) + 'y'
const devLink = 'pear://' + 'y'.repeat(52)
const digest = value => createHash('sha256').update(value).digest('hex')

async function fixture(t, expectedWorkflow = signedUrl) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grocer-signed-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const project = path.join(root, 'mobile')
  const store = path.join(root, 'store')
  await fs.mkdir(project)
  await fs.writeFile(path.join(project, 'package.json'), JSON.stringify({ name: 'hello', version: '1.0.0', upgrade: { dev: devLink } }))
  const ws = new Workspace(store)
  await fs.mkdir(ws.snapshots)
  const { targets: [target] } = await ws.addApp({ name: 'Team Tools', mobilePath: (await ws.selectProject(project)).path })
  const id = target.id
  await ws.builds.setWorkflow(id, otaUrl)
  await ws.signed.setWorkflow(id, signedUrl)
  let files = new Map(), head = 0, touched = 0, seeded = 0
  const packages = new Map(), artifacts = []
  function add(platform, version, overrides = {}) {
    const id = artifacts.length + 1
    const name = 'grocer-' + platform
    const filename = platform === 'ios' ? 'app.ipa' : 'app.apk'
    const bytes = 'signed-' + platform + '-' + version
    const metadata = { schema: 1, title: 'Hello', platform, filename, version, size: Buffer.byteLength(bytes),
      build: String(id), appId: 'org.example.Hello', sha256: digest(bytes), ...(platform === 'ios' ? { distribution: 'ad-hoc' } : {}), ...overrides }
    packages.set(id, zip([['release.json', JSON.stringify(metadata)], [filename, bytes]]))
    artifacts.push({ id, name, size: packages.get(id).length, expired: false })
    return id
  }
  function connect(ws) {
    ws.builds.github = {
      async run(workflow, runId) {
        assert.equal(workflow.url, expectedWorkflow)
        return { status: 'completed', conclusion: 'success', id: runId, attempt: 2 }
      },
      async artifacts(workflow, runId) { return artifacts },
      async download(workflow, runId, item, dir, progress, attempt) {
        assert.equal(attempt, 2)
        const file = path.join(dir, item.id + '.zip')
        await fs.writeFile(file, packages.get(item.id))
        return file
      }
    }
    ws.touchDrive = async () => { touched++; return catalogLink }
    ws.pear.assertWritable = async link => assert.equal(link, catalogLink)
    ws.startDriveSeed = link => { assert.equal(link, catalogLink); seeded++ }
    ws.pear.stage = async (dir, link, dry, options) => {
      assert.equal(link, catalogLink)
      assert.equal(options.skipPackageJson, true)
      const catalog = await fs.readFile(path.join(dir, 'grocer-releases.json'), 'utf8')
      const next = new Map([['/grocer-releases.json', catalog]])
      for (const entry of JSON.parse(catalog).releases) {
        const bytes = await fs.readFile(path.join(dir, entry.path))
        assert.equal(digest(bytes), entry.sha256)
        next.set(entry.path, entry.sha256)
      }
      const changes = []
      const counts = { add: 0, change: 0, remove: 0 }
      for (const key of new Set([...files.keys(), ...next.keys()])) {
        if (files.get(key) === next.get(key)) continue
        const type = !next.has(key) ? 'remove' : files.has(key) ? 'change' : 'add'
        counts[type]++
        changes.push({ path: key, type })
      }
      const rev = () => 'pear://0.' + head + '.' + link.slice(7)
      const base = rev()
      if (!dry && changes.length) { files = next; head++ }
      return { base, verlink: dry ? undefined : rev(), totalChanges: changes.length, counts, changes }
    }
  }
  connect(ws)
  return { ws, id, store, add, packages, connect, touches: () => touched, seeds: () => seeded,
    published: () => JSON.parse(files.get('/grocer-releases.json')), tamper: () => { head++ } }
}

test('signed packages use a separate persistent catalog and preserve existing releases', async t => {
  const f = await fixture(t)
  const { ws, id } = f
  const ios = f.add('ios', '1.2.0'), android = f.add('android', '1.2.0')
  await ws.signed.setGateway(id, 'https://builds.example.com/team/')
  const prepared = await ws.signed.prepare(id, 12, [ios, android])
  await ws.signed.stage(id, prepared.id)
  assert.deepEqual(f.published(), { schema: 1, title: 'Team Tools', iosGateway: 'https://builds.example.com/team', releases: prepared.releases })
  assert.equal(f.published().releases[0].distribution, 'ad-hoc')
  assert.equal(ws.target(id).workflow.url, otaUrl)
  assert.equal(ws.target(id).devLink, devLink)
  assert.equal(ws.target(id).latest, null)
  assert.equal(ws.target(id).ciReleases, undefined)
  ws.save(data => { delete data.apps[0].targets[0].signedGateway })
  assert.equal(ws.getState().apps[0].targets[0].signedGateway, 'https://builds.example.com/team')
  const other = await ws.signed.prepare(id, 14, [f.add('android', '1.2.1')])
  await ws.signed.stage(id, other.id)
  assert.equal(f.published().iosGateway, 'https://builds.example.com/team')
  assert.deepEqual(f.published().releases, [...other.releases, ...prepared.releases])
  assert.equal(f.touches(), 1)
  await ws.signed.setWorkflow(id, null)
  await ws.signed.setGateway(id, '')
  await ws.signed.stage(id, null)
  assert.equal(f.published().iosGateway, undefined)
  assert.equal(f.published().releases.length, 3)
  assert.equal(f.seeds(), 3)
  const loaded = new Workspace(f.store)
  assert.equal(loaded.target(id).signedCatalog.link, catalogLink)
  assert.equal(loaded.getState().apps[0].targets[0].signedGateway, null)
  assert.throws(() => loaded.assertUpdateDrive(catalogLink), /separate drive/)
})

test('new and previously unconfigured catalogs publish the hosted gateway', async t => {
  const f = await fixture(t)
  const { ws, id } = f
  const hosted = 'https://realpainpoints.com/grocer'
  assert.equal(ws.getState().apps[0].targets[0].signedGateway, hosted)
  const prepared = await ws.signed.prepare(id, 3, [f.add('ios', '1.0.0')])
  await ws.signed.stage(id, prepared.id)
  assert.equal(f.published().iosGateway, hosted)

  await ws.signed.setGateway(id, '')
  await ws.signed.stage(id, null)
  assert.equal(f.published().iosGateway, undefined)
  ws.save(data => { delete data.apps[0].targets[0].signedGateway })
  const restored = new Workspace(f.store)
  f.connect(restored)
  assert.equal(restored.getState().apps[0].targets[0].signedGateway, hosted)
  const updated = await restored.signed.stage(id, null)
  assert.equal(updated.link, catalogLink)
  assert.equal(f.published().iosGateway, hosted)
  assert.deepEqual(f.published().releases, prepared.releases)
  assert.equal(f.touches(), 1)
})

test('a connected mobile workflow can stage signed installers alongside OTA artifacts', async t => {
  const f = await fixture(t, otaUrl), { ws, id } = f
  await ws.signed.setWorkflow(id, null)
  const ios = f.add('ios', '1.0.0'), android = f.add('android', '1.0.0')
  const list = ws.builds.github.artifacts
  ws.builds.github.artifacts = async (...args) => [...await list(...args),
    { id: 8, name: 'mobile-stage' }, { id: 9, name: 'mobile-source-metadata' }]
  const items = await ws.builds.workflowArtifacts(id, 3)
  assert.deepEqual(items.map(item => [item.kind, item.arch]), [
    ['installer', 'ios'], ['installer', 'android'], ['stage', null], [undefined, undefined]
  ])
  await assert.rejects(ws.signed.prepare(id, 3, [ios], signedUrl), /workflow/)
  const prepared = await ws.signed.prepare(id, 3, [ios, android], otaUrl)
  assert.equal(prepared.workflowUrl, otaUrl)
  await ws.signed.setWorkflow(id, signedUrl)
  assert.equal(ws.target(id).signedPrepared.id, prepared.id)
  await ws.signed.stage(id, prepared.id)
  assert.equal(ws.target(id).workflow.url, otaUrl)
  assert.equal(ws.target(id).signedWorkflow.url, signedUrl)
  assert.deepEqual(f.published().releases.map(entry => entry.platform), ['ios', 'android'])
  assert.equal(f.seeds(), 1)
  await ws.signed.prepare(id, 4, [ios], otaUrl)
  await ws.builds.setWorkflow(id, null)
  assert.equal(ws.target(id).signedPrepared, null)
  assert.equal(ws.target(id).signedCatalog.releases.length, 2)
})

test('interrupted staging recovers the published head on retry, including after app restart', async t => {
  const f = await fixture(t), { ws, id } = f
  const prepared = await ws.signed.prepare(id, 4, [f.add('android', '1.0.0')])
  const stage = ws.pear.stage
  ws.pear.stage = async (...args) => {
    const result = await stage(...args)
    if (!args[2]) throw new Error('receipt lost')
    return result
  }
  await assert.rejects(ws.signed.stage(id, prepared.id), /receipt lost/)
  await ws.close()
  const restored = new Workspace(f.store)
  f.connect(restored)
  await assert.rejects(restored.signed.setWorkflow(id, null), /Resume/)
  const catalog = await restored.signed.stage(id, prepared.id)
  assert.equal(f.touches(), 1)
  assert.equal(f.seeds(), 1)
  assert.equal(catalog.releases.length, 1)
  assert.equal(restored.target(id).signedPublishing, null)
  assert.equal(catalog.verlink, 'pear://0.1.' + catalogLink.slice(7))
})

test('rejects invalid packages and gateway URLs without overwriting published builds', async t => {
  const f = await fixture(t), { ws, id } = f
  for (const url of ['http://example.org', 'https://a:b@example.org', 'https://example.org/?token=a', 'https://example.org/#x']) {
    await assert.rejects(ws.signed.setGateway(id, url), /HTTPS/)
  }
  const android = f.add('android', '1.0.0'), ios = f.add('ios', '1.0.0', { distribution: 'app-store' })
  await assert.rejects(ws.signed.prepare(id, 2, [android, ios]), /Invalid signed ios/)
  await assert.rejects(ws.signed.prepare(id, 2, [f.add('ios', '1.0.0', { sha256: '0'.repeat(64) })]), /digest/)
  await assert.rejects(ws.signed.prepare(id, 2, [android, android]), /one available artifact/)
  const prepared = await ws.signed.prepare(id, 2, [android])
  await ws.signed.stage(id, prepared.id)
  const other = await ws.signed.prepare(id, 4, [f.add('android', '2.0.0')])
  f.tamper()
  await assert.rejects(ws.signed.stage(id, other.id), /changed outside Grocer/)
  assert.equal(ws.target(id).signedCatalog.releases.length, 1)
  assert.equal(ws.target(id).signedPrepared.id, other.id)
})
