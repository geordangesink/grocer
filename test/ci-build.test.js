const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const os = require('node:os')
const fs = require('node:fs/promises')
const { gzipSync } = require('node:zlib')
const { buffer } = require('node:stream/consumers')
const { createHash } = require('node:crypto')
const tar = require('tar-stream')
const { extract } = require('../electron/ci-archive')
const { planBuild, prepareBuild, treeDigest } = require('../electron/ci-build')

const { zip } = require('../test-fixtures/zip')

const pkg = { name: 'sample', productName: 'Sample', version: '1.0.0' }
const linux = { id: 21, name: 'sample-linux-x64-appimage' }
const mac = { id: 22, name: 'sample-darwin-arm64-app.zip' }
const source = { id: 23, name: 'desktop-source-metadata' }
const mobile = { id: 24, name: 'sample-mobile-stage' }
const validSource = zip([['source-package.json', JSON.stringify(pkg)], ['source.json', JSON.stringify({ version: pkg.version })]])

async function fixture(t, allArtifacts, archives, platform = 'desktop') {
  const project = await fs.mkdtemp(path.join(os.tmpdir(), 'grocer-ci-build-'))
  t.after(() => fs.rm(project, { recursive: true, force: true }))
  await fs.writeFile(path.join(project, 'package.json'), JSON.stringify({ ...pkg, version: '2.0.0' }))
  await fs.writeFile(path.join(project, 'pear.json'), '{"policy":"local"}')
  const pear = { async run(args) {
    const flag = name => args[args.indexOf(name) + 1]
    const out = flag('--target')
    await fs.mkdir(out)
    await fs.copyFile(flag('--package'), path.join(out, 'package.json'))
    if (args.includes('--config')) await fs.copyFile(flag('--config'), path.join(out, 'pear.json'))
    for (const [index, arg] of args.entries()) {
      if (!/^--(darwin|linux|ios|android|win32)-/.test(arg)) continue
      const dir = path.join(out, 'by-arch', arg.slice(2).replace(/-app$/, ''), 'app')
      await fs.mkdir(dir, { recursive: true })
      const file = args[index + 1]
      await fs.cp(file, path.join(dir, path.basename(file)), { recursive: true, verbatimSymlinks: true })
    }
    return { final: { success: true } }
  } }
  return { target: { path: project, platform }, version: pkg.version, runId: 99,
    allArtifacts, artifacts: planBuild(allArtifacts, platform), pear,
    download: (artifact, dest) => fs.writeFile(dest, archives.get(artifact.id)),
    async validate(dir) { return { platforms: (await fs.readdir(path.join(dir, 'by-arch'))).sort(), version: JSON.parse(await fs.readFile(path.join(dir, 'package.json'))).version } } }
}

test('artifact planning selects Pear payloads for each target, excluding installers and signing inputs', () => {
  const ignored = ['sample-darwin-arm64-dmg', 'unsigned-sample-darwin-arm64-app.zip', 'sample-android-arm64-apk', 'sample-ios-arm64-ipa', 'debug-linux-x64-appimage']
  const all = [linux, mac, mobile, { ...linux, expired: true }, ...ignored.map(name => ({ name }))]
  assert.deepEqual(planBuild(all, 'desktop').map(a => a.arch), ['linux-x64', 'darwin-arm64'])
  assert.deepEqual(planBuild(all, 'mobile').map(a => a.id), [mobile.id])
  const generic = ['macos-arm64', 'sample-windows-x64', 'linux-arm64'].map(name => ({ name }))
  assert.deepEqual(planBuild(generic, 'desktop').map(a => [a.arch, a.kind]),
    [['darwin-arm64', 'app.zip'], ['win32-x64', 'msix'], ['linux-arm64', 'appimage']])
})

test('prepares the selected run manifest and config, reuses identical output, and preserves a changed deployment', async t => {
  const data = Buffer.from('binary')
  const meta = { version: pkg.version, runId: '99', arch: 'x64', platform: 'linux', kind: 'desktop',
    files: [{ name: 'Sample.AppImage', size: data.length, sha256: createHash('sha256').update(data).digest('hex') }] }
  const archives = new Map([[source.id, validSource], [linux.id, zip([['Sample.AppImage', data], ['artifact-metadata.json', JSON.stringify(meta)]])]])
  const opts = await fixture(t, [linux, source], archives)
  const result = await prepareBuild(opts)
  assert.deepEqual(result.platforms, ['linux-x64'])
  assert.equal(result.version, pkg.version)
  assert.equal(result.path, await fs.realpath(path.join(opts.target.path, 'dist', pkg.version)))
  assert.equal(JSON.parse(await fs.readFile(path.join(result.path, 'pear.json'))).policy, 'local')
  assert.equal((await prepareBuild(opts)).digest, result.digest)
  const deployed = path.join(result.path, 'by-arch/linux-x64/app/Sample.AppImage')
  await fs.writeFile(deployed, 'my changes')
  assert.notEqual(await treeDigest(result.path), result.digest)
  const alternate = await prepareBuild(opts)
  assert.equal(alternate.path, result.path + '-run-99-' + result.digest.slice(0, 16))
  assert.equal((await prepareBuild(opts)).path, alternate.path)
  assert.equal(await fs.readFile(deployed, 'utf8'), 'my changes')
  await fs.writeFile(path.join(alternate.path, 'package.json'), '{}')
  await assert.rejects(prepareBuild(opts), /prepared build folder has been changed/)
  assert.deepEqual((await fs.readdir(path.dirname(result.path))).sort(), [pkg.version, path.basename(alternate.path)])
  archives.set(linux.id, zip([['Sample.AppImage', 'wrong!'], ['artifact-metadata.json', JSON.stringify(meta)]]))
  await assert.rejects(prepareBuild(opts), /checksum/)
})

test('refuses to assign a different release version to a local manifest or prepared output', async t => {
  const opts = await fixture(t, [linux], new Map([[linux.id, zip([['Sample.AppImage', 'artifact']])]]))
  await assert.rejects(prepareBuild(opts), /Check out that version/)
  await assert.rejects(prepareBuild({ ...opts, version: '../app' }), /release version/)
  assert.deepEqual(await fs.readdir(path.join(opts.target.path, 'dist')), [])
})

test('preparing another architecture selection for one version preserves the first deployment', async t => {
  const windows = { id: 25, name: 'windows-x64' }
  const opts = await fixture(t, [linux, windows, source], new Map([
    [source.id, validSource], [linux.id, zip([['Sample.AppImage', 'linux']])],
    [windows.id, zip([['Sample.msix', 'windows'], ['Sample.pdb', 'symbols']])]
  ]))
  const first = await prepareBuild({ ...opts, artifacts: [opts.artifacts[0]] })
  const second = await prepareBuild(opts)
  assert.notEqual(first.path, second.path)
  assert.deepEqual(await fs.readdir(path.join(first.path, 'by-arch')), ['linux-x64'])
  assert.deepEqual(second.platforms, ['linux-x64', 'win32-x64'])
  assert.deepEqual(await fs.readdir(path.join(second.path, 'by-arch/win32-x64/app')), ['Sample.msix'])
})

test('preserves executable permissions and relative links in a nested macOS app ZIP', { skip: process.platform === 'win32' }, async t => {
  const nested = zip([['Sample.app/Contents/MacOS/Sample', 'program', 0o100755],
    ['Sample.app/Contents/Current', 'MacOS', 0o120777], ['__MACOSX/._Sample', 'metadata']])
  const opts = await fixture(t, [mac, source], new Map([[mac.id, zip([['Sample-app.zip', nested], ['Sample.dmg', 'installer']])], [source.id, validSource]]))
  const result = await prepareBuild(opts)
  const contents = path.join(result.path, 'by-arch/darwin-arm64/app/Sample.app/Contents')
  assert.equal(await fs.readlink(path.join(contents, 'Current')), 'MacOS')
  assert.equal((await fs.stat(path.join(contents, 'MacOS/Sample'))).mode & 0o111, 0o111)
})

test('uses the release package and config embedded in a mobile OTA stage', async t => {
  const pack = tar.pack()
  const packed = buffer(pack)
  pack.entry({ name: './package.json' }, JSON.stringify(pkg))
  pack.entry({ name: './pear.json' }, '{"policy":"ci"}')
  pack.entry({ name: './by-arch/ios-arm64/app/Sample/app.bundle' }, 'ota')
  pack.finalize()
  const archives = new Map([[mobile.id, zip([['stage.tar.gz', gzipSync(await packed)]])]])
  const opts = await fixture(t, [mobile], archives, 'mobile')
  const result = await prepareBuild(opts)
  assert.deepEqual(result.platforms, ['ios-arm64'])
  assert.equal(JSON.parse(await fs.readFile(path.join(result.path, 'pear.json'))).policy, 'ci')
})

test('rejects unsafe archive entries before they can write outside the private extraction directory', async t => {
  const opts = await fixture(t, [], new Map())
  const archive = path.join(opts.target.path, 'bad.zip')
  await fs.writeFile(archive, zip([['../unexpected', 'hello']]))
  await assert.rejects(extract(archive, path.join(opts.target.path, 'first')), /relative path|archive path|invalid/i)
  await fs.writeFile(archive, zip([['link', '../outside', 0o120777]]))
  await assert.rejects(extract(archive, path.join(opts.target.path, 'second')), /External symlink/)
})

const dev = 'pear://' + 'y'.repeat(52)
const production = 'pear://' + 'o'.repeat(52)
const zeroHex = 'pear://' + '0'.repeat(64)

function wrappedMac(manifest, config) {
  const app = 'Sample.app/Contents/Resources/app/'
  const entries = [[app + 'package.json', JSON.stringify(manifest)]]
  if (config) entries.push([app + 'build.json', JSON.stringify(config)])
  return zip([['Sample-app.zip', zip(entries)]])
}

test('reads the packaged updater key and matches the build’s own channel map across key encodings', async t => {
  const macPackage = { ...pkg, upgrade: zeroHex, grocer: { upgrades: { dev, production } } }
  const opts = await fixture(t, [mac], new Map([[mac.id, wrappedMac(macPackage)]]))
  const result = await prepareBuild(opts)
  assert.deepEqual(result.buildEvidence, { link: dev, channel: 'dev', source: 'Packaged app', complete: true })
  assert.equal(JSON.parse(await fs.readFile(path.join(result.path, 'package.json'))).upgrade, dev)
  assert.equal(JSON.parse(await fs.readFile(path.join(result.path, 'by-arch/darwin-arm64/app/Sample.app/Contents/Resources/app/package.json'))).upgrade, zeroHex)
})

test('matches an embedded link to the direct source map when the run label and legacy registry disagree', async t => {
  const manifest = { ...pkg, upgrade: { dev, production, default: 'pear://0.7.' + dev.slice(7) },
    grocer: { upgrades: { dev: production, production: dev } } }
  const archives = new Map([
    [mac.id, wrappedMac({ ...pkg, upgrade: dev })],
    [source.id, zip([['source-package.json', JSON.stringify(manifest)],
      ['source.json', JSON.stringify({ version: pkg.version, upgrade: dev, channel: 'production' })]])]
  ])
  const result = await prepareBuild(await fixture(t, [mac, source], archives))
  assert.equal(result.buildEvidence.channel, 'dev')
  assert.equal(JSON.parse(await fs.readFile(path.join(result.path, 'package.json'))).upgrade, dev)
})

test('incomplete coverage stays provisional; verified metadata for an opaque architecture can complete it', async t => {
  const bytes = Buffer.from('linux executable')
  const meta = { version: pkg.version, runId: '99', arch: 'x64', platform: 'linux', kind: 'desktop',
    upgrade: dev, files: [{ name: 'Sample.AppImage', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }] }
  const archives = new Map([[mac.id, wrappedMac({ ...pkg, upgrade: dev }, { channel: 'nightly' })], [linux.id, zip([['Sample.AppImage', bytes]])]])
  const opts = await fixture(t, [mac, linux], archives)
  const partial = await prepareBuild(opts)
  assert.deepEqual(partial.buildEvidence, { link: dev, channel: 'nightly', source: 'Packaged app', complete: false })
  archives.set(linux.id, zip([['Sample.AppImage', bytes], ['artifact-metadata.json', JSON.stringify(meta)]]))
  const confirmed = await prepareBuild(opts)
  assert.equal(confirmed.buildEvidence.complete, true)
  assert.equal(confirmed.buildEvidence.channel, 'nightly')
  archives.set(linux.id, zip([['Sample.AppImage', bytes], ['artifact-metadata.json', JSON.stringify({ ...meta, upgrade: production })]]))
  await assert.rejects(prepareBuild(opts), /different update links/)
})

test('an unresolved packaged map stays unresolved despite CI selecting a key', async t => {
  const map = { dev, production }
  const archives = new Map([[mac.id, wrappedMac({ ...pkg, upgrade: map })], [source.id, zip([
    ['source-package.json', JSON.stringify({ ...pkg, upgrade: map })], ['source.json', JSON.stringify({ version: pkg.version, upgrade: dev })]])]])
  const opts = await fixture(t, [mac, source], archives)
  const evidence = (await prepareBuild(opts)).buildEvidence
  assert.equal(evidence.link, null)
  assert.equal(evidence.complete, false)
  assert.equal(evidence.unresolvedPackage, true)
})

test('a checkout update link never becomes evidence for an opaque runtime', async t => {
  const named = { ...linux, name: 'Sample-1.0.0-x64.AppImage' }
  const opts = await fixture(t, [named], new Map([[linux.id, zip([['appimage/x64/' + named.name, 'binary']])]]))
  await fs.writeFile(path.join(opts.target.path, 'package.json'), JSON.stringify({ ...pkg, upgrade: production }))
  const result = await prepareBuild(opts)
  assert.deepEqual(result.buildEvidence, { link: null, channel: null, source: null, complete: false })
  assert.deepEqual(await fs.readdir(path.join(result.path, 'by-arch/linux-x64/app')), ['Sample.AppImage'])
})

test('reads the architecture and updater manifest inside a boilerplate MSIX without launching Windows', async t => {
  const item = { id: 26, name: 'Sample.msix' }
  const msix = zip([['AppxManifest.xml', '<Package><Identity ProcessorArchitecture="arm64"/></Package>'],
    ['app/resources/app/package.json', JSON.stringify({ ...pkg, upgrade: dev })], ['app/resources/app/build.json', '{"channel":"internal"}']])
  const opts = await fixture(t, [item], new Map([[item.id, zip([['Sample.msix', msix]])]]))
  const result = await prepareBuild(opts)
  assert.deepEqual(result.platforms, ['win32-arm64'])
  assert.deepEqual(result.buildEvidence, { link: dev, channel: 'internal', source: 'Packaged app', complete: true })
  await assert.rejects(prepareBuild({ ...opts, artifacts: [{ ...item, name: 'sample-win32-x64-msix' }], allArtifacts: [{ ...item, name: 'sample-win32-x64-msix' }] }), /architecture differs/)
})

test('a packaged CI override takes precedence over the source manifest default', async t => {
  const archives = new Map([
    [mac.id, wrappedMac({ ...pkg, upgrade: dev }, { channel: 'nightly' })],
    [source.id, zip([['source-package.json', JSON.stringify({ ...pkg, upgrade: production })],
      ['source.json', JSON.stringify({ version: pkg.version, upgrade: production })]])]
  ])
  const build = await prepareBuild(await fixture(t, [mac, source], archives))
  assert.equal(build.buildEvidence.link, dev)
  assert.equal(build.buildEvidence.complete, true)
  assert.equal(JSON.parse(await fs.readFile(path.join(build.path, 'package.json'))).upgrade, dev)
})
