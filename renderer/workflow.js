'use strict'

let workflowView = null
let stageChoice = null
let buildChannelDraft = null

function workflowMatches(target) {
  return !!workflowView && workflowView.targetId === target?.id && workflowView.url === (workflowView.signed ? target.signedWorkflow : target.workflow)?.url
}

function workflowPanel(target, signed = false) {
  const workflow = signed ? target.signedWorkflow : target.workflow
  const actions = (workflow ? button('workflow-runs', 'View runs', { glyph: 'branch' }) : button('workflow-edit', 'Add workflow', { glyph: 'plus' })) +
    (!signed && (target.ciReleases?.length || target.preparedBuild) ? button('workflow-releases', 'Build releases') : '')
  return '<section class="panel"><div class="card-head"><h2>GitHub Actions</h2>' +
    (workflow ? '<button type="button" class="text-button" data-do="workflow-edit">Edit workflow</button>' : '') + '</div>' +
    (workflow ? '<p class="card-description workflow-path">' + escape(workflowPath(workflow)) + '</p>' : '') +
    '<div class="action-row">' + actions + '</div></section>'
}

function workflowPath(workflow) {
  return workflow.url.replace(/^https:\/\/github\.com\//, '').replace('/actions/workflows/', ' / ')
}

function workflowEditDialog() {
  const editing = !!modal.original
  return { title: editing ? 'Edit workflow' : 'Add workflow', body:
    '<form id="workflow-form" class="dialog-body"><div><label for="workflow-url">GitHub Actions workflow URL</label>' +
    '<input type="url" required autofocus id="workflow-url" autocomplete="off" spellcheck="false" placeholder="https://github.com/owner/repo/actions/workflows/build.yml" value="' +
    escape(modal.url) + '"></div>' + alertBox(modal.error) + '<div class="dialog-actions">' +
    (editing ? '<button type="button" class="text-button workflow-remove" data-do="workflow-remove"' + (busy ? ' disabled' : '') + '>Remove workflow</button>' : '') +
    button('close', 'Cancel') + '<button type="submit" class="button primary"' + (busy ? ' disabled' : '') + '>Save workflow</button></div></form>' }
}

function workflowPageTitle() {
  if (screen === 'releases') return 'Build releases'
  return workflowView?.detail ? 'Run #' + workflowView.detail.run.number : 'Workflow runs'
}

function runStatus(run) {
  const label = (run.conclusion || run.status || 'Unknown').replace(/_/g, ' ')
  return status(label.charAt(0).toUpperCase() + label.slice(1), run.conclusion === 'success' ? 'on' : run.conclusion === 'skipped' ? '' : 'warn')
}

function runDate(run) {
  const date = new Date(run.createdAt)
  return isNaN(date.getTime()) ? '' : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

function workflowPage(target) {
  const view = workflowView
  if (view.detail) return runPage(target, view.detail)
  const groups = new Map()
  for (const run of view.runs) {
    const version = run.version || ''
    if (!groups.has(version)) groups.set(version, [])
    groups.get(version).push(run)
  }
  const sections = Array.from(groups, ([version, runs]) => '<section class="panel run-group"><div class="card-head"><h2>' +
    (version ? 'Version ' + escape(version) : 'Version unavailable') + '</h2></div>' +
    runs.map(run => '<button type="button" class="workflow-run" data-do="workflow-run" data-value="' + escape(run.id) + '">' +
      '<span class="run-text"><strong>' + escape(run.title || 'Run #' + run.number) + '</strong><small>' +
      escape(['#' + run.number, run.attempt > 1 ? 'Attempt ' + run.attempt : '', run.ref, runDate(run)].filter(Boolean).join(' · ')) +
      '</small></span>' + runStatus(run) + icon('right') + '</button>').join('') + '</section>').join('')
  const retry = view.error ? alertBox(view.error, 'page-feedback') : ''
  return '<div class="page-head"><div><h1>Workflow runs</h1><p class="description workflow-path">' + escape(workflowPath(view.signed ? target.signedWorkflow : target.workflow)) +
    '</p></div>' + button('workflow-refresh', 'Refresh runs', { glyph: 'refresh', disabled: view.loading }) + '</div>' + retry +
    '<div class="stack">' + sections +
    (view.loading ? '<p class="hint" role="status">Loading workflow runs…</p>' :
      view.nextPage && view.runs.length ? '<div>' + button('workflow-more', 'Load more runs') + '</div>' :
        !view.runs.length && !view.error ? '<p class="muted">No runs for this workflow yet.</p>' : '') + '</div>'
}

async function loadRuns(view, page) {
  if (view.loading) return
  view.loading = true
  view.error = ''
  draw()
  try {
    const result = await (view.signed ? api.signedRuns : api.workflowRuns)(view.targetId, page)
    const previous = page === 1 ? [] : view.runs
    const seen = new Set(previous.map(run => run.id))
    view.runs = previous.concat(result.runs.filter(run => !seen.has(run.id)))
    view.nextPage = result.nextPage
  } catch (error) {
    view.error = error.message
  } finally {
    view.loading = false
    if (workflowView === view && screen === 'workflow') draw()
  }
}

function artifactSize(bytes) {
  if (!Number.isFinite(bytes)) return ''
  const units = ['B', 'KiB', 'MiB', 'GiB']
  let value = bytes
  let i = 0
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024
    i++
  }
  return value.toLocaleString(undefined, { maximumFractionDigits: i ? 1 : 0 }) + ' ' + units[i]
}

function artifactGroup(item, signed) {
  if ((item.kind === 'installer') !== signed) return null
  return !item.expired && (item.kind === 'stage' ? 'deployment' : item.arch)
}

function selectArtifacts(detail, signed) {
  detail.signed = signed
  const groups = new Map()
  for (const item of detail.artifacts) {
    const group = artifactGroup(item, signed)
    if (group) groups.set(group, groups.has(group) ? null : item.id)
  }
  detail.selected = new Map([...groups].filter(([, id]) => id !== null))
}

async function loadArtifacts(view, detail) {
  if (detail.loading) return
  detail.loading = true
  detail.error = ''
  draw()
  try {
    const items = await (view.signed ? api.signedArtifacts : api.workflowArtifacts)(view.targetId, detail.run.id)
    detail.artifacts = items
    const installers = items.some(item => artifactGroup(item, true))
    const updates = items.some(item => artifactGroup(item, false))
    selectArtifacts(detail, view.signed || (installers && (!updates || detail.signed)))
  } catch (error) {
    detail.error = error.message
  } finally {
    detail.loading = false
    if (workflowView === view && view.detail === detail && screen === 'workflow') draw()
  }
}

function artifactRow(item, detail) {
  const group = artifactGroup(item, detail.signed)
  const tag = group ? 'label' : 'div'
  const mark = group ? '<input type="checkbox" data-artifact="' + escape(item.id) + '"' +
    (detail.selected.get(group) === item.id ? ' checked' : '') + (busy || detail.run.conclusion !== 'success' ? ' disabled' : '') + '>' : icon('box')
  const type = item.kind === 'installer' ? (item.arch === 'ios' ? 'Signed iOS installer' : 'Signed Android installer') :
    item.kind === 'stage' ? 'Assembled deployment' : item.arch || 'Additional artifact'
  const description = [type, artifactSize(item.size), item.expired ? 'Expired' : ''].filter(Boolean).join(' · ')
  return '<' + tag + ' class="artifact-row">' + mark + '<span><strong>' + escape(item.name) +
    '</strong><small>' + escape(description) + '</small></span></' + tag + '>'
}

function buildProgress(target) {
  const progress = target.buildProgress
  if (!['Preparing build', 'Preparing signed builds'].includes(target.busy) || !progress) return ''
  if (progress.phase === 'assembling') return '<p class="hint" role="status">Assembling deployment with Pear…</p>'
  const downloaded = Number(progress.downloaded) || 0
  const total = Number(progress.total) || 0
  const bytes = artifactSize(downloaded) + (total > 0 ? ' of ' + artifactSize(total) : '')
  return '<div class="build-progress"><div class="hint">Downloading ' + escape(progress.name) + ' · ' + escape(bytes) +
    '</div><progress aria-label="Download progress for ' + escape(progress.name) + '"' +
    (total > 0 ? ' value="' + Math.min(downloaded, total) + '" max="' + total + '"' : '') + '></progress></div>'
}

function preparePanel(target, detail) {
  const items = detail.artifacts
  if (detail.loading) return '<section class="panel"><h2>Artifacts</h2><p class="info-block hint" role="status">Loading artifacts…</p></section>'
  if (detail.error) return '<section class="panel"><div class="card-head"><h2>Artifacts</h2>' + button('workflow-artifacts', 'Retry') + '</div>' + alertBox(detail.error) + '</section>'
  const signed = detail.signed
  const eligible = items.some(item => artifactGroup(item, signed))
  const mixed = items.some(item => artifactGroup(item, true)) && items.some(item => artifactGroup(item, false))
  const modes = mixed ? '<div class="mobile-release-tabs"><div class="segment" role="group" aria-label="Artifact type">' +
    '<button type="button" data-do="workflow-package-type" data-value="updates" aria-pressed="' + !signed + '">OTA updates</button>' +
    '<button type="button" data-do="workflow-package-type" data-value="installers" aria-pressed="' + signed + '">Signed installers</button></div></div>' : ''
  const version = '<div><label for="build-version">Package version</label><input id="build-version" autocomplete="off" spellcheck="false" placeholder="e.g. 1.2.0" value="' +
    escape(detail.version) + '"></div>'
  return '<section class="panel"><div class="card-head"><h2>Artifacts</h2><span class="title-count" aria-label="Artifact count">' + items.length + '</span></div>' +
    modes + (items.length ? '<div class="artifact-list">' + items.map(item => artifactRow(item, detail)).join('') + '</div>' : '<p class="muted">This run has no artifacts.</p>') +
    (detail.run.conclusion !== 'success' ? '<p class="hint info-block">Preparing a release requires a successful workflow run.</p>' : eligible ? '<div class="prepare-controls">' + (signed || detail.run.version ? '' : version) +
      '<div class="action-row">' + button('workflow-prepare', busy === 'workflow-prepare' ? 'Preparing…' : signed ? 'Prepare installers' : 'Prepare build', {
        primary: true, glyph: 'box', disabled: !detail.selected.size || (!signed && (!state.pear.available || !!target.error)) || !!target.busy || (signed && !!target.signedPublishing)
      }) + (signed ? '' : '<span class="hint">Default <code>dist/' + escape(detail.run.version || '<version>') + '</code></span>') + '</div>' + buildProgress(target) + '</div>' :
      items.length ? '<p class="hint info-block">This run has no available deployment artifacts for this target.</p>' : '') + '</section>'
}

function buildBelongsToRun(record, target, run) {
  return record && record.workflowUrl === target.workflow.url && record.runId === run.id && (!record.attempt || record.attempt === run.attempt)
}

function runPage(target, detail) {
  const run = detail.run
  const summary = [run.version ? 'Version ' + run.version : '', run.attempt > 1 ? 'Attempt ' + run.attempt : '', run.ref, runDate(run)].filter(Boolean).join(' · ')
  if (detail.signed) {
    return '<div class="page-head"><div><h1>Run #' + escape(run.number) + '</h1><p class="description">' + escape(run.title) + '</p>' +
      '<div class="run-summary">' + runStatus(run) + '<span>' + escape(summary) + '</span></div></div></div><div class="stack">' +
      preparePanel(target, detail) + (target.signedPrepared?.workflowUrl === workflowView.url && target.signedPrepared.runId === run.id && target.signedPrepared.attempt === run.attempt ? signedPreparedPanel(target) : '') +
      (target.signedCatalog?.verlink ? '<div>' + button('open-signed', 'View signed builds', { value: target.id }) + '</div>' : '') + '</div>'
  }
  const prepared = buildBelongsToRun(target.preparedBuild, target, run) ? target.preparedBuild : null
  const releases = (target.ciReleases || []).filter(record => buildBelongsToRun(record, target, run))
  return '<div class="page-head"><div><h1>Run #' + escape(run.number) + '</h1><p class="description">' + escape(run.title) + '</p>' +
    '<div class="run-summary">' + runStatus(run) + '<span>' + escape(summary) + '</span></div></div></div>' +
    '<div class="stack">' + preparePanel(target, detail) + (prepared ? preparedPanel(target, prepared) : '') +
    releases.map(record => releaseRecord(target, record)).join('') + '</div>'
}

function channelLabel(channel) {
  if (channel === 'candidate') return 'Multisig source'
  if (channel === 'other') return 'Other channel'
  return Object.hasOwn(channelNames, channel) ? channelNames[channel] : channel
}

function buildChannelRows(update, drive, editable = false) {
  const edit = editable && update?.source === 'manual' ? '<button type="button" class="text-button" data-do="workflow-channel-edit">Change</button>' : ''
  const provenance = update?.source === 'manual' ? 'Provided by you' : 'Detected from build'
  const channel = update?.name ? infoRow('Update channel', '<div class="build-channel-value"><strong>' + escape(channelLabel(update.name)) +
    '</strong><span class="hint">' + provenance + '</span>' + edit + '</div>') : ''
  const link = update?.link || drive
  const manifest = update?.unresolvedPackage ? infoRow('Packaged updater', '<span class="hint">The packaged manifest is missing a usable update link. A channel confirmation records the intended channel.</span>') : ''
  return channel + (link ? infoRow('Build update link', keyRow(link, 'build update link')) : '') + manifest
}

function customChannelError(update, input) {
  const name = input?.trim() || ''
  if (!name) return ''
  const key = name.toLowerCase()
  if (update.blocked?.some(blocked => blocked.toLowerCase() === key)) return 'That channel is configured with a different update drive.'
  if (!/^[a-z][a-z0-9_-]{0,63}$/i.test(name)) return 'Use up to 64 letters, numbers, dashes or underscores, starting with a letter.'
  if (key === 'candidate' || key === 'prototype' || Object.getOwnPropertyNames(Object.prototype).some(prop => prop.toLowerCase() === key)) return 'Choose a different channel name.'
  return ''
}

function chosenBuildChannel(update, selected, custom) {
  if (!update?.choices?.includes(selected)) return null
  if (selected !== 'other') return selected
  if (customChannelError(update, custom)) return null
  const name = custom?.trim()
  if (!name) return 'other'
  return update.choices.find(choice => choice.toLowerCase() === name.toLowerCase()) || name
}

function customChannelField(id, value, update, disabled = false) {
  const error = customChannelError(update, value)
  return '<div class="custom-build-channel"><label for="' + id + '">Channel name (optional)</label><input id="' + id +
    '" autocomplete="off" spellcheck="false" maxlength="64" placeholder="e.g. nightly" aria-describedby="' + id + '-error" aria-invalid="' + !!error +
    '" value="' + escape(value || '') + '"' + (disabled ? ' disabled' : '') + '><small class="warning" id="' + id + '-error" role="status">' + escape(error) + '</small></div>'
}

function validateChannelField(input, update, button, enabled) {
  const error = customChannelError(update, input.value)
  input.setAttribute('aria-invalid', String(!!error))
  document.getElementById(input.id + '-error').textContent = error
  if (button) button.disabled = !!error || !enabled
}

function buildChannelPicker(update, draft, disabled) {
  const choices = update?.choices || []
  if (!choices.length) return '<p class="hint info-block">Refresh the workspace to check this build’s update channel.</p>'
  const selected = choices.includes(draft?.name) ? draft.name : ''
  const suggestion = update.suggested ? 'Build information suggests ' + escape(channelLabel(update.suggested)) + '. ' : ''
  return '<div class="info-block build-channel-picker"><label for="build-update-channel">Which update channel was this build made for?</label>' +
    '<div class="stage-controls"><select id="build-update-channel" aria-describedby="build-channel-help"' + (disabled ? ' disabled' : '') + '>' +
    selectOption('', 'Choose a channel', selected) + choices.map(name => selectOption(name, channelLabel(name), selected)).join('') + '</select>' +
    (selected === 'other' ? customChannelField('build-custom-channel', draft?.customName, update, disabled) : '') +
    button('workflow-channel-save', 'Confirm channel', { disabled: disabled || !chosenBuildChannel(update, selected, draft?.customName) }) +
    (update.source === 'manual' ? button('workflow-channel-cancel', 'Cancel') : '') + '</div>' +
    '<p class="hint candidate-help" id="build-channel-help">' + suggestion + 'Grocer records your choice for this build. The binaries keep their packaged update settings.</p></div>'
}

function signingWarning(production, updateDrive) {
  return production && updateDrive && updateDrive !== production ? alertBox('This build checks a different drive for updates than the signing policy targets. Confirm the intended production drive before requesting signatures.', 'page-feedback') : ''
}

function defaultStageChannel(update, destinations) {
  if (update?.name === 'production') return 'candidate'
  if (Object.hasOwn(destinations, update?.name) && (!update.drive || destinations[update.name] === update.drive)) return update.name
  const match = Object.keys(destinations).find(name => destinations[name] === update?.drive)
  return match || (Object.keys(destinations).length ? '' : 'candidate')
}

function preparedPanel(target, prepared) {
  const destinations = target.stageChannels || {}
  const channels = Object.keys(destinations)
  const update = prepared.updateChannel
  const draft = buildChannelDraft?.targetId === target.id && buildChannelDraft.buildId === prepared.id ? buildChannelDraft : null
  const choosing = !update?.name || (update.source === 'manual' && !!draft)
  const stagedCandidate = target.ciReleases?.some(record => record.channel === 'candidate' && record.preparedId === prepared.id)
  const resumeCandidate = target.ciCandidate?.preparedId === prepared.id
  const channel = stageChoice?.targetId === target.id && stageChoice.id === prepared.id && (channels.includes(stageChoice.channel) || stageChoice.channel === 'candidate') ?
    stageChoice.channel : defaultStageChannel(update, destinations)
  const select = '<label for="stage-channel">Stage destination</label><select id="stage-channel"' + (busy || choosing ? ' disabled' : '') + '>' +
    (!channel ? '<option value="" selected disabled>Choose a destination</option>' : '') +
    channels.concat('candidate').map(name => '<option value="' + escape(name) + '"' + (channel === name ? ' selected' : '') + '>' +
      escape(name === 'candidate' ? 'Source drive for multisig' : channelLabel(name)) + '</option>').join('') + '</select>'
  const candidate = channel === 'candidate'
  const production = candidate && prepared.signing?.production
  const candidateLabel = stagedCandidate ? 'Drive staged' : resumeCandidate ? 'Resume stage & seed' : 'Stage & seed new drive'
  return '<section class="panel"><div class="card-head"><h2>Prepared build</h2><span class="hint">' +
    escape((prepared.platforms || []).join(' · ')) + '</span></div><dl class="info-table">' +
    infoRow('Version ' + prepared.version, '<code>' + escape(prepared.path) + '</code>') + buildChannelRows(update, update?.drive, !choosing) +
    (production ? infoRow('Signing policy drive', keyRow(production, 'signing policy drive')) : '') + '</dl>' +
    signingWarning(production, update?.drive) + (choosing ? buildChannelPicker(update, draft, !!busy || !!target.busy) : '') +
    '<div class="info-block"><div class="stage-controls"><div>' + select + '</div>' +
    button(candidate ? 'workflow-candidate' : 'workflow-preview', candidate ? candidateLabel : 'Preview stage', {
      primary: true, glyph: candidate ? 'radio' : 'branch', value: prepared.id, disabled: choosing || !channel || !state.pear.available || !!target.error || !!target.busy || (candidate && stagedCandidate)
    }) + '</div>' + (candidate && !stagedCandidate ? '<p class="hint candidate-help">Stages the build on a dedicated source drive and starts its seeder on this device.</p>' : '') + '</div></section>'
}

function releaseRecord(target, record) {
  const seed = record.seed || { status: 'stopped' }
  const drive = record.updateChannel ? record.updateChannel.drive : record.updateDrive
  const production = record.channel === 'candidate' && record.production
  const warning = signingWarning(production, drive)
  return '<article class="panel"><div class="card-head"><h2>' + escape(channelLabel(record.channel)) + '</h2>' +
    '<span class="hint">Version ' + escape(record.version) + '</span></div>' +
    alertBox(record.conflict ? 'Another writer changed this drive during staging. Verify the pinned revision before distributing this build.' : '', 'page-feedback') + '<dl class="info-table">' +
    infoRow('Source drive', keyRow(record.link, 'source drive')) +
    infoRow('Pinned revision', record.verlink ? keyRow(record.verlink, 'pinned revision') : '<span class="hint">Awaiting stage</span>') +
    buildChannelRows(record.updateChannel, drive) + (production ? infoRow('Signing policy drive', keyRow(production, 'signing policy drive')) : '') + '</dl>' + warning +
    (record.channel === 'candidate' && !warning ? '<p class="hint candidate-help">For an existing production release, provision against its current revision first. Paste the pinned signing source into New request in the matching PearPen room.</p>' : '') +
    '<div class="info-block pick-row">' + seedStatus({ seed }) +
    seedControl(target, record) + '</div>' + alertBox(seed.error) + '</article>'
}

function releasesPage(target) {
  const releases = target.ciReleases || []
  return '<div class="page-head"><h1>Build releases</h1></div><div class="stack">' +
    (target.preparedBuild ? preparedPanel(target, target.preparedBuild) : '') + releases.map(record => releaseRecord(target, record)).join('') +
    (!releases.length && !target.preparedBuild ? '<p class="muted">No builds prepared yet.</p>' : '') + '</div>'
}

async function saveWorkflow(remove = false) {
  const draft = modal
  if (!draft || draft.type !== 'workflow-edit') return
  await run(remove ? 'workflow-remove' : 'workflow-save', async () => {
    await (draft.signed ? api.setSignedWorkflow : api.setWorkflow)(draft.targetId, remove ? null : draft.url.trim())
    await syncState()
    if (modal === draft) closeDialog()
    if (workflowView?.targetId === draft.targetId && !workflowMatches(findTarget())) workflowView = null
    showMessage(remove ? 'Workflow removed' : 'Workflow saved')
  })
}

async function handleWorkflowAction(action, value, target) {
  if (!target) return
  if (action === 'workflow-channel-edit' || action === 'workflow-channel-cancel') {
    const build = target.preparedBuild
    if (build?.updateChannel?.source !== 'manual') return
    const saved = build.updateChannel.name
    const listed = saved === 'other' || Object.hasOwn(channelNames, saved) || Object.hasOwn(target.stageChannels || {}, saved) || build.updateChannel.suggested === saved
    buildChannelDraft = action === 'workflow-channel-edit' ? { targetId: target.id, buildId: build.id, name: listed ? saved : 'other', customName: listed ? '' : saved } : null
    draw()
    document.querySelector(buildChannelDraft ? '#build-update-channel' : '[data-do="workflow-channel-edit"]')?.focus()
    return
  }
  const signed = screen === 'signed' || (screen === 'workflow' && workflowView?.signed)
  const workflow = signed ? target.signedWorkflow : target.workflow
  if (action === 'workflow-edit') return openDialog('workflow-edit', { signed, targetId: target.id, original: workflow?.url, url: workflow?.url || '' })
  if (action === 'workflow-remove') return saveWorkflow(true)
  if (action === 'workflow-releases') return navigate('releases', selectedApp, target.id)
  if (action === 'workflow-runs' && workflow) {
    const cached = workflowMatches(target) && workflowView.signed === signed
    if (!cached) workflowView = { signed, targetId: target.id, url: workflow.url, runs: [], nextPage: 1, loading: false, error: '' }
    workflowView.detail = null
    navigate('workflow', selectedApp, target.id)
    if (!cached) await loadRuns(workflowView, 1)
    return
  }
  const view = workflowMatches(target) && screen === 'workflow' ? workflowView : null
  const detail = view?.detail
  if (action === 'workflow-refresh' && view) return loadRuns(view, 1)
  if (action === 'workflow-more' && view?.nextPage) return loadRuns(view, view.nextPage)
  if (action === 'workflow-run' && view) {
    const source = view.runs.find(run => run.id === Number(value))
    if (!source) return
    view.detail = { run: source, signed: view.signed, artifacts: [], version: source.version || '', selected: new Map(), error: '', loading: false }
    pageError = ''
    main.focus({ preventScroll: true })
    window.scrollTo(0, 0)
    return loadArtifacts(view, view.detail)
  }
  if (action === 'workflow-artifacts' && detail) return loadArtifacts(view, detail)
  if (action === 'workflow-package-type' && detail) {
    selectArtifacts(detail, value === 'installers')
    draw()
    return
  }
  const origin = modal
  await run(action, async () => {
    if (action === 'workflow-prepare' && detail) {
      if (detail.signed) {
        await api.prepareSigned(target.id, detail.run.id, [...detail.selected.values()], view.url)
        await syncState()
        if (selectedTarget === target.id && workflowView === view && screen === 'workflow') navigate('signed', selectedApp, target.id)
        showMessage('Signed builds prepared')
        return
      }
      const version = detail.version.trim()
      if (!version) throw new Error('Enter the package version for this build.')
      await api.prepareBuild(target.id, detail.run.id, [...detail.selected.values()], version)
      showMessage('Build prepared')
    } else if (action === 'workflow-channel-save') {
      const build = target.preparedBuild
      const choice = buildChannelDraft
      const name = chosenBuildChannel(build?.updateChannel, choice?.name, choice?.customName)
      if (!choice || choice.targetId !== target.id || choice.buildId !== build?.id || !name) {
        throw new Error('Choose an update channel for the current build.')
      }
      await api.setBuildChannel(target.id, build.id, name)
      buildChannelDraft = null
      if (stageChoice?.targetId === target.id && stageChoice.id === build.id) stageChoice = null
      showMessage('Build update channel confirmed')
    } else if (action === 'workflow-preview' || action === 'workflow-candidate') {
      if (target.preparedBuild?.id !== value) throw new Error('The prepared build changed. Select the current build to continue.')
      if (!target.preparedBuild.updateChannel?.name) throw new Error('Confirm the update channel used for this build.')
      const channel = document.querySelector('#stage-channel')?.value
      if (action === 'workflow-preview') {
        if (!Object.hasOwn(target.stageChannels || {}, channel)) throw new Error('Select a configured stage destination.')
        const preview = await api.previewBuild(target.id, value, channel)
        if (selectedTarget === target.id && !modal && (screen === 'releases' || (detail && workflowView?.detail === detail && screen === 'workflow'))) {
          openDialog('workflow-preview', { targetId: target.id, channelName: channelLabel(channel), preview })
        }
        return
      }
      if (channel !== 'candidate') return
      await api.stageAndSeedCandidate(target.id, value)
      showMessage('Source drive staged')
    } else if (action === 'workflow-stage' && origin?.type === 'workflow-preview') {
      return submitStage(origin)
    }
    await syncState()
  })
}

document.addEventListener('input', event => {
  if (event.target.id === 'workflow-url' && modal?.type === 'workflow-edit') modal.url = event.target.value
  if (event.target.id === 'build-version' && workflowView?.detail) workflowView.detail.version = event.target.value
  if (event.target.id === 'build-custom-channel' && buildChannelDraft) {
    const target = findTarget()
    if (!target || buildChannelDraft.buildId !== target.preparedBuild?.id) return
    buildChannelDraft.customName = event.target.value
    validateChannelField(event.target, target.preparedBuild.updateChannel, main.querySelector('[data-do="workflow-channel-save"]'), !busy && !target.busy)
  }
})

document.addEventListener('change', event => {
  if (event.target.id === 'build-update-channel') {
    const target = findTarget()
    if (!target?.preparedBuild) return
    buildChannelDraft = { targetId: target.id, buildId: target.preparedBuild.id, name: event.target.value }
    draw()
    document.querySelector('#build-update-channel')?.focus()
    return
  }
  if (event.target.id === 'stage-channel') {
    const target = findTarget()
    stageChoice = { targetId: target.id, id: target.preparedBuild.id, channel: event.target.value }
    draw()
    document.querySelector('#stage-channel')?.focus()
  }
  if (!event.target.dataset.artifact || !workflowView?.detail) return
  const detail = workflowView.detail
  const item = detail.artifacts.find(artifact => artifact.id === Number(event.target.dataset.artifact))
  const group = item && artifactGroup(item, detail.signed)
  if (!group) return
  if (event.target.checked) detail.selected.set(group, item.id)
  else detail.selected.delete(group)
  draw()
  document.querySelector('[data-artifact="' + item.id + '"]')?.focus()
})

document.addEventListener('submit', event => {
  if (event.target.id !== 'workflow-form') return
  event.preventDefault()
  saveWorkflow()
})
