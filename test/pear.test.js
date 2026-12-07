const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { Pear } = require('../electron/pear')

const key = 'y'.repeat(52)
const drive = 'pear://' + key
const before = 'pear://0.3.' + key
const after = 'pear://0.5.' + key

function stageEvents(revision) {
  const pear = new Pear()
  pear.start = (args, { onEvent }) => {
    onEvent('staging', { verlink: before })
    onEvent('byte-diff', { type: 1, message: '/package.json' })
    onEvent('complete', { dryRun: args.includes('--dry-run') })
    if (revision) onEvent('addendum', { verlink: revision })
    return { done: Promise.resolve() }
  }
  return pear
}

test('a preview records the base and a stage records the revision Pear actually wrote', async () => {
  const preview = await stageEvents().stage('/payload', drive, true)
  assert.equal(preview.base, before)
  assert.deepEqual(preview.changes, [{ type: 'add', path: '/package.json' }])
  const release = await stageEvents(after).stage('/payload', drive, false)
  assert.equal(release.verlink, after)
})

test('a completed stage needs a resulting revision on the selected drive', async () => {
  for (const result of [null, 'pear://0.5.' + 'b'.repeat(52)]) {
    await assert.rejects(stageEvents(result).stage('/payload', drive, false), /revision/i)
  }
})

test('signed catalog previews can track metadata updates beyond the normal display limit', async () => {
  const pear = new Pear()
  pear.start = (_, { onEvent }) => {
    onEvent('staging', { verlink: before })
    for (let i = 0; i < 1001; i++) onEvent('byte-diff', { type: 1, message: '/builds/' + i + '/package.json' })
    for (const message of ['/package.json', '/grocer-releases.json', '/unrelated']) onEvent('byte-diff', { type: 0, message })
    onEvent('complete', {})
    return { done: Promise.resolve() }
  }
  assert.equal((await pear.stage('/payload', drive, true)).changes.length, 1000)
  const trackPaths = new Set(['/package.json', '/grocer-releases.json'])
  const preview = await pear.stage('/payload', drive, true, { trackPaths })
  assert.deepEqual(preview.changes.slice(1000).map(change => change.path), [...trackPaths])
  assert.deepEqual(preview.counts, { add: 1001, change: 3, remove: 0 })
})

test('a structured Pear failure takes precedence over a successful process exit', async () => {
  const pear = new Pear()
  pear.status = { available: true, path: process.execPath }
  const event = JSON.stringify({ tag: 'error', data: { message: 'stage failed' } })
  const final = JSON.stringify({ tag: 'final', data: { success: false } })
  await assert.rejects(pear.run(['-e', 'console.log(process.argv.slice(1).join("\\n"))', event, final]), /stage failed/)
})

function installEvents(events) {
  const pear = new Pear()
  pear.status.available = true
  const commands = []
  pear.start = (args, { onEvent }) => {
    commands.push(args)
    for (const [tag, data] of events) onEvent(tag, data)
    return { done: Promise.resolve() }
  }
  return { pear, commands }
}

test('install uses the host defaults and the completed CLI receipt for each target', async () => {
  const host = process.platform + '-' + process.arch
  const { pear, commands } = installEvents([
    ['installing', { link: drive, host }],
    ['stats', { download: { bytes: 4096, speed: 144 }, peers: 2 }],
    ['app', { app: 'Example', version: '1.0', dest: process.execPath }],
    ['final', { success: true, installed: 1, exists: [{ filename: 'Other', ext: '.app', dest: null }] }]
  ])
  const updates = []
  const result = await pear.install('  ' + drive + '/ ', status => updates.push(status))
  assert.deepEqual(commands, [['install', '--json', drive]])
  assert.deepEqual(updates[1], { host, app: '', bytes: 4096, speed: 144, peers: 2 })
  assert.equal(updates[2].app, 'Example')
  assert.deepEqual(result, { installed: 1, existing: ['Other.app'],
    apps: [{ name: 'Example', version: '1.0', destination: process.execPath }] })
  const hex = 'pear://' + 'FF'.repeat(32)
  await pear.install(hex)
  assert.deepEqual(commands[1], ['install', '--json', hex.toLowerCase()])
})

test('install accepts only bare unversioned drive origins', async () => {
  const { pear, commands } = installEvents([])
  for (const invalid of [null, '--to=/tmp', '/tmp/app', drive + '/file', drive + '?a=1', drive + '#hash',
    'file:///tmp/app', 'pear://user@' + key, 'pear://not-a-drive']) {
    await assert.rejects(pear.install(invalid), /drive link/)
  }
  await assert.rejects(pear.install(after), /unversioned/)
  assert.deepEqual(commands, [])
})

test('install rejects incomplete receipts and missing destinations', async () => {
  const app = ['app', { app: 'Example', dest: process.execPath }]
  const final = ['final', { success: true, installed: 1, exists: [] }]
  for (const events of [[app], [final], [app, ['final', { success: true, installed: 0 }]]]) {
    await assert.rejects(installEvents(events).pear.install(drive), /did not confirm/)
  }
  const missing = path.join(__dirname, 'missing-install-target')
  await assert.rejects(installEvents([['app', { app: 'Example', dest: missing }], final]).pear.install(drive),
    /Could not verify/)
})
