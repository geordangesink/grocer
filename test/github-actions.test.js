const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { parseWorkflow, GitHubActions } = require('../electron/github-actions')
const { zip } = require('../test-fixtures/zip')

const target = 'https://github.com/acme/ci/actions/workflows/build.yml'
const api = '/repos/acme/ci/actions'
const archive = Buffer.from('UEsDBBQAAAAAAK61fl0t/FXTHwAAAB8AAAALAAAAc291cmNlLmpzb257InZlcnNpb24iOiIxLjAuMCIsInJ1bklkIjoiNiJ9UEsBAhQDFAAAAAAArrV+XS38VdMfAAAAHwAAAAsAAAAAAAAAAAAAAIABAAAAAHNvdXJjZS5qc29uUEsFBgAAAAABAAEAOQAAAEgAAAAAAA==', 'base64')
const digest = 'sha256:' + createHash('sha256').update(archive).digest('hex')
const run = { id: 6, run_number: 4, run_attempt: 2, display_title: 'CI', head_branch: 'main', status: 'completed', conclusion: 'success', path: '.github/workflows/build.yml' }
const metadata = { id: 123, name: 'desktop-source-metadata', size_in_bytes: archive.length, expired: false, workflow_run: { id: 6 }, digest }
const zipRedirect = () => new Response(null, { status: 302, headers: { location: 'https://assets.example/download' } })
const json = (object, next = false) => Response.json(object, { headers: next ? { link: '<https://api.github.com/page2>; rel="next"' } : {} })

function fixture(respond, storage = () => assert.fail('Unexpected artifact download')) {
  return new GitHubActions({
    token: async () => 'test-only',
    async fetch(input, options) {
      const url = new URL(input)
      if (url.hostname === 'assets.example') {
        assert.equal(options.headers?.Authorization, undefined)
        return storage(options, url)
      }
      assert.equal(url.origin, 'https://api.github.com')
      assert.equal(options.headers.Authorization, 'Bearer test-only')
      assert.equal(options.redirect, 'manual')
      assert.ok(url.pathname.startsWith(api + '/'))
      return respond(url.pathname.slice(api.length) + url.search)
    }
  })
}

test('normalizes GitHub workflow URLs and rejects non-workflow paths', () => {
  assert.deepEqual(parseWorkflow(target + '/?query=branch%3Amain#top'), { owner: 'acme', repo: 'ci', file: 'build.yml', url: target })
  assert.equal(parseWorkflow(target.replace('build.yml', 'Build%20app.yaml')).file, 'Build app.yaml')
  for (const invalid of ['build.yml', target.replace('https:', 'http:'), target.replace('github.com', 'user@github.com'),
    target.replace('github.com', 'github.com.example'), target.replace('build.yml', '%2Fbuild.yml'), target.replace('workflows/build.yml', 'runs/6')]) {
    assert.throws(() => parseWorkflow(invalid), /workflow URL/)
  }
})

test('loads versioned runs with authoritative source metadata, tag fallbacks and pagination', async () => {
  let previews = 0
  const github = fixture(endpoint => {
    switch (endpoint) {
      case '/workflows/build.yml/runs?per_page=15&page=1':
        return json({ workflow_runs: [run, { ...run, id: 5, head_branch: 'v1.2.0-rc.3' }, { ...run, id: 4, display_title: 'Fix 3.2.1 docs' }] }, true)
      case '/workflows/build.yml/runs?per_page=15&page=2': return json({ workflow_runs: [] })
      case '/runs/6/artifacts?per_page=100&page=1': return json({ artifacts: [metadata] })
      case '/runs/5/artifacts?per_page=100&page=1': return new Response(null, { status: 404 })
      case '/runs/4/artifacts?per_page=100&page=1': return json({ artifacts: [] })
      case '/artifacts/123/zip': return zipRedirect()
      default: assert.fail(endpoint)
    }
  }, ({ headers }) => {
    assert.equal(headers.Range, 'bytes=0-' + (archive.length - 1))
    previews++
    return new Response(archive)
  })
  const { runs, nextPage } = await github.runs(parseWorkflow(target))
  assert.equal(nextPage, 2)
  assert.deepEqual(runs.map(r => [r.id, r.version, r.versionSource]), [[6, '1.0.0', 'Build metadata'], [5, '1.2.0-rc.3', 'Git ref'], [4, null, null]])
  assert.equal(runs[0].number, 4)
  assert.equal(runs[0].attempt, 2)
  assert.deepEqual(await github.runs(target, 2), { runs: [], nextPage: null })
  await github.runs(target)
  assert.equal(previews, 1)
})

test('lists all artifact pages including expired builds and verifies the selected workflow', async () => {
  const github = fixture(endpoint => {
    switch (endpoint) {
      case '/runs/6': return json(run)
      case '/runs/7': return json({ ...run, id: 7, path: '.github/workflows/other.yml' })
      case '/runs/6/artifacts?per_page=100&page=1': return json({ artifacts: [metadata] }, true)
      case '/runs/6/artifacts?per_page=100&page=2': return json({ artifacts: [{ ...metadata, id: 124, expired: true }, metadata] })
      default: assert.fail(endpoint)
    }
  })
  const results = await github.artifacts(target, 6)
  assert.deepEqual(results.map(r => [r.id, r.expired, r.size, r.digest]), [[123, false, archive.length, digest], [124, true, archive.length, digest]])
  assert.equal(results[1].url, 'https://github.com/acme/ci/actions/runs/6/artifacts/124')
  await assert.rejects(github.artifacts(target, 7), /different workflow/)
  await assert.rejects(github.artifacts(target, '6/other'), /Invalid GitHub ID/)
})

test('downloads only artifacts from the selected run, verifies bytes, and cleans partial files', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grocer-gh-test-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  let item = { ...metadata, name: '../outside' }, currentAttempt = 2, requests = 0, redirects = 0
  const github = fixture(endpoint => {
    switch (endpoint) {
      case '/runs/6': return json({ ...run, run_attempt: currentAttempt })
      case '/artifacts/123': return json(item)
      case '/artifacts/123/zip': redirects++; return zipRedirect()
      default: assert.fail(endpoint)
    }
  }, () => ++requests === 1 ? new Response(null, { status: 403 }) : new Response(archive))
  const progress = []
  const destination = await github.download(target, 6, { id: 123 }, dir, (bytes, total) => progress.push([bytes, total]), 2)
  assert.equal(destination, path.join(dir, '123.zip'))
  assert.deepEqual(await fs.readFile(destination), archive)
  assert.equal(redirects, 2)
  assert.deepEqual(progress.at(-1), [archive.length, archive.length])
  await fs.unlink(destination)
  await assert.rejects(github.download(target, 6, { id: 123 }, dir, () => { currentAttempt = 3 }, 2), /new attempt/)
  await assert.rejects(github.download(target, 6, { id: 123 }, dir, undefined, 2), /new attempt/)
  item = { ...metadata, digest: 'sha256:' + '0'.repeat(64) }
  await assert.rejects(github.download(target, 6, { id: 123 }, dir), /size or digest/)
  item = { ...metadata, workflow_run: { id: 7 } }
  await assert.rejects(github.download(target, 6, { id: 123 }, dir), /selected run/)
  item = { ...metadata, expired: true }
  await assert.rejects(github.download(target, 6, { id: 123 }, dir), /expired/)
  assert.deepEqual(await fs.readdir(dir), [])
})

test('assembles large archives from checked concurrent ranges and falls back when storage ignores Range', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grocer-gh-range-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const data = Buffer.alloc(17 * 1024 * 1024 + 19)
  for (let i = 0; i < data.length; i += 1024 * 1024) data.fill(i / (1024 * 1024), i, Math.min(i + 1024 * 1024, data.length))
  const item = { ...metadata, size_in_bytes: data.length, digest: 'sha256:' + createHash('sha256').update(data).digest('hex') }
  let mode = 'ranges', active = 0, concurrent = 0, ranges = 0, full = 0
  const github = fixture(endpoint => {
    if (endpoint === '/runs/6') return json(run)
    if (endpoint === '/artifacts/123') return json(item)
    if (endpoint === '/artifacts/123/zip') return zipRedirect()
    assert.fail(endpoint)
  }, async options => {
    const range = options.headers?.Range
    if (!range) { full++; return new Response(data) }
    ranges++
    if (mode === 'fallback') return new Response(null, { status: 200 })
    const [, start, end] = range.match(/^bytes=(\d+)-(\d+)$/).map(Number)
    const slice = data.subarray(start, end + 1)
    concurrent = Math.max(concurrent, ++active)
    await new Promise(resolve => setImmediate(resolve))
    active--
    return new Response(slice, { status: 206, headers: { 'content-range': 'bytes ' + (mode === 'invalid' ? start + 1 : start) + '-' + end + '/' + data.length } })
  })
  let progress = 0
  const zipped = await github.download(target, 6, item, dir, bytes => { assert.ok(bytes >= progress); progress = bytes })
  assert.equal(progress, data.length)
  assert.ok(concurrent > 1)
  assert.equal(ranges, 5)
  assert.equal(full, 0)
  assert.deepEqual(await fs.readFile(zipped), data)
  await fs.unlink(zipped)
  mode = 'fallback'
  await github.download(target, 6, item, dir)
  assert.equal(ranges, 6)
  assert.equal(full, 1)
  await fs.unlink(zipped)
  mode = 'invalid'
  await assert.rejects(github.download(target, 6, item, dir), /incorrect byte range/)
  assert.deepEqual(await fs.readdir(dir), [])
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(github.download(target, 6, item, dir, undefined, 2, controller.signal), /abort/i)
})

test('cancelling an active artifact transfer closes its stream and removes the partial file', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'grocer-gh-cancel-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const controller = new AbortController()
  const github = fixture(endpoint => {
    if (endpoint === '/runs/6') return json(run)
    if (endpoint === '/artifacts/123') return json(metadata)
    if (endpoint === '/artifacts/123/zip') return zipRedirect()
    assert.fail(endpoint)
  }, ({ signal }) => new Response(new ReadableStream({
    start(stream) {
      signal.addEventListener('abort', () => stream.error(signal.reason), { once: true })
      stream.enqueue(archive.subarray(0, 5))
    }
  })))
  await assert.rejects(github.download(target, 6, metadata, dir, bytes => {
    if (bytes > 0) controller.abort()
  }, 2, controller.signal), /abort/i)
  assert.deepEqual(await fs.readdir(dir), [])
})

test('discovers versions inside named stage, runtime and native artifacts using bounded previews', async () => {
  const size = 8 * 1024 * 1024
  const prefix = size - archive.length
  const large = Buffer.alloc(size)
  archive.copy(large, prefix)
  const directoryOffset = large.readUInt32LE(size - 6)
  large.writeUInt32LE(prefix + directoryOffset, size - 6)
  large.writeUInt32LE(prefix, prefix + directoryOffset + 42)

  for (const name of ['lantern-desktop-stage', 'lantern-mobile-stage', 'lantern-linux-arm64-appimage', 'lantern-android-aab', 'lantern-debug-logs']) {
    let bytes = 0
    const github = fixture(endpoint => {
      if (endpoint === '/runs/6') return json(run)
      if (endpoint === '/runs/6/artifacts?per_page=100&page=1') return json({ artifacts: [{ ...metadata, name, size_in_bytes: size }] })
      if (endpoint === '/artifacts/123/zip') return zipRedirect()
      assert.fail(endpoint)
    }, ({ headers }) => {
      const match = /^bytes=(\d+)-(\d+)$/.exec(headers.Range)
      const start = Number(match[1]), end = Number(match[2])
      bytes += end - start + 1
      return new Response(large.subarray(start, end + 1), { status: 206, headers: { 'content-range': 'bytes ' + start + '-' + end + '/' + size } })
    })
    const summary = await github.run(target, 6)
    if (name.endsWith('logs')) {
      assert.equal(summary.version, null)
      assert.equal(bytes, 0)
    } else {
      assert.equal(summary.version, '1.0.0', name)
      assert.ok(bytes > 0 && bytes <= 96 * 1024)
    }
  }
})

test('reads per-platform update drives from matching source manifests and returns the workflow channel separately', async () => {
  const desktopDrive = 'pear://' + 'y'.repeat(52)
  const mobileDrive = 'pear://' + 'o'.repeat(52)
  const genericDrive = 'pear://0.5.' + 'b'.repeat(51) + 'y'
  const source = (link, version = '1.0.0') => ['source.json', JSON.stringify({ version, upgrade: link })]
  const pkg = (link, version = '1.0.0') => ['source-package.json', JSON.stringify({ name: 'sample', version, upgrade: link })]

  async function check(inputs, entries, list = false) {
    const archives = entries.map(([name, files], i) => {
      const body = zip(files)
      return { item: { ...metadata, id: i + 1, name, size_in_bytes: body.length, digest: 'sha256:' + createHash('sha256').update(body).digest('hex') }, body }
    })
    const github = fixture(endpoint => {
      const raw = { ...run, inputs }
      if (endpoint === '/runs/6') return json(raw)
      if (endpoint === '/workflows/build.yml/runs?per_page=15&page=1') return json({ workflow_runs: [raw] })
      if (endpoint === '/runs/6/artifacts?per_page=100&page=1') return json({ artifacts: archives.map(a => a.item) })
      const id = /^\/artifacts\/(\d+)\/zip$/.exec(endpoint)?.[1]
      assert.ok(id)
      return new Response(null, { status: 302, headers: { location: 'https://assets.example/' + id } })
    }, (_, url) => new Response(archives[Number(url.pathname.slice(1)) - 1].body))
    return list ? (await github.runs(target)).runs[0] : github.run(target, run.id)
  }

  const verified = [
    ['desktop-source-metadata', [pkg(desktopDrive), source('pear://' + '00'.repeat(32))]],
    ['mobile-source-metadata', [source(mobileDrive), pkg(mobileDrive)]],
    ['source-metadata', [pkg(genericDrive), source(genericDrive)]]
  ]
  for (const list of [false, true]) {
    const result = await check({ channel: 'stage' }, verified, list)
    assert.equal(result.version, '1.0.0')
    assert.equal(result.workflowChannel, 'stage')
    assert.deepEqual(result.sourceDrives, { any: genericDrive, desktop: desktopDrive, mobile: mobileDrive })
  }
  for (const [name, files] of [
    ['source-metadata', [source(desktopDrive)]],
    ['desktop-source-metadata', [source(desktopDrive), pkg(mobileDrive)]],
    ['desktop-source-metadata', [source(desktopDrive), pkg(desktopDrive, '1.0.1')]],
    ['mobile-source-metadata', [source({ dev: mobileDrive }), pkg({ dev: mobileDrive })]],
    ['another-source-metadata', [source(desktopDrive), pkg(desktopDrive)]],
    ['sample-linux-x64-appimage', [source(desktopDrive), pkg(desktopDrive)]]
  ]) {
    const result = await check({ channel: [] }, [[name, files]])
    assert.equal(result.workflowChannel, null)
    assert.deepEqual(result.sourceDrives, {})
  }
  const differingVersions = await check({}, [...verified, ['build-metadata', [source(genericDrive, '2.0.0')]]])
  assert.equal(differingVersions.version, null)
  assert.deepEqual(differingVersions.sourceDrives, {})
  const duplicate = await check({}, [...verified, ['desktop-source-metadata', [source(mobileDrive), pkg(mobileDrive)]]])
  assert.equal(duplicate.sourceDrives.desktop, undefined)
})
