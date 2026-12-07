'use strict'

const { contextBridge, ipcRenderer } = require('electron')

const invoke = name => async (...args) => {
  const result = await ipcRenderer.invoke('grocer:' + name, ...args)
  if (!result.ok) throw new Error(result.error)
  return result.value
}

contextBridge.exposeInMainWorld('grocer', {
  getState: invoke('getState'),
  installDesktopApp: invoke('installDesktopApp'),
  refresh: invoke('refresh'),
  choosePear: invoke('choosePear'),
  pickProject: invoke('pickProject'),
  addApp: invoke('addApp'),
  removeApp: invoke('removeApp'),
  attachTarget: invoke('attachTarget'),
  signers: invoke('signers'),
  signerSetup: invoke('signerSetup'),
  openSignerSetup: invoke('openSignerSetup'),
  saveChannels: invoke('saveChannels'),
  createDrive: invoke('createDrive'),
  inspect: invoke('inspect'),
  setSignedGateway: invoke('setSignedGateway'),
  setSignedWorkflow: invoke('setSignedWorkflow'),
  signedRuns: invoke('signedRuns'),
  signedArtifacts: invoke('signedArtifacts'),
  prepareSigned: invoke('prepareSigned'),
  stageSigned: invoke('stageSigned'),
  seedSigned: invoke('seedSigned'),
  setWorkflow: invoke('setWorkflow'),
  workflowRuns: invoke('workflowRuns'),
  workflowArtifacts: invoke('workflowArtifacts'),
  prepareBuild: invoke('prepareBuild'),
  setBuildChannel: invoke('setBuildChannel'),
  previewBuild: invoke('previewBuild'),
  stageBuild: invoke('stageBuild'),
  stageAndSeedCandidate: invoke('stageAndSeedCandidate'),
  seedBuild: invoke('seedBuild'),
  stopBuildSeed: invoke('stopBuildSeed'),
  pickArtifact: invoke('pickArtifact'),
  previewStage: invoke('previewStage'),
  stage: invoke('stage'),
  startSeed: invoke('startSeed'),
  stopSeed: invoke('stopSeed'),
  subscribe(fn) {
    if (typeof fn !== 'function') throw new Error('A state listener is required.')
    const listener = (_event, state) => fn(state)
    ipcRenderer.on('grocer:state', listener)
    return () => ipcRenderer.removeListener('grocer:state', listener)
  }
})
