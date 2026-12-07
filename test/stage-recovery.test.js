const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { Workspace } = require('../electron/workspace')

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grocer-recovery-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const dir = path.join(root, 'build'), storage = path.join(root, 'grocer')
  const payload = path.join(dir, 'by-arch', 'linux-x64', 'app', 'Sample.AppImage')
  await fs.mkdir(path.dirname(payload), { recursive: true })
  await fs.writeFile(payload, 'reviewed build')
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'Sample', version: '1.0.0' }))
  const ws = new Workspace(storage)
  await fs.mkdir(ws.snapshots)
  const folder = await ws.selectProject(dir)
  const app = await ws.addApp({ name: 'Sample', desktopPath: folder.path, mobilePath: folder.path })
  const [desktop, mobile] = app.targets
  const key = 'y'.repeat(52)
  ws.patchTarget(desktop.id, { devLink: 'pear://' + key })
  return { ws, storage, dir, payload, desktop, mobile, base: 'pear://0.0.' + key, head: 'pear://0.5.' + key }
}

test('an interrupted first stage is recovered only when the preserved artifact matches the published head', async t => {
  const { ws, storage, dir, payload, desktop, base, head } = await fixture(t)
  ws.pear.stage = async (_dir, _link, dry) => {
    if (dry) return { base, totalChanges: 2 }
    throw new Error('connection closed before receipt')
  }
  const selected = await ws.selectArtifact(desktop.id, dir)
  const preview = await ws.previewStage(desktop.id, selected.path)
  assert.equal(preview.updateChannel.name, null)
  await assert.rejects(ws.stage(desktop.id, preview.id), /Confirm which update channel/)
  await assert.rejects(ws.stage(desktop.id, preview.id, 'dev'), /before receipt/)
  await fs.writeFile(payload, 'new unreviewed build')
  await ws.close()
  const reopened = new Workspace(storage)
  reopened.pear.status.available = true
  let matches = false
  reopened.pear.stage = async (snapshot, _link, dry) => {
    assert(dry)
    const captured = path.join(snapshot, path.relative(dir, payload))
    assert.equal(await fs.readFile(captured, 'utf8'), 'reviewed build')
    return { base: head, totalChanges: matches ? 0 : 1 }
  }
  await reopened.cleanSnapshots()
  await reopened.reconcile(desktop.id)
  assert.equal(reopened.target(desktop.id).latest, null)
  assert(reopened.target(desktop.id).pendingStage)
  matches = true
  await reopened.reconcile(desktop.id)
  assert.equal(reopened.target(desktop.id).latest.verlink, head)
  assert.equal(reopened.target(desktop.id).latest.recovered, true)
  assert.equal(reopened.target(desktop.id).pendingStage, null)
  assert.deepEqual(await fs.readdir(reopened.snapshots), [])
})

test('artifact selection verifies platform family and packaged content', async t => {
  const { ws, dir, payload, desktop, mobile } = await fixture(t)
  assert.deepEqual((await ws.selectArtifact(desktop.id, dir)).platforms, ['linux-x64'])
  await assert.rejects(ws.selectArtifact(mobile.id, dir), /mobile deployment/)
  await fs.rm(payload)
  await assert.rejects(ws.selectArtifact(desktop.id, dir), /no built app/)
  await fs.rm(path.join(dir, 'by-arch', 'linux-x64'), { recursive: true })
  const bundle = path.join(dir, 'by-arch', 'ios-arm64', 'app', 'Sample', 'app.bundle')
  await fs.mkdir(path.dirname(bundle), { recursive: true })
  await fs.writeFile(bundle, 'mobile')
  assert.deepEqual((await ws.selectArtifact(mobile.id, dir)).platforms, ['ios-arm64'])
})
