'use strict'

const fs = process.versions.electron ? require('original-fs') : require('node:fs')
const path = require('node:path')
const { jsonFile } = require('./build-evidence')

const disk = fs.promises
const png = Buffer.from('89504e470d0a1a0a', 'hex')

async function projectIcon(project, candidate) {
  if (typeof candidate !== 'string' || path.isAbsolute(candidate) || !/\.png$/i.test(candidate)) return null
  const file = await disk.realpath(path.resolve(project, candidate)).catch(() => null)
  if (!file) return null
  const relative = path.relative(project, file)
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return null
  const handle = await disk.open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size < 33 || info.size > 512 * 1024) return null
    const image = Buffer.alloc(info.size)
    if ((await handle.read(image, 0, image.length, 0)).bytesRead !== image.length ||
        !image.subarray(0, 8).equals(png) || image.readUInt32BE(8) !== 13 || image.toString('ascii', 12, 16) !== 'IHDR') return null
    const width = image.readUInt32BE(16), height = image.readUInt32BE(20)
    return width > 0 && height > 0 && width <= 2048 && height <= 2048 ? image : null
  } finally { await handle.close() }
}

async function projectDisplay(project) {
  const root = await disk.realpath(project).catch(() => null)
  if (!root) return { names: {}, icon: null }
  const pkg = (await jsonFile(root, 'package.json', true).catch(() => null))?.data
  const names = {}
  for (const field of ['name', 'productName']) {
    const value = pkg?.[field]
    if (typeof value === 'string' && value.trim() && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value)) names[field] = value.trim()
  }
  const app = (await jsonFile(root, 'app.json', true).catch(() => null))?.data
  for (const candidate of new Set([pkg?.icon, pkg?.pear?.gui?.icon, pkg?.expo?.icon, app?.expo?.icon, 'assets/icon.png', 'icon.png'])) {
    const icon = await projectIcon(root, candidate)
    if (icon) return { names, icon }
  }
  return { names, icon: null }
}

async function saveDisplay(buildDir, version, getDisplay) {
  const folder = path.join(buildDir, 'display')
  if ((await disk.stat(folder).catch(error => { if (error.code !== 'ENOENT') throw error }))?.isDirectory()) return folder
  const { names, icon } = await getDisplay()
  const temp = await disk.mkdtemp(path.join(buildDir, '.display-'))
  try {
    await disk.writeFile(path.join(temp, 'package.json'), JSON.stringify({ ...names, version, ...(icon ? { icon: '/icon.png' } : {}) }) + '\n')
    if (icon) await disk.writeFile(path.join(temp, 'icon.png'), icon)
    await disk.rename(temp, folder)
    return folder
  } finally { await disk.rm(temp, { recursive: true, force: true }) }
}

module.exports = { projectDisplay, saveDisplay }
