'use strict'

function mobileReleaseTabs(target) {
  if (target.platform !== 'mobile') return ''
  return '<div class="mobile-release-tabs"><div class="segment" role="group" aria-label="Mobile releases">' +
    '<button type="button" data-do="open-target" data-value="' + escape(target.id) + '" aria-pressed="' + (screen === 'app') + '">OTA updates</button>' +
    '<button type="button" data-do="open-signed" data-value="' + escape(target.id) + '" aria-pressed="' + (screen === 'signed') + '">Signed builds</button></div></div>'
}

function signedRows(releases) {
  return '<dl class="info-table">' + releases.map(entry => infoRow(entry.platform === 'ios' ? 'iOS' : 'Android',
    '<strong>' + escape(entry.title) + '</strong> · ' + escape(entry.version) + ' (' + escape(entry.build) + ')' +
    '<div class="hint">' + escape(entry.appId) + ' · ' + escape(artifactSize(entry.size)) +
    (entry.distribution ? ' · ' + escape(entry.distribution) : '') + '</div>')).join('') + '</dl>'
}

function signedPreparedPanel(target) {
  const prepared = target.signedPrepared
  if (!prepared) return ''
  return '<section class="panel"><div class="card-head"><h2>Prepared packages</h2></div>' + signedRows(prepared.releases) +
    '<div class="action-row">' + button('signed-stage', target.signedPublishing ? 'Resume stage & seed' : 'Stage & seed packages',
      { primary: true, glyph: 'radio', value: prepared.id, disabled: !!target.busy || !state.pear.available }) + '</div></section>'
}

function signedSeedControl(target) {
  const seeding = ['running', 'starting'].includes(target.signedSeed.status)
  return button(seeding ? 'signed-stop' : 'signed-seed', seeding ? 'Stop seeding' : 'Start seeding',
    { targetId: target.id, glyph: seeding ? 'stop' : 'play', disabled: !!target.busy || (!seeding && !state.pear.available) })
}

function signedCatalogPanel(target) {
  const catalog = target.signedCatalog
  const published = catalog?.verlink
  const gatewayChanged = (catalog?.iosGateway || '') !== (target.signedGateway || '')
  return '<section class="panel"><div class="card-head"><h2>Mobile catalog</h2></div>' +
    (published ? '<dl class="info-table">' + infoRow('Project link', keyRow(catalog.link, 'project link')) + '</dl>' +
      '<p class="hint">Add this link in Grocer Mobile to browse the signed packages.</p>' : '<p class="muted">Stage a signed package to create the project link for Grocer Mobile.</p>') +
    '<div class="info-block"><label for="signed-gateway">iOS install gateway</label><div class="stage-controls"><input id="signed-gateway" type="url" autocomplete="off" spellcheck="false" placeholder="Phone-local manifest" value="' +
    escape(target.signedGateway || '') + '">' + button('signed-gateway', 'Save gateway', { disabled: !!target.busy || !!target.signedPublishing }) + '</div>' +
    '<p class="hint">Grocer’s gateway reads iOS releases from your seeded catalog. Clear the URL to serve install manifests from the iPhone.</p></div>' +
    (published && (gatewayChanged || !catalog.displayVersion) && !target.signedPrepared ? '<div class="action-row">' + button('signed-stage', 'Publish catalog changes', { primary: true, disabled: !!target.busy || !state.pear.available }) + '</div>' : '') +
    (published ? '<div class="info-block pick-row">' + seedStatus({ seed: target.signedSeed }) + signedSeedControl(target) + '</div>' + alertBox(target.signedSeed.error) : '') + '</section>'
}

function signedPanels(target) {
  return '<div class="detail-grid"><div class="stack">' + signedPreparedPanel(target) + signedCatalogPanel(target) + '</div><div class="stack">' +
    workflowPanel(target, true) + (target.signedCatalog?.releases.length ? '<section class="panel"><h2>Staged packages</h2>' + signedRows(target.signedCatalog.releases) + '</section>' : '') + '</div></div>'
}
