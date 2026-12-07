'use strict'

const fs = process.versions.electron ? require('original-fs') : require('node:fs')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')
const { GitHubActions, parseWorkflow } = require('./github-actions')
const { planBuild, prepareBuild, treeDigest, inspectBuildEvidence } = require('./ci-build')
const { loadChannels, buildDrive } = require('./channels')
const { updateLink } = require('./build-evidence')
const { resolveBuildChannel, requireBuildChannel } = require('./build-channel')
const { installerArtifact } = require('./signed-builds')

class WorkflowBuilds {
  constructor(workspace, validate, readProject) {
    this.workspace = workspace
    this.validate = validate
    this.readProject = readProject
    this.github = new GitHubActions()
    this.progress = new Map()
    this.downloads = new Set()
  }

  setWorkflow(id, url) {
    return this.workspace.job(id, 'Saving workflow', async target => {
      const workflow = url === null ? null : parseWorkflow(url)
      if (workflow?.url !== target.workflow?.url) {
        await this.workspace.updateWorkflow(target, { workflow, preparedBuild: null })
      }
      return workflow
    })
  }

  workflow(target) {
    if (!target.workflow) throw new Error('Add a GitHub Actions workflow to this target first.')
    return parseWorkflow(target.workflow.url)
  }

  workflowRuns(id, page = 1) {
    return this.github.runs(this.workflow(this.workspace.target(id)), page)
  }

  async workflowArtifacts(id, runId) {
    const target = this.workspace.target(id), workflow = this.workflow(target)
    const artifacts = await this.github.artifacts(workflow, runId)
    const inputs = new Map(planBuild(artifacts, target.platform).map(input => [input.id, input]))
    return artifacts.map(artifact => inputs.get(artifact.id) || (target.platform === 'mobile' ? installerArtifact(artifact) : artifact))
  }

  prepareBuild(id, runId, artifactIds, version) {
    return this.workspace.job(id, 'Preparing build', async target => {
      const workflow = this.workflow(target)
      const run = await this.github.run(workflow, runId)
      if (run.status !== 'completed' || run.conclusion !== 'success') throw new Error('Choose a successful workflow run to prepare a release.')
      const allArtifacts = await this.github.artifacts(workflow, runId)
      const available = planBuild(allArtifacts, target.platform)
      if (!Array.isArray(artifactIds) || !artifactIds.length) throw new Error('Select at least one build artifact.')
      const ids = artifactIds.map(String).sort()
      const chosen = available.filter(item => ids.includes(String(item.id)) && !item.expired)
      if (chosen.length !== ids.length) throw new Error('A selected artifact is unavailable for this run. Refresh its builds.')
      if (run.version && version && run.version !== version) throw new Error('Use the version recorded by this workflow run.')
      const { channels } = await loadChannels(target.path)
      const previous = target.preparedBuild
      if (previous?.workflowUrl === workflow.url && previous.runId === run.id && previous.attempt === run.attempt &&
          previous.version === (run.version || version) && previous.projectRevision === channels.revision &&
          JSON.stringify(previous.artifactIds) === JSON.stringify(ids) &&
          await treeDigest(previous.path).catch(() => null) === previous.digest) {
        return this.view(target, await this.restoreEvidence(target, previous, run))
      }
      if (this.workspace.closing) throw new Error('Grocer is closing.')
      const controller = new AbortController()
      this.downloads.add(controller)
      const progress = (name, downloaded, total) => {
        const previous = this.progress.get(id)
        const time = Date.now()
        if (previous?.name === name && downloaded !== total && previous.time + 900 > time) return
        this.progress.set(id, { name, downloaded, total, time })
        this.workspace.notify()
      }
      const result = await prepareBuild({
        target, version: run.version || version, runId: run.id, artifacts: chosen, allArtifacts,
        workflow: workflow.url, sha: run.sha, attempt: run.attempt, pear: this.workspace.pear, validate: this.validate,
        onAssemble: () => { this.progress.set(id, { phase: 'assembling' }); this.workspace.notify() },
        download: async (artifact, destination) => {
          progress(artifact.name, 0, artifact.size)
          const downloaded = await this.github.download(workflow, run.id, artifact, path.dirname(destination),
            (bytes, total) => progress(artifact.name, bytes, total), run.attempt, controller.signal)
          if (downloaded !== destination) await fs.promises.rename(downloaded, destination)
        }
      }).finally(() => { this.downloads.delete(controller); this.progress.delete(id) })
      const key = [workflow.url, String(run.id), run.attempt, ids, result.digest]
      const prepared = { ...result, id: createHash('sha256').update(JSON.stringify(key)).digest('hex'),
        runId: run.id, attempt: run.attempt, workflowUrl: workflow.url, artifactIds: ids, projectRevision: channels.revision,
        workflowChannel: run.workflowChannel || null, signing: await this.signingInfo(result.path, result.buildEvidence?.link) }
      await this.workspace.clearPreview(id)
      this.workspace.patchTarget(id, { preparedBuild: prepared })
      return this.view(target, prepared)
    })
  }

  prepared(target, preparedId) {
    const build = target.preparedBuild
    if (!build || build.id !== preparedId || build.workflowUrl !== target.workflow?.url) throw new Error('Prepare the selected workflow build first.')
    return build
  }

  async signingInfo(dir, link) {
    const { policy } = await this.readProject(dir, this.workspace.pear)
    return { production: policy?.derivedLink || null, updateDrive: buildDrive(link) }
  }

  resolveChannel(target, evidence, confirmation, hint) {
    const meta = this.workspace.metadata.get(target.id)
    const configured = { ...meta?.stageChannels, dev: meta?.channels?.dev || target.devLink,
      provision: meta?.channels?.provision, production: meta?.channels?.production || meta?.policy?.derivedLink }
    return resolveBuildChannel(evidence, configured, confirmation, hint)
  }

  view(target, build) {
    const updateChannel = this.resolveChannel(target, build.buildEvidence, target.buildChannelConfirmations?.[build.id], build.workflowChannel)
    return { ...build, updateChannel, signing: { ...build.signing, updateDrive: updateChannel.drive } }
  }

  async restoreEvidence(target, build, run) {
    let evidence = build.buildEvidence
    if (evidence && (!run || evidence.complete || evidence.unresolvedPackage)) return build
    if (!evidence) {
      if (await treeDigest(build.path) !== build.digest) throw new Error('The deployment folder has changed. Prepare this build again.')
      evidence = await inspectBuildEvidence(build.path, target.platform)
    }
    if (!evidence.complete && !evidence.unresolvedPackage && !run && target.workflow?.url === build.workflowUrl) {
      try { run = await this.github.run(this.workflow(target), build.runId) } catch {}
    }
    const sameRun = run && run.attempt === build.attempt && run.version === build.version && run.id === build.runId
    if (!evidence.complete && !evidence.unresolvedPackage && sameRun) {
      const source = run.sourceDrives?.[target.platform] || run.sourceDrives?.any
      if (source && evidence.link && updateLink(evidence.link) !== updateLink(source)) {
        throw new Error('The packaged update drive differs from the archived CI metadata. Prepare this build again.')
      }
      if (source) evidence = { ...evidence, link: source, source: 'CI release metadata', complete: true }
    }
    const restored = { ...build, buildEvidence: evidence, workflowChannel: sameRun ? run.workflowChannel || null : build.workflowChannel || null }
    this.workspace.patchTarget(target.id, { preparedBuild: restored })
    return restored
  }

  setBuildChannel(id, preparedId, name) {
    return this.workspace.job(id, 'Confirming build channel', async target => {
      const build = await this.restoreEvidence(target, this.prepared(target, preparedId))
      await this.workspace.refreshMetadata(target)
      const updateChannel = this.resolveChannel(target, build.buildEvidence, name, build.workflowChannel)
      if (updateChannel.source === 'artifact') throw new Error('The update channel was already identified from this build.')
      if (updateChannel.source !== 'manual') throw new Error('Select a channel compatible with the recorded update drive.')
      await this.workspace.clearPreview(id)
      this.workspace.patchTarget(id, { buildChannelConfirmations: { ...target.buildChannelConfirmations, [build.id]: updateChannel.name } })
      return this.view(this.workspace.target(id), build)
    })
  }

  async verifySnapshot(target, snapshot, release) {
    const prepared = this.prepared(target, release.preparedId)
    if (!prepared.digest || await treeDigest(snapshot) !== prepared.digest) {
      throw new Error('The deployment folder has changed since preparation. Prepare the build again before staging.')
    }
    if (release.channel === 'candidate') {
      const policy = prepared.signing || await this.signingInfo(snapshot, release.updateChannel.drive)
      Object.assign(release, { production: policy.production, updateDrive: release.updateChannel.drive })
    }
  }

  async checkDestination(target, release, link) {
    const prepared = this.prepared(target, release.preparedId)
    await this.workspace.refreshMetadata(target)
    if (release.channel === 'candidate') {
      if (target.ciCandidate?.preparedId !== release.preparedId || target.ciCandidate.link !== link) throw new Error('Prepare the candidate again.')
    } else {
      const channels = this.workspace.stageChannels(target)
      if (!Object.hasOwn(channels, release.channel) || channels[release.channel] !== link) {
        throw new Error('This channel has changed. Select a current writable channel.')
      }
    }
    const current = requireBuildChannel(this.view(target, prepared).updateChannel)
    if (current.name !== release.updateChannel.name || current.drive !== release.updateChannel.drive) {
      throw new Error('The build channel changed. Preview the build again.')
    }
    await this.workspace.pear.assertWritable(link)
  }

  release(target, build, channel) {
    return { id: randomUUID(), preparedId: build.id, runId: build.runId, attempt: build.attempt,
      workflowUrl: build.workflowUrl, artifactIds: build.artifactIds, digest: build.digest, channel,
      updateChannel: requireBuildChannel(this.view(target, build).updateChannel) }
  }

  previewBuild(id, preparedId, channel) {
    return this.workspace.job(id, 'Previewing stage', async target => {
      const build = await this.restoreEvidence(target, this.prepared(target, preparedId))
      if (channel === 'candidate') throw new Error('Use the multisig candidate action to stage a fresh drive.')
      await this.workspace.refreshMetadata(target)
      const channels = this.workspace.stageChannels(target)
      if (!Object.hasOwn(channels, channel)) throw new Error('Select a configured development or release channel.')
      const link = channels[channel]
      const release = this.release(target, build, channel)
      await this.workspace.pear.assertWritable(link)
      return this.workspace.previewInput(target, build.path, link, release)
    })
  }

  stageBuild(id, previewId) {
    return this.workspace.job(id, 'Staging', target => this.workspace.publishPreview(target, previewId, true))
  }

  async stageAndSeedCandidate(id, preparedId) {
    const ws = this.workspace
    await ws.reconcile(id)
    return ws.job(id, 'Staging candidate', async target => {
      const build = this.prepared(target, preparedId)
      let receipt = target.ciReleases?.find(r => r.preparedId === preparedId && r.channel === 'candidate')
      if (!receipt) {
        const prepared = await this.restoreEvidence(target, build)
        target = ws.target(id)
        await ws.refreshMetadata(target)
        const release = this.release(target, prepared, 'candidate')
        let link = target.ciCandidate?.preparedId === preparedId && target.ciCandidate.link
        if (!link) {
          link = await ws.touchDrive()
          ws.patchTarget(id, { ciCandidate: { preparedId, link } })
          target = ws.target(id)
        }
        const preview = await ws.previewInput(target, build.path, link, release)
        receipt = await ws.publishPreview(target, preview.id, true)
      }
      ws.startDriveSeed(receipt.link)
      return receipt
    })
  }

  releaseLink(id, releaseId) {
    const release = this.workspace.target(id).ciReleases?.find(r => r.id === releaseId)
    if (!release) throw new Error('Select a staged workflow build.')
    return release.link
  }

  seedBuild(id, releaseId) { return this.workspace.startDriveSeed(this.releaseLink(id, releaseId)) }
  stopBuildSeed(id, releaseId) { return this.workspace.stopDriveSeed(this.releaseLink(id, releaseId)) }
}

module.exports = { WorkflowBuilds }
