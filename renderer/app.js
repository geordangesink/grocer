'use strict'

const api = window.grocer
const main = document.querySelector('main')
const dialog = document.querySelector('#dialog')
const message = document.querySelector('#message')
const artifacts = new Map()
const platformName = { desktop: 'Desktop', mobile: 'Mobile' }
const channelNames = { production: 'Production', dev: 'Development', provision: 'Provision' }
const driveLink = /^pear:\/\/[ybndrfg8ejkmcpqxot1uwisza345h769]{51}[yo]$/
const channelValue = value => typeof value === 'string' && !/^(?:pear:\/\/)?(?:<[^<>]+>|\.{3})?$/.test(value.trim()) ? value.trim() : ''
const symbols = {
  apps: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  distribution: '<circle cx="12" cy="6" r="3"/><circle cx="5" cy="18" r="3"/><circle cx="19" cy="18" r="3"/><path d="m10.5 8.6-4 6.8m7-6.8 4 6.8"/>',
  terminal: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="m7 9 3 3-3 3m6 0h3"/>',
  desktop: '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8m-4-4v4"/>',
  mobile: '<rect x="7" y="2" width="10" height="20" rx="2.5"/><path d="M11 18.5h2"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  download: '<path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/>',
  right: '<path d="m9 5 7 7-7 7"/>',
  arrow: '<path d="M5 12h14m-6-6 6 6-6 6"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  folder: '<path d="M3 7V5a2 2 0 0 1 2-2h4l3 3h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/>',
  copy: '<rect x="8" y="8" width="12" height="13" rx="2"/><path d="M15 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h3"/>',
  refresh: '<path d="M19 7a8 8 0 0 0-14 2m0 8a8 8 0 0 0 14-2M19 3v5h-5M5 21v-5h5"/>',
  branch: '<circle cx="7" cy="5" r="2"/><circle cx="7" cy="19" r="2"/><circle cx="17" cy="6" r="2"/><path d="M7 7v10m10-9a8 8 0 0 1-8 8H7"/>',
  radio: '<circle cx="12" cy="12" r="2"/><path d="M7.8 7.8a6 6 0 0 0 0 8.4m8.4-8.4a6 6 0 0 1 0 8.4M5 5a10 10 0 0 0 0 14M19 5a10 10 0 0 1 0 14"/>',
  box: '<path d="m12 2 9 5v10l-9 5-9-5V7l9-5Zm0 10 9-5M3 7l9 5v10M7.5 4.5l9 5"/>',
  play: '<path d="m8 5 11 7-11 7z"/>',
  stop: '<rect x="5" y="5" width="14" height="14" rx="2"/>'
}

let state = null
let screen = 'apps'
let selectedApp = ''
let selectedTarget = ''
let modal = null
let busy = ''
let pageError = ''
let toastTimer

const escape = (value) => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[char])

function icon(name, spinning = false) {
  return '<svg aria-hidden="true" viewBox="0 0 24 24" class="icon' + (spinning ? ' spinning' : '') + '">' + symbols[name] + '</svg>'
}

function button(action, label, { primary = false, glyph, disabled = false, value = '', targetId } = {}) {
  const loading = busy === action
  return '<button type="button" class="button' + (primary ? ' primary' : '') + '" data-do="' + action + '" data-value="' + escape(value) + '"' +
    (targetId ? ' data-target="' + escape(targetId) + '"' : '') +
    (disabled || busy ? ' disabled' : '') + '>' + (loading ? icon('refresh', true) : glyph ? icon(glyph) : '') + escape(label) + '</button>'
}

function setHTML(element, html) {
  if (element.lastHTML !== html) {
    element.lastHTML = html
    element.innerHTML = html
  }
}

function monogram(name, small = false) {
  const chars = Array.from(name.trim())
  const tone = chars.reduce((sum, char) => sum + char.codePointAt(0), 0) % 4
  return '<span aria-hidden="true" class="monogram' + (small ? ' small' : '') + '" data-tone="' + tone + '">' + escape(chars[0]?.toUpperCase() || '·') + '</span>'
}

function showMessage(text) {
  clearTimeout(toastTimer)
  message.textContent = text
  toastTimer = setTimeout(() => { message.textContent = '' }, 4500)
}

function keyRow(value, label = 'link') {
  if (!value) return '<span class="muted">Unconfigured</span>'
  return '<div class="key-row"><code>' + escape(value) + '</code><button type="button" class="icon-button" data-do="copy" data-value="' + escape(value) +
    '" title="Copy ' + escape(label) + '" aria-label="Copy ' + escape(label) + '">' + icon('copy') + '</button></div>'
}

function infoRow(label, html) {
  return '<div><dt>' + escape(label) + '</dt><dd>' + html + '</dd></div>'
}

function alertBox(text, extraClass = '') {
  return text ? '<div role="alert" class="feedback ' + extraClass + '">' + escape(text) + '</div>' : ''
}

function navItem(action, label, mark, { active = false, value = '' } = {}) {
  return '<button type="button" class="nav-item" data-do="' + action + '" data-value="' + escape(value) + '"' + (active ? ' aria-current="page"' : '') + '>' +
    mark + '<span class="nav-name">' + escape(label) + '</span></button>'
}

function renderChrome(app) {
  const apps = state?.apps || []
  const pear = state?.pear
  const workspace = navItem('apps', 'Apps', icon('apps'), { active: screen === 'apps' }) +
    navItem('distribution', 'Distribution', icon('distribution'), { active: screen === 'distribution' })
  const shortcuts = apps.map(item => navItem('app', item.name, monogram(item.name, true), {
    active: ['app', 'signed', 'workflow', 'releases'].includes(screen) && item.id === app?.id, value: item.id
  })).join('')
  setHTML(document.querySelector('#navigation'), '<div class="nav-section"><div class="section-label">Workspace</div>' + workspace + '</div>' +
    (shortcuts ? '<div class="nav-section recent"><div class="section-label">Projects</div>' + shortcuts + '</div>' : ''))
  setHTML(document.querySelector('#connection'), '<button type="button" class="connection-button" data-do="connection" aria-label="Pear CLI settings"><span class="connection-icon">' +
    icon('terminal') + '</span><span class="connection-text">Pear CLI<small><i class="dot ' + (pear?.available ? 'on' : 'warn') + '"></i>' +
    escape(pear?.available ? pear.version : state ? 'Disconnected' : 'Connecting…') + '</small></span>' + icon('right') + '</button>')
  const projectScreen = screen === 'workflow' || screen === 'releases' || screen === 'signed'
  const title = screen === 'signed' ? 'Signed builds' : projectScreen ? workflowPageTitle() : screen === 'distribution' ? 'Distribution' : screen === 'app' ? app?.name || 'Apps' : 'Apps'
  let middle = screen === 'app' || projectScreen ? '<button type="button" class="breadcrumb-link" data-do="apps">Apps</button>' + icon('right') : ''
  if (projectScreen) middle += '<button type="button" class="breadcrumb-link" data-do="open-target" data-value="' + escape(selectedTarget) + '">' + escape(app.name) + '</button>' + icon('right')
  if (screen === 'workflow' && workflowView?.signed) middle += '<button type="button" class="breadcrumb-link" data-do="open-signed" data-value="' + escape(selectedTarget) + '">Signed builds</button>' + icon('right')
  if (screen === 'workflow' && workflowView?.detail) middle += '<button type="button" class="breadcrumb-link" data-do="workflow-runs">Workflow runs</button>' + icon('right')
  setHTML(document.querySelector('#breadcrumbs'), '<span>Workspace</span>' + icon('right') + middle + '<span>' + escape(title) + '</span>')
  const refresh = document.querySelector('#refresh')
  setHTML(refresh, icon('refresh', busy === 'refresh'))
  refresh.disabled = !!busy || !api
  document.title = title + ' · Grocer'
}

function library() {
  const apps = state.apps
  const head = '<div class="page-head"><h1>Apps</h1><div class="action-row">' +
    button('open-install', state.desktopInstall ? 'Installing…' : 'Install app', { glyph: 'download' }) +
    (apps.length ? button('add', 'Add app', { primary: true, glyph: 'plus' }) : '') + '</div></div>'
  if (!apps.length) return head + '<section class="empty-state"><img class="van" alt="" src="../assets/van.svg"><h2>Add your first app</h2>' +
    '<p>Connect a local desktop or mobile project to start a development release.</p>' + button('add', 'Add app', { primary: true, glyph: 'plus' }) + '</section>'
  return head + '<div class="app-grid">' + apps.map(app => {
    const targets = app.targets.map(target => '<span>' + icon(target.platform) + escape(platformName[target.platform]) + '</span>').join('')
    return '<button type="button" class="app-card" data-do="app" data-value="' + escape(app.id) + '"><span class="card-top">' + monogram(app.name) + icon('arrow') +
      '</span><span><strong>' + escape(app.name) + '</strong><span class="platforms">' + targets + '</span></span></button>'
  }).join('') + '</div>'
}

function status(label, tone = '') {
  return '<span class="status"><i class="dot ' + tone + '"></i>' + escape(label) + '</span>'
}

function seedControl(target, release) {
  const seed = release ? release.seed : target.seed
  const seeding = seed?.status === 'running' || seed?.status === 'starting'
  const action = release ? (seeding ? 'workflow-stop' : 'workflow-seed') : (seeding ? 'stop-seed' : 'start-seed')
  return button(action, seeding ? 'Stop seeding' : 'Start seeding', {
    value: release ? release.id : target.id, targetId: release ? target.id : undefined, glyph: seeding ? 'stop' : 'play',
    disabled: !seeding && (!state.pear.available || (release && (!release.verlink || !!target.busy)))
  })
}

function seedStatus(target) {
  if (target.seed.status === 'running') return status('Seeding · ' + target.seed.peers + (target.seed.peers === 1 ? ' peer' : ' peers'), 'on')
  if (target.seed.status === 'starting') return status('Starting seeder…', 'warn')
  if (target.seed.status === 'error') return status('Seeder error', 'warn')
  return status('Stopped')
}

function distribution() {
  const drives = new Map()
  function add(app, target, link, release) {
    if (!link) return
    const stagedAt = Date.parse((release || target.latest)?.stagedAt) || 0
    const previous = drives.get(link)
    if (!previous || stagedAt > previous.stagedAt || (stagedAt === previous.stagedAt && !release && target.latest)) {
      drives.set(link, { app, target, release, stagedAt })
    }
  }
  for (const app of state.apps) {
    for (const target of app.targets) {
      for (const release of target.ciReleases || []) add(app, target, release.link, release)
      if (target.signedCatalog?.verlink) add(app, target, target.signedCatalog.link, { ...target.signedCatalog, signed: true, seed: target.signedSeed })
      add(app, target, target.devLink, null)
    }
  }
  const rows = Array.from(drives.values(), ({ app, target, release }) => {
    const seed = release?.seed || target.seed
    const version = (release || target.latest)?.version
    const channel = release?.signed ? 'Signed builds' : release ? channelLabel(release.channel) : 'Development'
    const details = [platformName[target.platform], channel, version && 'Version ' + version].filter(Boolean).join(' · ')
    return '<article class="panel drive-row"><div><button type="button" class="nav-item" data-do="' + (release?.signed ? 'open-signed' : release ? 'open-releases' : 'open-target') + '" data-value="' + escape(target.id) + '">' +
      monogram(app.name, true) + escape(app.name) + '</button><div class="platform-label">' + escape(details) + '</div></div>' +
      seedStatus({ seed }) + '<div class="action-row">' + (release?.signed ? signedSeedControl(target) : release || target.latest ? seedControl(target, release) : button('open-target', 'Open release', { value: target.id })) + '</div>' +
      (seed.error ? '<div class="drive-error">' + alertBox(seed.error) + '</div>' : '') + '</article>'
  })
  return '<div class="page-head"><div><h1>Distribution</h1><p class="description">Manage drive seeders on this device.</p></div></div>' +
    (rows.length ? '<div class="distribution-list">' + rows.join('') + '</div>' :
      '<section class="empty-state compact">' + icon('radio') + '<h2>No drives yet</h2><p>Create a development drive or stage a workflow build in an app.</p>' + button('apps', 'View apps') + '</section>')
}

function projectPanel(target) {
  return '<section class="panel"><div class="card-head"><h2>Project details</h2></div><dl class="info-table">' +
    infoRow('Package', '<code>' + escape(target.packageName || 'Unavailable') + '</code>') +
    infoRow('Package version', escape(target.version || 'Unavailable')) +
    infoRow('Project folder', '<code>' + escape(target.path) + '</code>') +
    (target.minver ? infoRow('Minimum native version', escape(target.minver)) : '') +
    '</dl></section>'
}

function existingRole(target) {
  const { channels, policy } = target
  const drive = channels?.activeDrive
  if (!drive) return null
  if (drive === policy?.derivedLink) return 'production'
  return Object.keys(channelNames).find(name => channels[name] === drive) || (drive === target.devLink ? 'dev' : null)
}

function hasUpgradeChannels(channels) {
  const releaseLink = /^pear:\/\/(?:\d+\.\d+\.)?(?:[ybndrfg8ejkmcpqxot1uwisza345h769]{51}[yo]|[\da-f]{64})$/i
  return driveLink.test(channels.production) && releaseLink.test(channels.dev) && releaseLink.test(channels.provision)
}

function channelsPanel(target) {
  const channels = target.channels || {}
  const policy = target.policy
  const complete = hasUpgradeChannels(channels)
  const role = existingRole(target)
  const verified = !!policy?.derivedLink && policy.derivedLink === (channels.production || (role === 'production' && channels.activeDrive))
  const action = button('channels', complete ? 'Manage channels' : 'Set up channels', {
    primary: !complete, disabled: !state.pear.available || !!target.error || !!target.busy
  })
  const rows = Object.entries(channelNames).map(([name, label]) => {
    const link = channelValue(channels[name]) || (role === name ? channels.activeDrive : null)
    let detail = ''
    if (name === 'production') {
      if (verified) detail = status('Multisig verified', 'on')
      else if (link) detail = status('Multisig unverified', 'warn')
      else detail = '<span class="hint">Multisig</span>'
    }
    const install = target.platform === 'desktop' && driveLink.test(link) ?
      '<button type="button" class="icon-button" data-do="open-install" data-value="' + escape(link) + '" aria-label="Install from ' + label + '" title="Install from ' + label + '">' + icon('download') + '</button>' : ''
    return '<div><dt>' + label + detail + install + '</dt><dd>' + keyRow(link, label.toLowerCase() + ' link') + '</dd></div>'
  }).join('')
  const defaultLink = channelValue(channels.default)
  const savedLink = defaultLink || (!role || channels.active !== channels.activeDrive ? channelValue(channels.active) : '')
  const projectDefault = savedLink ? '<div><span class="field-title">' +
    (defaultLink ? 'Saved default link' : 'Existing upgrade link') + '</span>' +
    keyRow(savedLink, 'saved update link') + '</div>' : ''
  const inspect = !target.devLink && driveLink.test(target.upgrade) ?
    button('inspect', 'Inspect drive', { disabled: !state.pear.available }) : ''
  const signing = policy ? '<button type="button" class="text-button" data-do="policy">' +
    escape(policy.quorum) + ' of ' + escape(policy.publicKeys.length) + ' signers ' + icon('right') + '</button>' : ''
  return '<section class="panel"><div class="card-head"><h2>Upgrade channels</h2>' + action + '</div>' +
    '<dl class="channel-list">' + rows + '</dl>' + (projectDefault || signing || inspect ?
      '<div class="channel-footer">' + projectDefault + '<div class="action-row">' + signing + inspect + '</div></div>' : '') + '</section>'
}

function releasePanel(target) {
  const artifact = artifacts.get(target.id)
  const canReuse = target.channels?.activeDrive && !existingRole(target) && !target.channels.dev
  const disabled = !state.pear.available || !!target.error || !!target.busy
  const create = canReuse ? '<p class="card-description">This project already has an upgrade link in <code>package.json</code>.</p><div class="action-row">' +
    button('reuse-dev', 'Use existing link for development', { primary: true, disabled: !!target.error || !!target.busy || (!state.pear.available && !!target.policy) }) +
    button('create-drive', 'Create new drive', { glyph: 'plus', disabled }) + '</div>' :
    '<p class="card-description">Create a writable Pear drive on this device for development builds of this target.</p>' +
    button('create-drive', 'Create development drive', { primary: true, glyph: 'plus', disabled })
  const buildPicker = '<div class="info-block"><h3>Build folder</h3>' + (artifact ? '<div class="pick-row"><div><code>' + escape(artifact.path) + '</code><div class="hint">Version ' + escape(artifact.version || 'unknown') + '</div></div>' +
    button('artifact', 'Change') + '</div>' : '<p class="card-description">Choose the assembled deployment folder to preview its changes.</p>') + '<div class="action-row">' +
    (artifact ? button('preview', 'Preview stage', { primary: true, glyph: 'branch', disabled: !state.pear.available || !!target.error }) :
      button('artifact', 'Choose build folder', { primary: true, glyph: 'folder' })) + '</div></div>'
  return '<section class="panel"><div class="card-head"><div class="card-title">' + icon('branch') + '<h2>Development drive</h2></div>' +
    (target.devLink ? button('inspect', 'Inspect', { disabled: !state.pear.available }) : '') + '</div>' + (target.devLink ? keyRow(target.devLink, 'development link') + buildPicker : create) + '</section>'
}

function latestPanel(target) {
  const release = target.latest
  if (!release) return ''
  const date = new Date(release.stagedAt)
  const when = Number.isNaN(date.getTime()) ? '' : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
  return '<section class="panel"><div class="card-head"><div class="card-title">' + icon('box') + '<h2>Latest staged release</h2></div></div>' +
    alertBox(release.conflict ? 'Another writer updated this drive during staging. Inspect the drive to check its current head before the next release.' : '', 'page-feedback') +
    '<div class="title-row"><h3>' + escape(release.version || 'Development revision') + '</h3><time datetime="' + escape(release.stagedAt) + '">' + escape(when) + '</time></div>' +
    (release.recovered ? '<p class="hint">Revision recovered from the development drive.</p>' : '') +
    '<div class="info-block"><h3>Pinned revision</h3>' + keyRow(release.verlink, 'pinned revision') + '</div>' +
    '<div class="info-block"><div class="pick-row"><div>' + seedStatus(target) + '</div>' + seedControl(target) + '</div>' + alertBox(target.seed.error) + '</div></section>'
}

function project(app, target) {
  const tabs = app.targets.map(item => '<button type="button" data-do="target" data-value="' + escape(item.id) + '" aria-pressed="' + (target.id === item.id) + '">' +
    icon(item.platform) + escape(platformName[item.platform]) + '</button>').join('')
  const attach = app.targets.length < 2 ? '<button type="button" class="icon-button" data-do="attach" title="Attach another target" aria-label="Attach another target">' + icon('plus') + '</button>' : ''
  const head = '<div class="page-head"><div class="app-heading">' + monogram(app.name) + '<h1>' + escape(app.name) + '</h1></div><div class="target-select"><div class="segment" role="group" aria-label="App target">' + tabs + '</div>' + attach + '</div></div>'
  const cli = state.pear.available ? '' : '<div class="feedback page-feedback">Connect the Pear CLI to use release actions. <button type="button" class="text-button" data-do="connection">Open CLI settings</button></div>'
  const relocate = target.missing ? '<div class="feedback page-feedback">Project folder unavailable. ' + button('relocate', 'Locate project folder', { glyph: 'folder' }) + '</div>' : ''
  const interrupted = target.pendingStage && target.busy !== 'Staging' ? alertBox('The last stage was interrupted. Inspect the drive and preview the build again to confirm its current revision.', 'page-feedback') : ''
  if (screen === 'signed') return head + mobileReleaseTabs(target) + cli + signedPanels(target)
  return head + mobileReleaseTabs(target) + cli + relocate + alertBox(target.missing ? '' : target.error, 'page-feedback') + interrupted + '<div class="detail-grid"><div class="stack">' + channelsPanel(target) + releasePanel(target) + latestPanel(target) +
    '</div><div class="stack">' + workflowPanel(target) + projectPanel(target) + '</div></div><div class="manage-project"><button type="button" class="text-button" data-do="forget">Remove from library</button></div>'
}

function draw(stateEvent = false) {
  const app = state?.apps.find(item => item.id === selectedApp)
  if (['app', 'signed', 'workflow', 'releases'].includes(screen) && !app) screen = 'apps'
  const target = app?.targets.find(item => item.id === selectedTarget) || app?.targets[0]
  if (screen === 'signed' && target?.platform !== 'mobile') screen = 'app'
  if (screen === 'workflow' && !workflowMatches(target)) screen = 'app'
  if (target) selectedTarget = target.id
  renderChrome(app)
  let html
  if (!state) html = '<div class="page-head"><h1>Apps</h1></div>' + (pageError ? '' : '<p class="muted">Opening workspace…</p>')
  else if (screen === 'apps') html = library()
  else if (screen === 'distribution') html = distribution()
  else if (screen === 'workflow') html = workflowPage(target)
  else if (screen === 'releases') html = releasesPage(target)
  else html = project(app, target)
  setHTML(main, alertBox(pageError, 'page-feedback') + html)
  if (modal && (!stateEvent || modal.type === 'connection' ||
      (modal.type === 'install' && (busy === 'install-app' || state.desktopInstall || dialog.querySelector('#install-status'))))) drawDialog()
}

function navigate(page, appId, targetId) {
  screen = page
  if (appId) {
    selectedApp = appId
    selectedTarget = targetId || state.apps.find(app => app.id === appId)?.targets[0]?.id
  }
  if (targetId) selectedTarget = targetId
  pageError = ''
  draw()
  main.focus({ preventScroll: true })
  window.scrollTo(0, 0)
}

function findTarget() {
  return state?.apps.find(app => app.id === selectedApp)?.targets.find(target => target.id === selectedTarget)
}

function openDialog(type, data = {}) {
  modal = { type, error: '', ...data }
  drawDialog()
  if (!dialog.open) dialog.showModal()
  const input = dialog.querySelector('[autofocus]')
  if (input) input.focus()
  else dialog.querySelector('#dialog-title').focus()
  if (type === 'channels' || type === 'policy') loadMachineSigners(modal)
}

function closeDialog() {
  modal = null
  if (dialog.open) dialog.close()
}

dialog.addEventListener('cancel', event => {
  event.preventDefault()
  closeDialog()
})

function pickRow(platform, choice) {
  return '<div class="pick-row"><div><div class="pick-name">' + icon(platform) + escape(platformName[platform]) + '</div>' +
    (choice ? '<div class="pick-detail">' + escape(choice.path) + '</div>' : '') + '</div>' +
    button('pick-' + platform, choice ? 'Change folder' : 'Choose folder', { glyph: 'folder' }) + '</div>'
}

function draftDialog() {
  const add = modal.type === 'add'
  const form = add ? '<div><label for="app-name">App name</label><input id="app-name" name="name" autocomplete="off" maxlength="100" autofocus value="' + escape(modal.name) + '"></div>' : ''
  const rows = add ? pickRow('desktop', modal.desktop) + pickRow('mobile', modal.mobile) : pickRow(modal.platform, modal[modal.platform])
  const title = add ? 'Add an app' : (modal.replace ? 'Locate ' : 'Attach ') + platformName[modal.platform].toLowerCase() + ' project'
  return { title, body: '<form id="app-form" class="dialog-body">' + form +
    '<div><p class="field-title">' + (add ? 'Project folders' : 'Project folder') + '</p><div class="picker">' + rows + '</div></div>' +
    (add ? '<p class="hint">Choose a desktop project, a mobile project, or both.</p>' : '') + alertBox(modal.error) +
    '<div class="dialog-actions">' + button('close', 'Cancel') + '<button type="submit" class="button primary"' + (busy ? ' disabled' : '') + '>' + (add ? 'Add app' : modal.replace ? 'Reconnect folder' : 'Attach project') + '</button></div></form>' }
}

function installDialog() {
  const result = modal.result
  if (result) {
    const rows = result.apps.map(app => infoRow(app.name + (app.version ? ' · ' + app.version : ''),
      app.destination ? '<code>' + escape(app.destination) + '</code>' : 'Installed')).join('')
    const existing = result.existing.length ? infoRow('Already present', result.existing.map(escape).join('<br>')) : ''
    return { title: 'Installed', body: '<div class="dialog-body"><dl class="info-table">' + rows + existing +
      '</dl><div class="dialog-actions">' + button('close', 'Done', { primary: true }) + '</div></div>' }
  }
  const active = state.desktopInstall
  if (active || busy === 'install-app') {
    const stats = []
    if (active?.bytes > 0) stats.push(artifactSize(active.bytes) + ' received')
    if (active?.speed > 0) stats.push(artifactSize(active.speed) + '/s')
    if (active && Number.isInteger(active.peers)) stats.push(active.peers + (active.peers === 1 ? ' peer' : ' peers'))
    return { title: 'Installing desktop app', body: '<div class="dialog-body" id="install-status">' +
      keyRow(active?.link || modal.link, 'app link') + '<div role="status" class="status">' + icon('refresh', true) +
      '<span>' + escape(stats.join(' · ') || 'Connecting to peers…') + '</span></div></div>' }
  }
  const connected = state.pear.available
  return { title: 'Install desktop app', body: '<form id="install-form" class="dialog-body"><div><label for="install-link">Pear app link</label>' +
    '<input id="install-link" class="link-input" name="link" autocomplete="off" spellcheck="false" placeholder="pear://…" autofocus required value="' +
    escape(modal.link) + '"></div>' + alertBox(modal.error || (connected ? '' : 'Connect your Pear CLI to install an app.')) +
    '<div class="dialog-actions">' + button('close', 'Cancel') + (connected ? '<button type="submit" class="button primary">Install</button>' :
      button('connection', 'Pear CLI settings', { primary: true })) + '</div></form>' }
}

function openChannels(target) {
  const channels = target.channels
  if (!channels) return
  const role = existingRole(target)
  openDialog('channels', {
    targetId: target.id, revision: channels.revision,
    active: channelValue(channels.active), production: channelValue(channels.production), dev: channelValue(channels.dev) || target.devLink || target.channelDraft?.dev || '',
    activeDrive: channels.activeDrive, detectedRole: role, existingChannel: channels.activeDrive && !role ? 'auto' : undefined,
    configured: hasUpgradeChannels(channels),
    provision: channelValue(channels.provision) || target.channelDraft?.provision || '',
    policy: target.policy, namespace: (target.packageName || 'app') + '/' + target.platform,
    publicKeys: '', selectedSignerKeys: new Set(), quorum: '1'
  })
}

function selectOption(value, label, current) {
  return '<option value="' + escape(value) + '"' + (value === current ? ' selected' : '') + '>' + escape(label) + '</option>'
}

function existingLinkSection(draft) {
  if (!draft.activeDrive) return ''
  const choice = draft.existingChannel
  const heading = '<h3>Existing upgrade link</h3>' + keyRow(draft.active, 'existing upgrade link')
  let assignment
  if (draft.detectedRole) {
    assignment = '<p class="hint">Matches ' + channelNames[draft.detectedRole] + '.</p>'
  } else {
    const options = Object.entries(channelNames).map(([name, label]) => selectOption(name, label, choice)).join('')
    const help = {
      auto: 'Grocer checks the Production signing policy first, then reuses an unassigned link for an empty Development channel.',
      production: 'The signing policy must match this drive.',
      dev: 'Register this drive as Development.',
      provision: 'Register this drive as Provision.',
      separate: 'Preserve the exact link in upgrade.default.'
    }
    const displaced = (choice === 'dev' || choice === 'provision') && draft[choice] && draft[choice] !== draft.activeDrive
    assignment = '<div><label for="existing-channel">Use existing link for</label><select id="existing-channel" name="existingChannel" aria-describedby="existing-channel-help">' +
      selectOption('auto', 'Detect automatically', choice) + options +
      selectOption('separate', 'Keep the original link separately', choice) + '</select></div>' +
      '<p class="hint" id="existing-channel-help">' + (displaced ? 'Replaces the ' + channelNames[choice] + ' drive <code>' + escape(draft[choice]) + '</code>.' : help[choice]) + '</p>'
  }
  const pin = /^pear:\/\/\d+\.\d+\./.test(draft.active) ? '<p class="hint">Grocer keeps the exact pinned revision when saving these channels.</p>' : ''
  return '<section class="channel-group">' + heading + assignment + pin + '</section>'
}

function channelDrives(draft) {
  return ['dev', 'provision'].map(name => {
    const assigned = draft.existingChannel === name
    const placeholder = name === 'dev' && draft.existingChannel === 'auto' ? 'Reuse existing link unless it matches Production' : 'Create a new drive'
    return '<div><label for="channel-' + name + '">' + channelNames[name] +
      ' link</label><input id="channel-' + name + '" class="link-input" name="' + name + '" value="' + escape(assigned ? draft.activeDrive : draft[name]) +
      '" placeholder="' + placeholder + '" spellcheck="false" autocomplete="off"' + (assigned ? ' readonly' : '') + '></div>'
  }).join('')
}

function signerChoices(keys, draft) {
  return '<div class="signer-choices">' + keys.map(({ name, publicKey }) =>
    '<label class="signer-choice"><input type="checkbox" data-signer="' + escape(publicKey) + '"' +
    (draft.selectedSignerKeys.has(publicKey) ? ' checked' : '') + '><span>' + escape(name) + '</span>' +
    '<code title="' + escape(publicKey) + '">' + escape(publicKey.slice(0, 9) + '…' + publicKey.slice(-6)) + '</code></label>'
  ).join('') + '</div>'
}

function machineSigners(draft) {
  if (!state.pear.available) return '<p class="hint">Connect Pear to see this machine’s signing keys.</p>'
  if (draft.loadingSigners || !draft.knownSigners && !draft.signerError) return '<p class="hint" role="status">Looking for signing keys…</p>'
  const refresh = button('load-signers', 'Refresh keys', { glyph: 'refresh' })
  if (!draft.knownSigners) return alertBox(draft.signerError) + '<div>' + refresh + '</div>'
  const owned = draft.knownSigners.filter(key => key.owned)
  if (draft.policy) {
    const matches = owned.filter(key => draft.policy.publicKeys.includes(key.publicKey))
    return '<div class="field-title">Signing keys on this machine</div>' + (matches.length ?
      matches.map(key => '<div class="signer-match"><strong>' + escape(key.name) + '</strong><code>' +
        escape(key.publicKey.slice(0, 9) + '…' + key.publicKey.slice(-6)) + '</code></div>').join('') :
      '<p class="hint">This machine has no key in this signing policy.</p>')
  }
  const contacts = draft.knownSigners.filter(key => !key.owned)
  let local
  if (owned.length) local = signerChoices(owned, draft) +
    '<p class="hint">Select a public key here. Pear asks for its password when signing a release.</p>'
  else {
    const setup = draft.signerSetup
    const create = setup?.canOpen ? button('create-signer', 'Create key in Terminal', { glyph: 'terminal' }) : ''
    local = '<p class="hint">This machine has no signing key. Pear asks you to enter and confirm a password when creating one.</p>' +
      (setup?.command ? keyRow(setup.command, 'key creation command') : '') + alertBox(draft.signerError) +
      '<div class="action-row">' + create + refresh + '</div>'
  }
  return '<fieldset class="signer-group"><legend>Signing keys on this machine</legend>' + local + '</fieldset>' +
    (contacts.length ? '<details class="signer-contacts"' + (draft.contactsOpen ? ' open' : '') + '><summary>Saved public contacts</summary>' +
      signerChoices(contacts, draft) + '</details>' : '')
}

function signerPicker(draft) {
  return '<div id="signer-picker" tabindex="-1">' + machineSigners(draft) + '</div>'
}

async function loadMachineSigners(draft) {
  if (!state.pear.available || draft.loadingSigners) return
  const picker = dialog.querySelector('#signer-picker')
  const restoreFocus = picker?.contains(document.activeElement)
  draft.loadingSigners = true
  draft.signerError = ''
  if (picker) setHTML(picker, machineSigners(draft))
  try {
    const records = await api.signers()
    const seen = new Set()
    draft.knownSigners = records.filter(({ publicKey }) => {
      if (seen.has(publicKey)) return false
      seen.add(publicKey)
      return true
    })
    if (modal === draft && !draft.policy && !draft.knownSigners.some(key => key.owned)) draft.signerSetup = await api.signerSetup()
  } catch (error) {
    draft.signerError = error.message
  } finally {
    draft.loadingSigners = false
    if (modal === draft) {
      const current = dialog.querySelector('#signer-picker')
      setHTML(current, machineSigners(draft))
      if (restoreFocus && (document.activeElement === document.body || document.activeElement === dialog)) current.focus({ preventScroll: true })
    }
  }
}

function channelSigners(draft) {
  if (draft.policy) {
    const policy = draft.policy
    return '<div class="policy-summary"><strong>' + escape(policy.namespace) + '</strong><span>' + escape(policy.quorum) +
      ' of ' + escape(policy.publicKeys.length) + ' signatures required</span></div>' +
      (policy.derivedLink ? keyRow(policy.derivedLink, 'multisig production link') : '') + alertBox(policy.error) + signerPicker(draft)
  }
  return signerPicker(draft) + '<div class="policy-fields"><div><label for="channel-namespace">Namespace</label><input id="channel-namespace" name="namespace" required value="' +
    escape(draft.namespace) + '" spellcheck="false"></div><div><label for="channel-quorum">Signatures required</label><input id="channel-quorum" name="quorum" type="number" min="1" step="1" required value="' +
    escape(draft.quorum) + '"></div></div><div><label for="channel-signers">Other public signing keys</label><textarea id="channel-signers" name="publicKeys" rows="2" spellcheck="false" placeholder="Paste a public key per line">' +
    escape(draft.publicKeys) + '</textarea></div>'
}

function channelsDialog() {
  const draft = modal
  const existing = !draft.policy && draft.production ? '<div><p class="field-title">Configured production link</p>' +
    keyRow(draft.production, 'configured production link') + '</div>' : ''
  return { title: draft.configured ? 'Manage upgrade channels' : 'Set up upgrade channels', body: '<form id="channels-form" class="dialog-body">' + existingLinkSection(draft) + '<section class="channel-group">' +
    '<h3>Production</h3><p class="hint">Pear derives this link from your signing policy in <code>pear.json</code>.</p>' +
    existing + channelSigners(draft) + '</section><section class="channel-group"><h3>Development &amp; provision</h3>' +
    channelDrives(draft) +
    '</section>' + alertBox(draft.error) + '<div class="dialog-actions channel-actions"><span class="hint">' +
    (draft.policy ? 'Saves to <code>package.json → upgrade</code>' : 'Saves channels to <code>package.json → upgrade</code> and signers to <code>pear.json</code>') + '</span>' + button('close', 'Cancel') +
    '<button type="submit" class="button primary"' + (busy ? ' disabled' : '') + '>' +
    (busy === 'save-channels' ? 'Saving…' : 'Save channels') + '</button></div></form>' }
}

async function saveChannels() {
  const draft = modal
  const policy = draft.policy || { namespace: draft.namespace.trim(), publicKeys: draft.publicKeys.trim().split(/[\s,]+/).filter(Boolean), quorum: Number(draft.quorum) }
  await run('save-channels', async () => {
    await api.saveChannels(draft.targetId, {
      revision: draft.revision,
      existingChannel: draft.existingChannel,
      dev: draft.existingChannel === 'dev' ? draft.activeDrive : draft.dev.trim(),
      provision: draft.existingChannel === 'provision' ? draft.activeDrive : draft.provision.trim(),
      ...(!draft.policy && { selectedSignerKeys: [...draft.selectedSignerKeys] }),
      policy: { namespace: policy.namespace, publicKeys: policy.publicKeys, quorum: policy.quorum }
    })
    await syncState()
    if (modal === draft) closeDialog()
    showMessage('Upgrade channels saved')
  })
}

function previewDialog() {
  const { preview } = modal
  const ci = modal.type === 'workflow-preview'
  const channel = preview.updateChannel
  const needsChannel = !ci && channel && !channel.name
  const updateLink = channel ? channel.drive : preview.upgrade
  const chooseChannel = needsChannel ? '<div><label for="preview-update-channel">Which update channel was this build packaged for?</label>' +
    '<select id="preview-update-channel">' + selectOption('', 'Choose a channel…', modal.chosenChannel || '') +
    channel.choices.map(name => selectOption(name, channelLabel(name) + (channel.suggested === name ? ' (suggested)' : ''), modal.chosenChannel)).join('') +
    '</select>' + (modal.chosenChannel === 'other' ? customChannelField('preview-custom-channel', modal.customName, channel, !!busy) : '') +
    '<p class="hint">This records the channel for this build. The packaged updater keeps its existing settings.</p></div>' : ''
  const counts = preview.counts
  const total = preview.totalChanges ?? counts.add + counts.change + counts.remove
  const rows = preview.changes.map(change => '<li><span>' + escape({ add: 'Added', change: 'Changed', remove: 'Removed' }[change.type] || change.type) +
    '</span><code>' + escape(change.path) + '</code></li>').join('')
  return { title: ci ? 'Preview stage to ' + modal.channelName : 'Preview development stage', body: '<div class="dialog-body"><dl class="info-table">' +
    infoRow('Build folder', '<code>' + escape(preview.path) + '</code>') +
    infoRow('Build version', escape(preview.version)) + (preview.platforms?.length ? infoRow('Platforms', escape(preview.platforms.join(', '))) : '') + infoRow('Stage destination', keyRow(preview.link, 'stage destination')) +
    buildChannelRows(channel, updateLink) + '</dl>' + chooseChannel +
    '<div class="summary-changes"><span><strong>' + counts.add + '</strong> added</span><span><strong>' + counts.change + '</strong> changed</span><span><strong>' + counts.remove + '</strong> removed</span></div>' +
    (rows ? '<ul class="change-list">' + rows + '</ul>' : '<p class="hint">This build matches the current drive.</p>') +
    (total > preview.changes.length ? '<p class="hint">Showing ' + preview.changes.length + ' of ' + total + ' changes.</p>' : '') + alertBox(modal.error) +
    '<div class="dialog-actions">' + button('close', 'Close') + button(ci ? 'workflow-stage' : 'stage', preview.recoverable ? 'Recover staged revision' : ci ? 'Stage build' : 'Stage development build', { primary: true, disabled: (!total && !preview.recoverable) || (needsChannel && !chosenBuildChannel(channel, modal.chosenChannel, modal.customName)), glyph: 'branch' }) + '</div></div>' }
}

function drawDialog() {
  let title, body
  if (modal.type === 'add' || modal.type === 'attach') ({ title, body } = draftDialog())
  else if (modal.type === 'install') ({ title, body } = installDialog())
  else if (modal.type === 'channels') ({ title, body } = channelsDialog())
  else if (modal.type === 'preview' || modal.type === 'workflow-preview') ({ title, body } = previewDialog())
  else if (modal.type === 'workflow-edit') ({ title, body } = workflowEditDialog())
  else if (modal.type === 'connection') {
    const pear = state?.pear
    title = 'Pear CLI'
    body = '<div class="dialog-body"><dl class="info-table">' + infoRow('Connection', pear?.available ? status('Connected', 'on') : status('Unavailable', 'warn')) +
      infoRow('Version', escape(pear?.version || 'Unavailable')) + infoRow('Executable', '<code>' + escape(pear?.path || 'Choose your installed Pear executable') + '</code>') +
      '</dl>' + alertBox(modal.error || pear?.error) + '<div class="dialog-actions">' + button('refresh', 'Refresh', { glyph: 'refresh' }) +
      button('choose-pear', 'Locate Pear', { primary: !pear?.available, glyph: 'folder' }) + '</div></div>'
  } else if (modal.type === 'forget') {
    title = 'Remove ' + modal.name + ' from the library?'
    body = '<div class="dialog-body"><p class="description">This removes the app’s local Grocer record. Its project files and Pear drives stay on disk.</p>' + alertBox(modal.error) +
      '<div class="dialog-actions">' + button('close', 'Cancel') + button('remove-app', 'Remove from library') + '</div></div>'
  } else if (modal.type === 'policy') {
    const policy = modal.policy
    title = 'Signing policy'
    const keys = policy.publicKeys.map(key => '<li><code>' + escape(key) + '</code></li>').join('')
    body = '<div class="dialog-body"><dl class="info-table">' + infoRow('Namespace', '<code>' + escape(policy.namespace) + '</code>') +
      infoRow('Signatures required', escape(policy.quorum) + ' of ' + policy.publicKeys.length) +
      (policy.derivedLink ? infoRow('Derived production link', keyRow(policy.derivedLink, 'derived production link')) : '') +
      (channelValue(modal.production) && policy.derivedLink && modal.production !== policy.derivedLink ?
        infoRow('Production channel', '<span class="warning">Points to a different drive</span>') : '') +
      '</dl>' + alertBox(policy.error) + signerPicker(modal) + '<div><p class="field-title">Public signing keys</p><ol class="policy-list">' + keys + '</ol></div></div>'
  } else if (modal.type === 'inspect') {
    const drive = modal.drive
    title = 'Drive inspection'
    body = '<div class="dialog-body"><dl class="info-table">' + infoRow('Drive', keyRow(drive.link)) +
      (drive.verlink ? infoRow('Pinned revision', keyRow(drive.verlink, 'pinned revision')) : '') +
      infoRow('Package version', escape(drive.version || (drive.empty ? 'Empty drive' : 'Unavailable'))) +
      infoRow('Writable on this device', typeof drive.writable === 'boolean' ? (drive.writable ? 'Yes' : 'No') : 'Unknown') +
      (drive.targets?.length ? infoRow('Platforms', escape(drive.targets.join(', '))) : '') + '</dl></div>'
  }
  setHTML(document.querySelector('#dialog-content'), '<div class="dialog-head"><h2 id="dialog-title" tabindex="-1">' + escape(title) +
    '</h2><button type="button" class="icon-button" data-do="close" aria-label="Close dialog">' + icon('close') + '</button></div>' + body)
}

async function run(action, operation) {
  if (busy) return
  const origin = modal
  busy = action
  pageError = ''
  if (origin) origin.error = ''
  draw()
  try {
    await operation()
  } catch (error) {
    const detail = error?.message || String(error)
    if (origin && modal === origin) origin.error = detail
    else pageError = detail
  } finally {
    busy = ''
    draw()
  }
}

async function syncState() {
  state = await api.getState()
}

async function submitStage(draft) {
  const workflow = draft.type === 'workflow-preview'
  try {
    const release = workflow ? await api.stageBuild(draft.targetId, draft.preview.id) :
      await api.stage(draft.targetId, draft.preview.id, chosenBuildChannel(draft.preview.updateChannel, draft.chosenChannel, draft.customName))
    if (modal === draft) closeDialog()
    await syncState()
    showMessage((release?.recovered ? 'Staged revision recovered' : workflow ? 'Build staged' : 'Development release staged') +
      (release?.version ? ' · ' + release.version : ''))
  } catch (error) {
    if (modal === draft) {
      closeDialog()
      main.focus({ preventScroll: true })
      window.scrollTo(0, 0)
    }
    throw error
  }
}

async function saveApp() {
  const draft = modal
  const adding = draft.type === 'add'
  const name = draft.name?.trim()
  if ((adding && !name) || (!draft.desktop && !draft.mobile)) {
    draft.error = adding ? 'Enter an app name and choose at least one project folder.' : 'Choose the project folder to attach.'
    return drawDialog()
  }
  await run('save-app', async () => {
    let app
    if (adding) app = await api.addApp({ name, desktopPath: draft.desktop?.path, mobilePath: draft.mobile?.path })
    else app = await api.attachTarget(draft.appId, draft.platform, draft[draft.platform].path)
    await syncState()
    if (modal === draft) {
      closeDialog()
      navigate('app', app.id, app.targets.find(target => target.platform === draft.platform)?.id)
    }
  })
}

async function copyValue(value) {
  try {
    await navigator.clipboard.writeText(value)
  } catch {
    const input = document.createElement('textarea')
    input.className = 'clipboard-helper'
    input.value = value
    const previous = document.activeElement
    const container = dialog.open ? dialog : document.body
    container.append(input)
    input.select()
    const copied = document.execCommand('copy')
    input.remove()
    previous?.focus()
    if (!copied) throw new Error('Select the link text to copy it.')
  }
  showMessage('Copied to clipboard')
}

function openTarget(targetId, page = 'app') {
  const app = state.apps.find(item => item.targets.some(target => target.id === targetId))
  if (app) navigate(page, app.id, targetId)
}

async function handleAction(action, value, targetId) {
  if (action === 'close') return closeDialog()
  if (action === 'copy') {
    try { await copyValue(value) } catch (error) { showMessage(error.message) }
    return
  }
  if (action === 'apps' || action === 'distribution') return navigate(action)
  if (action === 'app') return navigate('app', value)
  if (action === 'target' || action === 'open-target') return openTarget(value)
  if (action === 'open-signed') return openTarget(value, 'signed')
  if (action === 'open-releases') return openTarget(value, 'releases')
  if (!api) return
  if (action === 'connection') return openDialog('connection')
  if (busy) return
  if (action === 'signed-seed' || action === 'signed-stop') return run(action, async () => {
    await api.seedSigned(targetId, action === 'signed-seed')
    await syncState()
  })
  if (action === 'workflow-seed' || action === 'workflow-stop') {
    return run(action, async () => {
      if (action === 'workflow-stop') await api.stopBuildSeed(targetId, value)
      else await api.seedBuild(targetId, value)
      await syncState()
    })
  }
  if (action === 'add') return openDialog('add', { name: '' })
  if (action === 'open-install') return openDialog('install', { link: value || '' })
  const target = findTarget()
  if (action.startsWith('workflow-')) return handleWorkflowAction(action, value, target)
  if (action === 'signed-stage' || action === 'signed-gateway') {
    const gateway = action === 'signed-gateway' ? document.querySelector('#signed-gateway').value.trim() : null
    return run(action, async () => {
      if (action === 'signed-stage') await api.stageSigned(target.id, value || null)
      else await api.setSignedGateway(target.id, gateway)
      await syncState()
      showMessage(action === 'signed-stage' ? 'Mobile catalog staged' : 'Gateway saved')
    })
  }
  if (action === 'channels') return openChannels(target)
  if (action === 'load-signers') return loadMachineSigners(modal)
  if (action === 'attach' || action === 'relocate') {
    const platform = action === 'relocate' ? target.platform : (target.platform === 'desktop' ? 'mobile' : 'desktop')
    return openDialog('attach', { appId: selectedApp, platform, replace: action === 'relocate' })
  }
  if (action === 'forget') return openDialog('forget', { appId: selectedApp, name: state.apps.find(app => app.id === selectedApp).name })
  if (action === 'policy') return openDialog('policy', { policy: target.policy, production: target.channels?.production })
  const origin = modal
  const originApp = selectedApp
  await run(action, async () => {
    switch (action) {
      case 'create-signer': {
        await api.openSignerSetup()
        origin.waitingForKey = true
        break
      }
      case 'refresh':
        state = await api.refresh()
        showMessage('Workspace refreshed')
        break
      case 'choose-pear': {
        const next = await api.choosePear()
        if (next) state = next
        break
      }
      case 'pick-desktop':
      case 'pick-mobile': {
        const choice = await api.pickProject()
        if (choice && modal === origin) {
          origin[action.slice(5)] = choice
          if (origin.type === 'add' && !origin.name.trim()) origin.name = choice.name
        }
        break
      }
      case 'create-drive':
        await api.createDrive(target.id)
        await syncState()
        showMessage('Development drive created')
        break
      case 'reuse-dev':
        await api.createDrive(target.id, { useExisting: true, revision: target.channels.revision })
        await syncState()
        showMessage('Existing link assigned to Development')
        break
      case 'artifact': {
        const file = await api.pickArtifact(target.id)
        if (file) artifacts.set(target.id, file)
        break
      }
      case 'preview': {
        const file = artifacts.get(target.id)
        const preview = await api.previewStage(target.id, file.path)
        if (screen === 'app' && selectedTarget === target.id && !modal) openDialog('preview', { preview, targetId: target.id })
        break
      }
      case 'stage':
        return submitStage(origin)
      case 'inspect': {
        const drive = await api.inspect(target.id)
        if (screen === 'app' && selectedTarget === target.id && !modal) openDialog('inspect', { drive })
        break
      }
      case 'start-seed':
        await api.startSeed(value)
        await syncState()
        break
      case 'stop-seed':
        await api.stopSeed(value)
        await syncState()
        break
      case 'remove-app':
        await api.removeApp(origin.appId)
        await syncState()
        if (modal === origin) closeDialog()
        if (selectedApp === originApp) navigate('apps')
        showMessage('App removed from Grocer')
        break
    }
  })
}

document.addEventListener('click', event => {
  const control = event.target.closest('button[data-do]')
  if (control && !control.disabled) handleAction(control.dataset.do, control.dataset.value, control.dataset.target)
})

document.addEventListener('input', event => {
  if (event.target.id === 'preview-custom-channel' && modal?.type === 'preview') {
    modal.customName = event.target.value
    const preview = modal.preview
    validateChannelField(event.target, preview.updateChannel, dialog.querySelector('[data-do="stage"]'), !busy && (preview.recoverable || preview.totalChanges || Object.values(preview.counts).some(Boolean)))
  }
  if (event.target.id === 'app-name' && modal?.type === 'add') modal.name = event.target.value
  if (event.target.id === 'install-link' && modal?.type === 'install') modal.link = event.target.value
  if (event.target.form?.id === 'channels-form' && event.target.name && modal?.type === 'channels') {
    modal[event.target.name] = event.target.value
  }
})

document.addEventListener('change', event => {
  if (event.target.id === 'preview-update-channel' && modal?.type === 'preview') {
    modal.chosenChannel = event.target.value
    drawDialog()
    dialog.querySelector('#preview-update-channel')?.focus()
    return
  }
  if (modal?.type !== 'channels') return
  if (event.target.id === 'existing-channel') {
    modal.existingChannel = event.target.value
    drawDialog()
    dialog.querySelector('#existing-channel')?.focus()
  }
  if (event.target.dataset.signer) {
    if (event.target.checked) modal.selectedSignerKeys.add(event.target.dataset.signer)
    else modal.selectedSignerKeys.delete(event.target.dataset.signer)
  }
})

dialog.addEventListener('toggle', event => {
  if (event.target.matches('.signer-contacts') && event.target.isConnected && modal?.type === 'channels') modal.contactsOpen = event.target.open
}, true)

window.addEventListener('focus', () => {
  if (modal?.type === 'channels' && modal.waitingForKey) {
    modal.waitingForKey = false
    loadMachineSigners(modal)
  }
})

document.addEventListener('submit', event => {
  if (event.target.id === 'install-form') {
    event.preventDefault()
    if (modal?.type !== 'install' || !state.pear.available || state.desktopInstall) return
    const draft = modal
    draft.link = event.target.elements.link.value.trim()
    run('install-app', async () => {
      draft.result = await api.installDesktopApp(draft.link)
      if (modal !== draft) showMessage('Desktop app installed')
    })
  }
  if (event.target.id === 'app-form') {
    event.preventDefault()
    saveApp()
  }
  if (event.target.id === 'channels-form') {
    event.preventDefault()
    saveChannels()
  }
})

async function start() {
  try {
    if (!api) throw new Error('Open Grocer as a desktop app to connect to your local workspace.')
    api.subscribe(next => {
      state = next
      draw(true)
    })
    await syncState()
  } catch (error) {
    pageError = error.message
  }
  draw()
}

start()
