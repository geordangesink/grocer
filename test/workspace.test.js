const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { Workspace } = require('../electron/workspace')

test('desktop installs need no project, report progress and serialize native installation', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grocer-install-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const workspace = new Workspace(root)
  let finish
  const result = { installed: 1, apps: [{ name: 'Example', destination: '/tmp/Example.app' }], existing: [] }
  workspace.pear.install = async (_link, update) => {
    update({ bytes: 42, peers: 1 })
    return new Promise(resolve => { finish = resolve })
  }
  const link = 'pear://' + 'y'.repeat(52)
  const installation = workspace.installDesktopApp(link)
  await assert.rejects(workspace.installDesktopApp(link), /already running/)
  assert.equal(workspace.getState().desktopInstall.bytes, 42)
  await assert.rejects(workspace.setPear('elsewhere'), /Finish/)
  finish(result)
  assert.deepEqual(await installation, result)
  assert.equal(workspace.getState().desktopInstall, null)
  workspace.pear.install = async () => { throw new Error('No matching architecture') }
  await assert.rejects(workspace.installDesktopApp(link), /No matching architecture/)
  assert.equal(workspace.getState().desktopInstall, null)
  assert.deepEqual(workspace.getState().apps, [])
})

test('a relocated checkout keeps its target identity and can be removed without touching its files', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grocer-workspace-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const data = path.join(root, 'workspace')
  const project = path.join(root, 'project')
  const relocated = path.join(root, 'moved')
  const manifest = JSON.stringify({ name: 'sample', version: '1.0.0' })
  await fs.mkdir(project)
  await fs.writeFile(path.join(project, 'package.json'), manifest)

  const workspace = new Workspace(data)
  const selected = await workspace.selectProject(project)
  const app = await workspace.addApp({ name: 'Sample', desktopPath: selected.path })
  await fs.rename(project, relocated)
  const replacement = await workspace.selectProject(relocated)
  const repaired = await workspace.attachTarget(app.id, 'desktop', replacement.path)
  assert.equal(repaired.targets[0].id, app.targets[0].id)

  const reopened = new Workspace(data)
  assert.equal(reopened.getState().apps[0].targets[0].path, replacement.path)
  await reopened.removeApp(app.id)
  assert.equal(new Workspace(data).getState().apps.length, 0)
  assert.equal(await fs.readFile(path.join(relocated, 'package.json'), 'utf8'), manifest)
})
