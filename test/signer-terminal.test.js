const { test } = require('node:test')
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { signerSetup, openSignerSetup } = require('../electron/signer-terminal')

test('first-key setup uses default unless contacts occupy the name', () => {
  const binary = '/some path/pear'
  assert.deepEqual(signerSetup(binary, [], 'darwin'), { command: "'/some path/pear' multisig keys get", canOpen: true })
  const contacts = [{ name: 'default', owned: false }, { name: 'grocer', owned: false }]
  assert.deepEqual(signerSetup(binary, contacts, 'linux'), { command: "'/some path/pear' multisig keys get grocer-2", canOpen: false })
  assert.deepEqual(signerSetup("C:\\O'Brien\\pear.exe", [], 'win32'),
    { command: "& 'C:\\O''Brien\\pear.exe' multisig keys get", canOpen: false })
})

test('Terminal runs only the chosen executable and removes the launcher after exit', { skip: process.platform !== 'darwin' }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grocer-test-key-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const binary = path.join(dir, "binary's $name")
  fs.writeFileSync(binary, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 })
  let file
  await openSignerSetup(binary, [], async (app, args) => {
    assert.equal(app, '/usr/bin/open')
    assert.deepEqual(args.slice(0, 2), ['-b', 'com.apple.Terminal'])
    file = args[2]
    assert.equal(fs.statSync(file).mode & 0o077, 0)
    assert.equal(execFileSync(file, [], { encoding: 'utf8' }), 'multisig\nkeys\nget\n')
  })
  assert.equal(fs.existsSync(path.dirname(file)), false)
  await assert.rejects(openSignerSetup(binary, [{ name: 'default', owned: true }], assert.fail), /already available/)
})
