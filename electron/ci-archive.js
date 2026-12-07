'use strict'

const fs = process.versions.electron ? require('original-fs') : require('node:fs')
const path = require('node:path')
const { createGunzip } = require('node:zlib')
const { pipeline } = require('node:stream/promises')
const yauzl = require('yauzl')
const tar = require('tar-stream')

const disk = fs.promises
const maxSize = 12 * 1024 ** 3
const windowsDevice = /^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i

function safeParts(name) {
  if (!name || name.startsWith('/') || /[\\:\x00-\x1f]/.test(name)) throw new Error('Invalid path in build archive.')
  const parts = name.split('/')
  if (process.platform === 'win32' && parts.some(part => part && part !== '.' && part !== '..' &&
    (windowsDevice.test(part) || /[<>"|?*]|[. ]$/.test(part)))) throw new Error('Invalid Windows archive path.')
  return parts
}

function within(root, file) {
  const relative = path.relative(root, file)
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}

async function* zipEntries(file) {
  const zip = await yauzl.openPromise(file, { strictFileNames: true })
  try {
    for await (const entry of zip.eachEntry()) {
      const mode = entry.externalFileAttributes >>> 16
      const type = mode & 0o170000
      const dir = entry.fileName.endsWith('/')
      let kind
      if (dir && (!type || type === 0o040000)) kind = 'directory'
      else if (!dir && (!type || type === 0o100000)) kind = 'file'
      else if (!dir && type === 0o120000) kind = 'symlink'
      else throw new Error('Unsupported ZIP entry type.')
      const stream = await zip.openReadStreamPromise(entry)
      try {
        yield { name: entry.fileName, kind, mode, size: entry.uncompressedSize, stream }
      } finally { stream.destroy() }
    }
  } finally { zip.close() }
}

async function* tarEntries(file) {
  const parser = tar.extract()
  const reading = pipeline(fs.createReadStream(file), createGunzip(), parser).catch(err => err)
  try {
    for await (const stream of parser) {
      const { name, type: kind, size, mode, linkname } = stream.header
      yield { name, kind, size, mode, linkname, stream }
    }
    const err = await reading
    if (err) throw err
  } finally { parser.destroy() }
}

async function extract(file, root, allowedFiles) {
  await disk.mkdir(root)
  const entries = /\.zip$/i.test(file) ? zipEntries(file) : tarEntries(file)
  const names = new Set(), links = []
  let bytes = 0, count = 0
  for await (const { name, kind, size, mode, stream, linkname } of entries) {
    if (allowedFiles && (kind !== 'file' || !Object.hasOwn(allowedFiles, name) || size > allowedFiles[name])) {
      throw new Error('Unexpected file or size in signed build archive.')
    }
    bytes += size
    if (!Number.isSafeInteger(size) || size < 0 || bytes > maxSize || ++count > 150000) throw new Error('Build archive exceeds extraction limits.')
    const parts = safeParts(name)
    if (parts.includes('..')) throw new Error('Invalid path in build archive.')
    const dest = path.resolve(root, ...parts)
    if (!within(root, dest)) throw new Error('Invalid path in build archive.')
    if (parts.includes('__MACOSX') || (dest === root && kind === 'directory')) {
      for await (const _ of stream) {}
      continue
    }
    const canonical = dest.normalize('NFD').toLowerCase()
    if (names.has(canonical) || dest === root) throw new Error('Duplicate path in build archive.')
    names.add(canonical)
    await disk.mkdir(path.dirname(dest), { recursive: true })
    if (kind === 'file') {
      await pipeline(stream, fs.createWriteStream(dest, { flags: 'wx', mode: 0o600 }))
      await disk.chmod(dest, (mode & 0o777) || 0o644)
    } else if (kind === 'directory' && size === 0) {
      await disk.mkdir(dest, { recursive: true })
      for await (const _ of stream) {}
    } else if (kind === 'symlink' && size <= 4096) {
      const chunks = []
      for await (const chunk of stream) chunks.push(chunk)
      const target = linkname || Buffer.concat(chunks).toString('utf8')
      safeParts(target)
      if (!within(root, path.resolve(path.dirname(dest), target))) throw new Error('External symlink in build archive.')
      links.push({ dest, target })
    } else throw new Error('Unsupported entry in build archive.')
  }
  for (const { dest, target } of links) await disk.symlink(target, dest)
  const realRoot = await disk.realpath(root)
  for (const { dest } of links) {
    if (!within(realRoot, await disk.realpath(dest))) throw new Error('External symlink in build archive.')
  }
}

module.exports = { extract }
