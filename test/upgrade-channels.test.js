const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { Workspace } = require('../electron/workspace')

const key = letter => letter.repeat(51) + 'y'
const link = letter => 'pear://' + key(letter)
const policy = { namespace: 'sample-desktop', publicKeys: [key('n'), key('d')], quorum: 2 }
const read = async (dir, name) => JSON.parse(await fs.readFile(path.join(dir, name), 'utf8'))
const write = (dir, name, value) => fs.writeFile(path.join(dir, name), JSON.stringify(value, null, 2) + '\n')

async function fixture(t, desktopUpgrade, mobile = false) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grocer-channels-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const data = path.join(root, 'workspace')
  const minted = []
  const cli = {
    failAt: 0,
    expectedPolicy: policy,
    keys: [{ name: 'default', publicKey: Array.from({ length: 32 }, (_, index) => index), owned: true }],
    async run(args) {
      if (args[0] === 'touch') {
        if (this.failAt === minted.length + 1) throw new Error('Pear touch failed.')
        const value = link('befg'[minted.length])
        minted.push(value)
        return { final: { link: value } }
      }
      if (args[0] === 'multisig' && args[1] === 'link') {
        const config = JSON.parse(await fs.readFile(args[args.indexOf('--config') + 1], 'utf8'))
        assert.deepEqual(config.multisig.publicKeys, this.expectedPolicy.publicKeys)
        assert.equal(config.multisig.quorum, this.expectedPolicy.quorum)
        return { final: { link: config.multisig.namespace === policy.namespace ? link('p') : link('m') } }
      }
      if (args.slice(0, 3).join(' ') === 'multisig keys list') {
        assert.deepEqual(args, ['multisig', 'keys', 'list', '--json'])
        return { list: { keys: this.keys } }
      }
      throw new Error('Unexpected Pear command ' + args.join(' '))
    }
  }
  function open() {
    const workspace = new Workspace(data)
    workspace.pear.status.available = true
    workspace.pear.run = cli.run.bind(cli)
    return workspace
  }
  const workspace = open()
  const folders = {}
  for (const platform of mobile ? ['desktop', 'mobile'] : ['desktop']) {
    const dir = path.join(root, platform)
    await fs.mkdir(dir)
    await write(dir, 'package.json', { name: platform, version: '1.2.3', upgrade: platform === 'desktop' ? desktopUpgrade : undefined })
    await write(dir, 'pear.json', { updates: { minver: '1.0.0' } })
    folders[platform + 'Path'] = (await workspace.selectProject(dir)).path
  }
  await workspace.addApp({ name: 'Sample', ...folders })
  return { workspace, cli, minted, open }
}

function target(workspace, platform = 'desktop') {
  return workspace.getState().apps[0].targets.find(item => item.platform === platform)
}

function settings(target, overrides = {}) {
  return { revision: target.channels.revision, policy,
    dev: target.channels.dev || '', provision: target.channels.provision || '', ...overrides }
}

test('setup reuses the scalar build link for development and allocates only missing drives per target', async t => {
  const previous = link('z')
  const { workspace, minted, open } = await fixture(t, previous, true)
  const desktop = target(workspace)
  await workspace.saveChannels(desktop.id, settings(desktop))
  const configured = target(workspace)
  assert.equal((await read(desktop.path, 'package.json')).upgrade.dev, previous)
  assert.equal(configured.channels.active, null)
  assert.equal(configured.channels.production, link('p'))
  assert.equal(configured.channels.dev, previous)
  assert.equal(configured.channels.provision, minted[0])
  assert.equal(minted.length, 1)
  assert.notEqual(configured.channels.dev, configured.channels.provision)
  assert.equal(configured.devLink, configured.channels.dev)
  const config = await read(desktop.path, 'pear.json')
  assert.deepEqual(config.updates, { minver: '1.0.0' })
  assert.deepEqual(config.multisig, policy)

  const mobile = target(workspace, 'mobile')
  assert.equal((await read(mobile.path, 'package.json')).upgrade, undefined)
  await workspace.saveChannels(mobile.id, settings(mobile, {
    policy: { ...policy, namespace: 'sample-mobile' }
  }))
  assert.equal((await read(mobile.path, 'package.json')).upgrade.production, link('m'))
  assert.notEqual(target(workspace, 'mobile').channels.dev, configured.channels.dev)
  const reopened = open()
  await reopened.refreshMetadata(reopened.target(desktop.id))
  const saved = target(reopened)
  assert.equal(saved.channels.production, configured.channels.production)
  assert.equal(saved.channels.dev, configured.channels.dev)
  assert.equal(saved.channels.provision, configured.channels.provision)
  assert.equal(minted.length, 3)
})

test('a matching multisig takes precedence over the automatic development assignment', async t => {
  const production = link('p')
  const { workspace, minted } = await fixture(t, production)
  const imported = target(workspace)
  assert.equal(imported.policy, null)
  await workspace.saveChannels(imported.id, settings(imported, { existingChannel: 'auto' }))
  assert.deepEqual((await read(imported.path, 'package.json')).upgrade,
    { production, dev: minted[0], provision: minted[1] })
  assert.equal(minted.length, 2)
})

test('a placeholder scalar is replaced with the named upgrade channels', async t => {
  const { workspace } = await fixture(t, 'pear://<YOUR_KEY_HERE>')
  const before = target(workspace)
  await workspace.saveChannels(before.id, settings(before))
  const pkg = await read(before.path, 'package.json')
  assert.equal(pkg.upgrade.production, link('p'))
  assert.deepEqual(Object.keys(pkg.upgrade).sort(), ['dev', 'production', 'provision'])
  assert.equal(pkg.grocer, undefined)
})

test('a newly verified production link supersedes a provisional local development choice', async t => {
  const { workspace, minted } = await fixture(t, link('p'))
  const imported = target(workspace)
  await workspace.createDrive(imported.id, { useExisting: true, revision: imported.channels.revision })
  await workspace.saveChannels(imported.id, settings(target(workspace), { dev: link('p') }))
  const configured = target(workspace)
  assert.equal(configured.channels.production, link('p'))
  assert.equal(configured.devLink, minted[0])
  assert.equal(configured.channels.provision, minted[1])
})

for (const role of ['dev', 'provision', 'production', 'separate']) {
  test('setup can assign the original scalar as ' + role, async t => {
    const original = role === 'production' ? link('p') : link('z')
    const { workspace, minted } = await fixture(t, original)
    const imported = target(workspace)
    await workspace.saveChannels(imported.id, settings(imported, { existingChannel: role }))
    const pkg = await read(imported.path, 'package.json')
    assert.equal(pkg.upgrade[role === 'separate' ? 'default' : role], original)
    assert.equal(pkg.grocer, undefined)
    assert.equal(minted.length, ['dev', 'provision'].includes(role) ? 1 : 2)
  })
}

test('a contradictory production assignment fails before provisioning any drives or writing files', async t => {
  for (const [active, existingChannel] of [[link('z'), 'production'], [link('p'), 'dev'], [link('p'), 'provision']]) {
    const { workspace, minted } = await fixture(t, active)
    const imported = target(workspace)
    const files = ['package.json', 'pear.json'].map(name => path.join(imported.path, name))
    const contents = await Promise.all(files.map(file => fs.readFile(file, 'utf8')))
    await assert.rejects(workspace.saveChannels(imported.id, settings(imported, { existingChannel })), /production|multisig|signing/i)
    assert.equal(minted.length, 0)
    assert.deepEqual(await Promise.all(files.map(file => fs.readFile(file, 'utf8'))), contents)
  }
})

test('automatic assignment respects configured provision and local development drives', async t => {
  const active = link('u'), development = link('n')
  const { workspace, minted } = await fixture(t, active)
  const imported = target(workspace)
  const pkg = await read(imported.path, 'package.json')
  pkg.grocer = { upgrades: { provision: active } }
  await write(imported.path, 'package.json', pkg)
  workspace.patchTarget(imported.id, { devLink: development })
  await workspace.refreshMetadata(workspace.target(imported.id))
  await workspace.saveChannels(imported.id, settings(target(workspace)))
  assert.deepEqual((await read(imported.path, 'package.json')).upgrade,
    { production: link('p'), dev: development, provision: active })
  assert.equal(minted.length, 0)
})

test('automatic assignment keeps an unrelated active link when development is already occupied', async t => {
  const original = link('z'), development = link('d')
  const { workspace, minted } = await fixture(t, original)
  const imported = target(workspace)
  workspace.patchTarget(imported.id, { devLink: development })
  await workspace.saveChannels(imported.id, settings(target(workspace), { existingChannel: 'auto' }))
  const pkg = await read(imported.path, 'package.json')
  assert.equal(pkg.upgrade.default, original)
  assert.equal(pkg.upgrade.dev, development)
  assert.equal(pkg.upgrade.provision, minted[0])
  assert.equal(target(workspace).stageChannels.default, undefined)
  assert.equal(minted.length, 1)
})

test('development-only setup can bind an existing drive locally without generating keys or editing the project', async t => {
  const drive = link('z')
  const { workspace, minted, open } = await fixture(t, drive)
  const imported = target(workspace)
  const pkg = await read(imported.path, 'package.json')
  const config = await read(imported.path, 'pear.json')
  const options = { useExisting: true, revision: imported.channels.revision }
  assert.equal(await workspace.createDrive(imported.id, options), drive)
  assert.equal(await workspace.createDrive(imported.id, options), drive)
  assert.equal(target(open()).devLink, drive)
  assert.deepEqual(await read(imported.path, 'package.json'), pkg)
  assert.deepEqual(await read(imported.path, 'pear.json'), config)
  assert.equal(minted.length, 0)
})

test('development-only setup refuses stale choices and drives reserved for production or provision', async t => {
  const drive = link('p')
  const { workspace, minted } = await fixture(t, drive)
  const imported = target(workspace)
  const options = () => ({ useExisting: true, revision: target(workspace).channels.revision })
  const pkg = await read(imported.path, 'package.json')
  await write(imported.path, 'package.json', { ...pkg, grocer: { upgrades: { provision: drive } } })
  await assert.rejects(workspace.createDrive(imported.id, options()), /changed|refresh/i)
  await workspace.refreshMetadata(workspace.target(imported.id))
  await assert.rejects(workspace.createDrive(imported.id, options()), /provision/i)
  await write(imported.path, 'package.json', pkg)
  await write(imported.path, 'pear.json', { multisig: policy })
  await workspace.refreshMetadata(workspace.target(imported.id))
  await assert.rejects(workspace.createDrive(imported.id, options()), /production|multisig/i)
  assert.equal(target(workspace).devLink, null)
  assert.equal(minted.length, 0)
})

test('mapped projects import and fill channel links while keeping additional release lines', async t => {
  const extra = link('s'), existing = link('u')
  const { workspace, minted } = await fixture(t, { dev: existing, stage: extra, production: link('p') })
  const before = target(workspace)
  assert.equal(before.channels.format, 'map')
  assert.equal(before.channels.dev, existing)
  await workspace.saveChannels(before.id, settings(before))
  assert.deepEqual((await read(before.path, 'package.json')).upgrade,
    { stage: extra, dev: existing, provision: minted[0], production: link('p') })
  assert.equal(minted.length, 1)
  assert.equal(target(workspace).devLink, existing)
})

test('a scalar production manifest can explicitly switch to three existing channel links', async t => {
  const { workspace, minted } = await fixture(t, link('p'))
  const before = target(workspace)
  const choices = { dev: link('d'), provision: link('u') }
  await workspace.saveChannels(before.id, settings(before, choices))
  const channels = { production: link('p'), dev: choices.dev, provision: choices.provision }
  assert.deepEqual(await read(before.path, 'package.json'), { name: 'desktop', version: '1.2.3', upgrade: channels })
  const configured = target(workspace)
  assert.equal(configured.channels.format, 'map')
  await workspace.saveChannels(configured.id, settings(configured, choices))
  assert.equal(minted.length, 0)
  assert.deepEqual((await read(before.path, 'package.json')).upgrade, channels)
})

test('opening a legacy checkout leaves its manifest alone; saving moves only the channel registry', async t => {
  const { workspace, minted } = await fixture(t)
  const imported = target(workspace)
  const registry = { dev: link('d'), provision: link('u'), production: link('p'), nightly: link('n') }
  const pkg = { name: 'desktop', version: '1.0.0', upgrade: registry.dev, grocer: { title: 'Desk', upgrades: registry } }
  await write(imported.path, 'package.json', pkg)
  await workspace.refreshMetadata(workspace.target(imported.id))
  const before = target(workspace)
  assert.deepEqual(before.stageChannels, { dev: registry.dev, provision: registry.provision, nightly: registry.nightly })
  assert.deepEqual(await read(imported.path, 'package.json'), pkg)
  await workspace.saveChannels(before.id, settings(before, { format: 'scalar' }))
  assert.deepEqual(await read(before.path, 'package.json'), { ...pkg, upgrade: registry, grocer: { title: 'Desk' } })
  assert.equal(minted.length, 0)
})

test('a direct map accepts template placeholders and imports additional legacy channels', async t => {
  const { workspace, minted } = await fixture(t)
  const imported = target(workspace)
  const pkg = { name: 'desktop', upgrade: { dev: null, provision: 'pear://<KEY>', production: null }, grocer: { upgrades: { dev: link('d'), beta: link('b') } } }
  await write(imported.path, 'package.json', pkg)
  await workspace.refreshMetadata(workspace.target(imported.id))
  const before = target(workspace)
  assert.equal(before.channels.dev, link('d'))
  await workspace.saveChannels(before.id, settings(before))
  assert.deepEqual(await read(before.path, 'package.json'), { name: 'desktop', upgrade: { dev: link('d'), provision: minted[0], production: link('p'), beta: link('b') } })
  assert.equal(minted.length, 1)
})

test('migration preserves an unchanged pinned channel without making it a stage destination', async t => {
  const { workspace, minted } = await fixture(t)
  const imported = target(workspace)
  const pinned = 'pear://0.7.' + key('u')
  const registry = { dev: link('d'), provision: pinned, production: link('p'), rc: pinned }
  await write(imported.path, 'package.json', { name: 'desktop', upgrade: link('p'), grocer: { upgrades: registry } })
  await workspace.refreshMetadata(workspace.target(imported.id))
  await workspace.saveChannels(imported.id, settings(target(workspace)))
  assert.deepEqual((await read(imported.path, 'package.json')).upgrade, registry)
  assert.deepEqual(target(workspace).stageChannels, { dev: link('d') })
  assert.equal(minted.length, 0)
})

test('ambiguous legacy values fail before allocating drives or writing either manifest', async t => {
  const { workspace, minted } = await fixture(t)
  const imported = target(workspace)
  const config = await read(imported.path, 'pear.json')
  for (const [upgrade, legacy, error] of [
    [link('z'), { dev: link('d'), default: link('n') }, /default channel/],
    [{ nightly: link('d') }, { nightly: link('n') }, /conflicting nightly/],
    [{ provision: null }, 'invalid', /grocer.upgrades/],
    [{ production: 'pear://broken' }, {}, /production channel/],
    [{ provision: {} }, {}, /provision channel/]
  ]) {
    const pkg = { name: 'desktop', upgrade, grocer: { upgrades: legacy } }
    await write(imported.path, 'package.json', pkg)
    await workspace.refreshMetadata(workspace.target(imported.id))
    await assert.rejects(workspace.saveChannels(imported.id, settings(target(workspace))), error)
    assert.deepEqual(await read(imported.path, 'package.json'), pkg)
    assert.deepEqual(await read(imported.path, 'pear.json'), config)
  }
  assert.equal(minted.length, 0)
})

test('mapped production conflicts and external manifest edits leave the checkout untouched', async t => {
  const production = link('z')
  const { workspace } = await fixture(t, { production })
  const before = target(workspace)
  const pkg = await read(before.path, 'package.json')
  const config = await read(before.path, 'pear.json')
  const update = settings(before)
  await assert.rejects(workspace.saveChannels(before.id, update))
  assert.deepEqual(await read(before.path, 'package.json'), pkg)
  assert.deepEqual(await read(before.path, 'pear.json'), config)

  pkg.upgrade.production = link('p')
  pkg.version = '2.0.0'
  await write(before.path, 'package.json', pkg)
  await assert.rejects(workspace.saveChannels(before.id, update))
  assert.deepEqual(await read(before.path, 'package.json'), pkg)
  assert.deepEqual(await read(before.path, 'pear.json'), config)
})

test('setup resumes after a failed second drive allocation and a workspace restart', async t => {
  const { workspace, minted, cli, open } = await fixture(t, undefined)
  const before = target(workspace)
  cli.failAt = 2
  await assert.rejects(workspace.saveChannels(before.id, settings(before)))
  assert.equal(minted.length, 1)
  const reopened = open()
  cli.failAt = 0
  await reopened.refreshMetadata(reopened.target(before.id))
  const retry = target(reopened)
  await reopened.saveChannels(retry.id, settings(retry))
  assert.equal(minted.length, 2)
  assert.equal(target(reopened).channels.dev, minted[0])
  assert.equal((await read(before.path, 'package.json')).upgrade.production, link('p'))
  assert.equal(target(reopened).channels.provision, minted[1])
})

test('signer picker distinguishes machine keys from contacts and uses only the public list', async t => {
  const { workspace, cli } = await fixture(t)
  const run = t.mock.method(workspace.pear, 'run')
  cli.keys = [
    { name: 'Zoe', publicKey: key('z') },
    { name: 'Charlie', publicKey: key('c'), owned: true },
    { name: 'Alice', publicKey: key('n'), owned: false },
    { name: 'Bob', publicKey: key('b'), owned: true },
    { name: 'default', publicKey: key('d'), owned: true, privateKey: 'private fixture', at: { prv: '/private' } },
    { name: 'Invalid', publicKey: 'invalid', owned: true },
    { name: null, publicKey: key('u') },
    null
  ]
  assert.deepEqual(await workspace.signers(), [
    { name: 'default', publicKey: key('d'), owned: true },
    { name: 'Bob', publicKey: key('b'), owned: true },
    { name: 'Charlie', publicKey: key('c'), owned: true },
    { name: 'Alice', publicKey: key('n'), owned: false },
    { name: 'Zoe', publicKey: key('z'), owned: false }
  ])
  assert.deepEqual(run.mock.calls.map(call => call.arguments[0]), [['multisig', 'keys', 'list', '--json']])
  cli.keys.find(entry => entry?.name === 'default').owned = false
  assert.deepEqual((await workspace.signers()).map(signer => signer.name), ['Bob', 'Charlie', 'default', 'Alice', 'Zoe'])
})

test('a selected machine key can configure production with no pasted keys', async t => {
  const { workspace, cli } = await fixture(t, link('z'))
  const [signer] = await workspace.signers()
  cli.expectedPolicy = { ...policy, quorum: 1, publicKeys: [signer.publicKey] }
  const imported = target(workspace)
  await workspace.saveChannels(imported.id, settings(imported, {
    selectedSignerKeys: [signer.publicKey], policy: { ...policy, publicKeys: [], quorum: 1 }
  }))
  assert.deepEqual((await read(imported.path, 'pear.json')).multisig, cli.expectedPolicy)
})

test('Pear CLI public-key byte arrays are decoded into shareable signing keys', async t => {
  const { workspace, cli } = await fixture(t)
  const zeros = Array(32).fill(0)
  const full = Array(32).fill(255)
  const invalid = [zeros.slice(1), [...zeros, 0], [-1, ...zeros.slice(1)], [256, ...zeros.slice(1)], [1.5, ...zeros.slice(1)]]
  cli.keys = [
    { name: 'default', owned: true, publicKey: full },
    { name: 'zero', owned: true, publicKey: zeros },
    { name: 'buffer', owned: false, publicKey: { type: 'Buffer', data: Array.from({ length: 32 }, (_, index) => index) } },
    { name: 'hex', owned: false, publicKey: 'AA'.repeat(32) },
    ...invalid.map((publicKey, index) => ({ name: 'invalid-' + index, publicKey, owned: true }))
  ]
  assert.deepEqual(await workspace.signers(), [
    { name: 'default', publicKey: '9'.repeat(51) + 'o', owned: true },
    { name: 'zero', publicKey: key('y'), owned: true },
    { name: 'buffer', publicKey: 'yyyoryarywdyqnyjbefoadeqbhebnrounoktcfaadrpbs8y7daxo', owned: false },
    { name: 'hex', publicKey: 'ik'.repeat(25) + 'iy', owned: false }
  ])
})

test('pasted keys keep their order and equivalent selected keys count once toward quorum', async t => {
  const { workspace, cli, minted } = await fixture(t, link('z'))
  const imported = target(workspace)
  const publicKeys = [key('n'), '00'.repeat(32)]
  const selectedSignerKeys = [key('y'), key('d')]
  const form = quorum => settings(imported, { selectedSignerKeys, policy: { ...policy, publicKeys, quorum } })
  await assert.rejects(workspace.saveChannels(imported.id, form(4)), /signature|quorum/i)
  assert.equal(minted.length, 0)
  assert.equal((await read(imported.path, 'pear.json')).multisig, undefined)
  cli.expectedPolicy = { ...policy, quorum: 3, publicKeys: [key('n'), key('y'), key('d')] }
  await workspace.saveChannels(imported.id, form(3))
  assert.deepEqual((await read(imported.path, 'pear.json')).multisig, cli.expectedPolicy)
})

test('duplicate pasted entries still need correcting before the policy can be saved', async t => {
  const { workspace, minted } = await fixture(t, link('z'))
  const imported = target(workspace)
  await assert.rejects(workspace.saveChannels(imported.id, settings(imported, {
    policy: { ...policy, publicKeys: [key('y'), '00'.repeat(32)] }
  })), /different|duplicate|unique/i)
  assert.equal(minted.length, 0)
})

test('a pinned scalar migrates intact alongside its development drive', async t => {
  const active = 'pear://0.12.' + key('z')
  const { workspace, minted } = await fixture(t, active)
  const imported = target(workspace)
  await workspace.saveChannels(imported.id, settings(imported))
  const configured = target(workspace)
  assert.equal(configured.channels.default, active)
  assert.equal(configured.channels.dev, link('z'))
  await workspace.saveChannels(configured.id, settings(configured))
  assert.equal((await read(imported.path, 'package.json')).upgrade.default, active)
  assert.equal(minted.length, 1)
})

test('a hexadecimal scalar migrates to the equivalent canonical development drive', async t => {
  const original = 'pear://' + '00'.repeat(32)
  const { workspace, minted } = await fixture(t, original)
  const imported = target(workspace)
  await workspace.saveChannels(imported.id, settings(imported))
  const configured = target(workspace)
  assert.equal(configured.channels.default, null)
  assert.equal(configured.channels.dev, link('y'))
  await workspace.saveChannels(configured.id, settings(configured))
  assert.equal((await read(imported.path, 'package.json')).upgrade.dev, link('y'))
  assert.equal(minted.length, 1)
})

test('a staged release stays attached to its original development drive', async t => {
  const { workspace } = await fixture(t)
  const imported = target(workspace)
  await workspace.saveChannels(imported.id, settings(imported))
  const configured = target(workspace)
  workspace.patchTarget(configured.id, { latest: { verlink: 'pear://0.1.' + configured.devLink.slice(7) } })
  await assert.rejects(workspace.saveChannels(configured.id, settings(configured, { dev: link('z') })), /current development drive/)
  assert.equal(target(workspace).devLink, configured.devLink)
  assert.equal((await read(imported.path, 'package.json')).upgrade.dev, configured.devLink)
})
