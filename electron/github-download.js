const fs = require('node:fs')
const { createHash } = require('node:crypto')

const partSize = 4 * 1024 * 1024
const parallelThreshold = 4 * partSize
const concurrency = 12

async function writeBody(file, response, start, end, onBytes) {
  if (!response.body) throw new Error('GitHub returned an empty artifact download.')
  let position = start
  for await (const chunk of response.body) {
    if (chunk.length > end + 1 - position) throw new Error('Artifact download exceeds its recorded size.')
    let offset = 0
    while (offset < chunk.length) {
      const { bytesWritten } = await file.write(chunk, offset, chunk.length - offset, position)
      if (!bytesWritten) throw new Error('Could not write the downloaded artifact.')
      position += bytesWritten
      offset += bytesWritten
    }
    onBytes(chunk.length)
  }
  if (position !== end + 1) throw new Error('Downloaded artifact does not match GitHub’s size or digest.')
}

async function downloadArchive(destination, { size, digest }, request, onProgress, signal) {
  const file = await fs.promises.open(destination, 'wx', 0o600)
  const controller = new AbortController()
  const transferSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal
  let received = 0
  const onBytes = length => { received += length; onProgress?.(received, size) }
  const lastByte = start => Math.min(size, start + partSize) - 1
  try {
    let first
    if (size >= parallelThreshold) first = await request(0, lastByte(0), transferSignal)
    if (first?.status === 206) {
      let next = 0, failure
      async function worker() {
        try {
          while (next < size && !transferSignal.aborted) {
            const start = next
            next += partSize
            const end = lastByte(start)
            const response = start === 0 ? first : await request(start, end, transferSignal)
            if (response.status !== 206 || response.headers.get('content-range') !== 'bytes ' + start + '-' + end + '/' + size) {
              await response.body?.cancel()
              throw new Error('GitHub artifact storage returned an incorrect byte range.')
            }
            await writeBody(file, response, start, end, onBytes)
          }
        } catch (error) {
          if (!failure) { failure = error; controller.abort() }
        }
      }
      await Promise.all(Array.from({ length: Math.min(concurrency, Math.ceil(size / partSize)) }, worker))
      if (failure) throw failure
      signal?.throwIfAborted()
    } else {
      await first?.body?.cancel()
      const response = await request(undefined, undefined, transferSignal)
      if (response.status !== 200) {
        await response.body?.cancel()
        throw new Error('GitHub artifact storage could not deliver this download (HTTP ' + response.status + ').')
      }
      await writeBody(file, response, 0, size - 1, onBytes)
    }
  } finally { controller.abort(); await file.close() }

  if (received !== size || (await fs.promises.stat(destination)).size !== size) throw new Error('Downloaded artifact does not match GitHub’s size or digest.')
  if (digest) {
    const hash = createHash('sha256')
    for await (const chunk of fs.createReadStream(destination, { signal })) hash.update(chunk)
    if (digest !== 'sha256:' + hash.digest('hex')) throw new Error('Downloaded artifact does not match GitHub’s size or digest.')
  }
}

module.exports = { downloadArchive }
