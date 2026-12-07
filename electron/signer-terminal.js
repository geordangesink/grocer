'use strict'

const { execFile } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { promisify } = require('node:util')

const open = promisify(execFile)
let terminalDirectory

function signerSetup(pearPath, keys, platform = process.platform) {
  const windows = platform === 'win32'
  const paths = windows ? path.win32 : path.posix
  if (typeof pearPath !== 'string' || !paths.isAbsolute(pearPath)) throw new Error('Connect the Pear CLI first.')

  const names = new Set(keys.map(key => key.name))
  let name = 'default'
  if (names.has(name) && !keys.some(key => key.name === name && key.owned)) {
    name = 'grocer'
    for (let suffix = 2; names.has(name); suffix++) name = 'grocer-' + suffix
  }
  const binary = windows
    ? "& '" + pearPath.replace(/['\u2018-\u201b]/g, '$&$&') + "'"
    : "'" + pearPath.replaceAll("'", "'\\''") + "'"
  const command = binary + ' multisig keys get' + (name === 'default' ? '' : ' ' + name)
  return { command, canOpen: platform === 'darwin' && !keys.some(key => key.owned) }
}

async function openSignerSetup(pearPath, keys, launch = open) {
  if (keys.some(key => key.owned)) throw new Error('A signing key is already available. Reload the keys and select it.')
  const { command, canOpen } = signerSetup(pearPath, keys)
  if (!canOpen) throw new Error('Copy the key setup command and run it in your terminal.')
  if (!terminalDirectory || !fs.existsSync(terminalDirectory)) {
    terminalDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'grocer-key-'))
  }
  const dir = terminalDirectory
  const script = path.join(dir, 'Set up Pear signing key.command')
  if (fs.existsSync(script + '.running')) throw new Error('Finish or close the Pear key setup in Terminal first.')
  try {
    const contents = [
      '#!/bin/sh',
      '/bin/mkdir "$0.running" 2>/dev/null || exit 1',
      'trap \'/bin/rm -f "$0"; /bin/rmdir "$0.running" "${0%/*}"\' EXIT',
      "trap 'exit 1' HUP INT TERM",
      command,
      ''
    ].join('\n')
    fs.writeFileSync(script + '.tmp', contents, { mode: 0o700 })
    fs.renameSync(script + '.tmp', script)
    await launch('/usr/bin/open', ['-b', 'com.apple.Terminal', script])
  } catch (err) {
    if (!fs.existsSync(script + '.running')) fs.rmSync(dir, { recursive: true, force: true })
    throw err
  }
}

module.exports = { signerSetup, openSignerSetup }
