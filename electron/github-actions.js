'use strict'

const { execFile } = require('node:child_process')
const { createHash, randomUUID } = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { Readable } = require('node:stream')
const { promisify } = require('node:util')
const yauzl = require('yauzl')
const { downloadArchive } = require('./github-download')
const { planBuild } = require('./ci-build')
const { updateLink } = require('./build-evidence')
const { channelName } = require('./build-channel')

const disk = fs.promises
const exec = promisify(execFile)
const apiOrigin = 'https://api.github.com'
const runPageSize = 15
const previewBudget = 2 * 1024 * 1024
const sourceArchive = /^(?:(desktop|mobile)-)?source-metadata$/i
const versionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

function parseWorkflow(value) {
  let url, parts
  try {
    url = new URL(value)
    parts = url.pathname.replace(/\/$/, '').split('/').slice(1).map(decodeURIComponent)
  } catch {}
  if (!parts || url.origin !== 'https://github.com' || url.username || url.password || parts.length !== 5 ||
      !/^[a-z0-9][a-z0-9-]*$/i.test(parts[0]) || !/^[\w.-]+$/.test(parts[1]) || /^\.+$/.test(parts[1]) ||
      parts[2] !== 'actions' || parts[3] !== 'workflows' || !/^.+\.ya?ml$/i.test(parts[4]) ||
      /[\/\\\x00-\x1f\x7f]/.test(parts[4]) || Buffer.byteLength(parts[4]) > 255) {
    throw new Error('Enter a GitHub workflow URL ending in /actions/workflows/<file>.yml or .yaml.')
  }
  const [owner, repo, , , file] = parts
  return { owner, repo, file, url: 'https://github.com/' + parts.map(encodeURIComponent).join('/') }
}

function checkedId(id) {
  if (!Number.isSafeInteger(id) || id < 1) throw new Error('Invalid GitHub ID.')
  return id
}

async function githubToken() {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN
  if (token) return token
  const candidates = process.platform === 'win32'
    ? ['gh.exe', path.join(process.env.ProgramFiles || 'C:\\Program Files', 'GitHub CLI', 'gh.exe')]
    : ['gh', '/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh', path.join(os.homedir(), '.local/bin/gh')]
  for (const binary of candidates) {
    try {
      const { stdout } = await exec(binary, ['auth', 'token', '--hostname', 'github.com'], { windowsHide: true, timeout: 5000 })
      return stdout.trim() || null
    } catch (error) {
      if (error.code !== 'ENOENT') return null
    }
  }
  return null
}

async function limitedBuffer(response, limit) {
  if (!response.body) throw new Error('GitHub returned an empty response.')
  const chunks = []
  let length = 0
  for await (const chunk of response.body) {
    length += chunk.length
    if (length > limit) throw new Error('GitHub returned more data than expected.')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, length)
}

function semver(value) {
  if (typeof value !== 'string' || value.length > 128) return null
  const version = value.replace(/^v/, '')
  return versionPattern.test(version) ? version : null
}

function runSummary(workflow, raw) {
  const id = checkedId(raw.id)
  const ref = raw.head_branch || ''
  const title = raw.display_title || raw.name || 'Workflow run'
  const input = semver(raw.inputs?.version) || semver(raw.inputs?.ref)
  const refVersion = semver(ref.replace(/^refs\/tags\//, ''))
  const titleVersion = semver(title) || semver(title.match(/^(?:build|release)\s+(v?\d+\.\S+)$/i)?.[1]) ||
    semver(title.match(/ \/ (v?\d+\.\S+)$/)?.[1])
  return {
    id, number: raw.run_number, attempt: raw.run_attempt || 1, title, version: input || refVersion || titleVersion,
    versionSource: input ? 'Workflow input' : refVersion ? 'Git ref' : titleVersion ? 'Run title' : null,
    workflowChannel: channelName(raw.inputs?.channel), sourceDrives: {},
    status: raw.status, conclusion: raw.conclusion || null, ref, sha: raw.head_sha, createdAt: raw.created_at,
    url: 'https://github.com/' + workflow.owner + '/' + workflow.repo + '/actions/runs/' + id
  }
}

function artifactSummary(run, raw) {
  const id = checkedId(raw.id)
  if (typeof raw.name !== 'string' || !Number.isSafeInteger(raw.size_in_bytes) || raw.size_in_bytes < 0) {
    throw new Error('GitHub returned invalid artifact metadata.')
  }
  return {
    id, name: raw.name, size: raw.size_in_bytes, expired: raw.expired === true, digest: raw.digest || null,
    createdAt: raw.created_at, expiresAt: raw.expires_at, url: run.url + '/artifacts/' + id
  }
}

class ArchiveReader extends yauzl.RandomAccessReader {
  constructor(size, readRange) {
    super()
    this.size = size
    this.readRange = readRange
    this.start = 0
    this.buffer = Buffer.alloc(0)
  }

  _readStreamForRange(start, end) {
    return Readable.from(this.blocks(start, end))
  }

  async * blocks(start, end) {
    if (start < this.start || end > this.start + this.buffer.length) {
      const length = Math.min(this.size, Math.max(end - start, 96 * 1024))
      this.start = Math.min(start, this.size - length)
      this.buffer = await this.readRange(this.start, this.start + length - 1)
    }
    yield this.buffer.subarray(start - this.start, end - this.start)
  }
}

async function archiveMetadata(size, readRange, runId, signed = false) {
  const zip = await promisify(yauzl.fromRandomAccessReader)(new ArchiveReader(size, readRange), size, { lazyEntries: true })
  try {
    if (zip.entryCount > 300) return { versions: [], drive: null }
    return await new Promise((resolve, reject) => {
      const versions = new Set()
      const sourceFiles = new Map()
      zip.on('error', reject)
      zip.once('end', () => {
        const source = sourceFiles.get('source.json'), pkg = sourceFiles.get('source-package.json')
        const drive = source?.version && source.version === pkg?.version && source.drive === pkg.drive ? source.drive : null
        resolve({ versions: [...versions], drive })
      })
      zip.on('entry', async entry => {
        try {
          if (/^(?:source|source-package|artifact-metadata|build-metadata)\.json$/.test(entry.fileName) || (signed && entry.fileName === 'release.json')) {
            if (entry.uncompressedSize > 96 * 1024 || entry.compressedSize > 96 * 1024) throw new Error('Build metadata is too large.')
            const stream = await promisify(zip.openReadStream.bind(zip))(entry)
            const json = JSON.parse((await limitedBuffer({ body: stream }, 96 * 1024)).toString('utf8'))
            if (json.runId != null && String(json.runId) !== String(runId)) throw new Error('Build metadata belongs to another run.')
            const version = semver(json.version)
            if (version) versions.add(version)
            if (entry.fileName === 'source.json' || entry.fileName === 'source-package.json') {
              if (sourceFiles.has(entry.fileName)) throw new Error('Duplicate source file in build metadata.')
              sourceFiles.set(entry.fileName, { version, drive: updateLink(json.upgrade) })
            }
          }
          zip.readEntry()
        } catch (error) { reject(error) }
      })
      zip.readEntry()
    })
  } finally { zip.close() }
}

class GitHubActions {
  constructor({ fetch = globalThis.fetch, token = githubToken } = {}) {
    this.fetch = fetch
    this.token = token
    this.previews = new Map()
  }

  async session(workflow) {
    const source = parseWorkflow(typeof workflow === 'string' ? workflow : workflow?.url)
    return { source, token: await this.token(), root: '/repos/' + source.owner + '/' + source.repo + '/actions' }
  }

  async response(session, endpoint, expected = 200) {
    const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'Grocer', 'X-GitHub-Api-Version': '2022-11-28' }
    if (session.token) headers.Authorization = 'Bearer ' + session.token
    const response = await this.fetch(apiOrigin + session.root + endpoint, { headers, redirect: 'manual', signal: AbortSignal.timeout(30000) })
    if (response.status === expected) return response
    await response.body?.cancel()
    if ([401, 403, 404].includes(response.status)) {
      throw new Error('GitHub could not access this workflow or artifact (HTTP ' + response.status +
        '). Check the workflow URL and sign in with gh auth login for repository and Actions read access.')
    }
    throw new Error('GitHub returned HTTP ' + response.status + (response.status === 410 ? '. This artifact has expired.' : '.'))
  }

  async json(session, endpoint) {
    const response = await this.response(session, endpoint)
    return { data: JSON.parse(await limitedBuffer(response, 16 * 1024 * 1024)), next: /;\s*rel="next"/.test(response.headers.get('link') || '') }
  }

  async checkedRun(session, runId, expectedAttempt) {
    const { data } = await this.json(session, '/runs/' + checkedId(runId))
    const workflowPath = data.path?.replace(/@(?:refs\/.*|[0-9a-f]{40})$/i, '')
    if (data.id !== runId || workflowPath !== '.github/workflows/' + session.source.file) {
      throw new Error('This run belongs to a different workflow.')
    }
    const run = runSummary(session.source, data)
    if (expectedAttempt !== undefined && run.attempt !== checkedId(expectedAttempt)) {
      throw new Error('The workflow was run again. Refresh its builds and select the new attempt.')
    }
    return run
  }

  async allArtifacts(session, run) {
    const artifacts = new Map()
    for (let page = 1; ; page++) {
      const { data, next } = await this.json(session, '/runs/' + run.id + '/artifacts?per_page=100&page=' + page)
      if (!Array.isArray(data.artifacts)) throw new Error('GitHub returned an invalid artifact list.')
      for (const item of data.artifacts) {
        if (item.workflow_run && item.workflow_run.id !== run.id) throw new Error('Artifact belongs to a different run.')
        artifacts.set(item.id, artifactSummary(run, item))
      }
      if (!next) return [...artifacts.values()]
    }
  }

  async archiveUrl(session, artifact) {
    const redirect = await this.response(session, '/artifacts/' + artifact.id + '/zip', 302)
    await redirect.body?.cancel()
    const value = redirect.headers.get('location')
    if (!value) throw new Error('GitHub did not return an artifact download.')
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('GitHub returned an invalid artifact download URL.')
    return url
  }

  async withVersion(session, run) {
    const artifacts = (await this.allArtifacts(session, run)).filter(item => !item.expired && item.size > 0)
    const source = artifacts.filter(item => /(?:^|[-_])metadata(?:\.zip)?$/i.test(item.name))
      .sort((a, b) => Number(sourceArchive.test(b.name)) - Number(sourceArchive.test(a.name)))
    const native = /(?:^|[-_])(?:ios|android)(?:[-_](?:arm64|x64)(?:[-_]simulator)?)?(?:[._-](?:ipa|apk|aab|xcarchive))?$/i
    const candidates = source.length ? source : artifacts.filter(item =>
      native.test(item.name) || planBuild([item], 'desktop').length || planBuild([item], 'mobile').length)
    const versions = new Set()
    const drives = new Map()
    let remaining = previewBudget
    for (const item of candidates.slice(0, 8)) {
      const cacheKey = [session.source.owner, session.source.repo, item.id, item.digest].join('/')
      let found = this.previews.get(cacheKey)
      if (!found && remaining > 0) {
        try {
          const url = await this.archiveUrl(session, item)
          found = await archiveMetadata(item.size, async (start, end) => {
            const length = end - start + 1
            if (length > remaining) throw new Error('Build metadata exceeds the preview limit.')
            remaining -= length
            const response = await this.fetch(url, { headers: { Range: 'bytes=' + start + '-' + end }, signal: AbortSignal.timeout(12000) })
            const full = start === 0 && end === item.size - 1 && response.status === 200
            if (!full && (response.status !== 206 || response.headers.get('content-range') !== 'bytes ' + start + '-' + end + '/' + item.size)) {
              await response.body?.cancel()
              throw new Error('GitHub artifact storage did not support a metadata preview.')
            }
            const bytes = await limitedBuffer(response, length)
            if (start === 0 && length === item.size && item.digest && 'sha256:' + createHash('sha256').update(bytes).digest('hex') !== item.digest) {
              throw new Error('Build metadata does not match GitHub’s digest.')
            }
            return bytes
          }, run.id, /^grocer-(ios|android)$/.test(item.name))
        } catch { continue }
        if (this.previews.size >= 1000) this.previews.delete(this.previews.keys().next().value)
        this.previews.set(cacheKey, found)
      }
      for (const version of found?.versions || []) versions.add(version)
      const scope = sourceArchive.exec(item.name)
      if (scope && found?.drive) {
        const platform = scope[1]?.toLowerCase() || 'any'
        if (!drives.has(platform)) drives.set(platform, new Set())
        drives.get(platform).add(found.drive)
      }
    }
    if (versions.size > 1) return { ...run, version: null, versionSource: null }
    if (!versions.size) return run
    const sourceDrives = {}
    for (const [platform, links] of drives) {
      if (links.size === 1) sourceDrives[platform] = [...links][0]
    }
    return { ...run, version: [...versions][0], versionSource: 'Build metadata', sourceDrives }
  }

  async runs(workflow, page = 1) {
    const session = await this.session(workflow)
    const { data, next } = await this.json(session, '/workflows/' + encodeURIComponent(session.source.file) +
      '/runs?per_page=' + runPageSize + '&page=' + checkedId(page))
    if (!Array.isArray(data.workflow_runs)) throw new Error('GitHub returned an invalid run list.')
    const runs = []
    for (let i = 0; i < data.workflow_runs.length; i += 4) {
      const batch = data.workflow_runs.slice(i, i + 4)
      runs.push(...await Promise.all(batch.map(raw => {
        const summary = runSummary(session.source, raw)
        return this.withVersion(session, summary).catch(() => summary)
      })))
    }
    return { runs, nextPage: next ? page + 1 : null }
  }

  async run(workflow, runId) {
    const session = await this.session(workflow)
    return this.withVersion(session, await this.checkedRun(session, runId))
  }

  async artifacts(workflow, runId) {
    const session = await this.session(workflow)
    return this.allArtifacts(session, await this.checkedRun(session, runId))
  }

  async download(workflow, runId, artifact, dir, onProgress, expectedAttempt, signal) {
    signal?.throwIfAborted()
    const session = await this.session(workflow)
    const run = await this.checkedRun(session, runId, expectedAttempt)
    const id = checkedId(artifact?.id)
    const { data } = await this.json(session, '/artifacts/' + id)
    const belongsToRun = data.workflow_run ? data.workflow_run.id === run.id : (await this.allArtifacts(session, run)).some(item => item.id === id)
    if (data.id !== id || !belongsToRun) throw new Error('This artifact does not belong to the selected run.')
    const item = artifactSummary(run, data)
    if (item.expired) throw new Error('This artifact has expired on GitHub.')
    onProgress?.(0, item.size)
    let url = await this.archiveUrl(session, item), renewal
    const request = async (start, end, transferSignal) => {
      const current = url
      const options = { signal: AbortSignal.any([transferSignal, AbortSignal.timeout(start === undefined ? 4 * 60 * 60 * 1000 : 5 * 60 * 1000)]) }
      if (start !== undefined) options.headers = { Range: 'bytes=' + start + '-' + end }
      let response = await this.fetch(current, options)
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel()
        if (url === current) {
          renewal ||= this.archiveUrl(session, item).then(next => { url = next }).finally(() => { renewal = null })
          await renewal
        }
        response = await this.fetch(url, options)
      }
      return response
    }
    const dest = path.join(dir, id + '.zip')
    const temp = path.join(dir, randomUUID() + '.partial')
    try {
      await downloadArchive(temp, item, request, onProgress, signal)
      if (expectedAttempt !== undefined) await this.checkedRun(session, runId, expectedAttempt)
      signal?.throwIfAborted()
      await disk.rename(temp, dest)
      return dest
    } finally { await disk.rm(temp, { force: true }) }
  }
}

module.exports = { GitHubActions, parseWorkflow }
