'use strict'

const { app, BrowserWindow, dialog, ipcMain, nativeTheme } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { Workspace } = require('./workspace')
const { signerSetup, openSignerSetup } = require('./signer-terminal')

const page = path.join(__dirname, '..', 'renderer', 'index.html')
const icon = path.join(__dirname, '..', 'assets', 'grocer.png')
let window, workspace, ready, closing = false, closed = false

function openWindow() {
  if (window && !window.isDestroyed()) {
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
    return
  }
  window = new BrowserWindow({
    title: 'Grocer', width: 1280, height: 830, minWidth: 720, minHeight: 520,
    backgroundColor: '#151715', autoHideMenuBar: true, show: false, icon,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false }
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', event => event.preventDefault())
  window.once('ready-to-show', () => window?.show())
  window.once('closed', () => { window = null })
  window.loadFile(page).catch(err => dialog.showErrorBox('Grocer could not open the workspace', err.message))
}

async function pick(title, properties, defaultPath) {
  const result = await dialog.showOpenDialog(window, { title, properties, defaultPath })
  return result.canceled ? null : result.filePaths[0]
}

function register() {
  const actions = {
    getState: () => workspace.getState(),
    installDesktopApp: link => workspace.installDesktopApp(link),
    refresh: () => workspace.refresh(),
    async choosePear() {
      const file = await pick('Locate the Pear executable', ['openFile'], workspace.pear.status.path || undefined)
      return file ? workspace.setPear(file) : null
    },
    async pickProject() {
      const dir = await pick('Choose a project folder', ['openDirectory'])
      return dir ? workspace.selectProject(dir) : null
    },
    async pickArtifact(id) {
      const target = workspace.target(id)
      const dir = await pick('Choose the assembled deployment folder', ['openDirectory'], target.latest?.artifactPath || target.path)
      return dir ? workspace.selectArtifact(id, dir) : null
    },
    addApp: input => workspace.addApp(input),
    removeApp: id => workspace.removeApp(id),
    attachTarget: (id, platform, dir) => workspace.attachTarget(id, platform, dir),
    signers: () => workspace.signers(),
    signerSetup: async () => signerSetup(workspace.pear.status.path, await workspace.signers()),
    openSignerSetup: async () => openSignerSetup(workspace.pear.status.path, await workspace.signers()),
    saveChannels: (id, input) => workspace.saveChannels(id, input),
    createDrive: (id, options) => workspace.createDrive(id, options),
    inspect: id => workspace.inspect(id),
    setSignedGateway: (...args) => workspace.signed.setGateway(...args),
    setSignedWorkflow: (...args) => workspace.signed.setWorkflow(...args),
    signedRuns: (...args) => workspace.signed.runs(...args),
    signedArtifacts: (...args) => workspace.signed.artifacts(...args),
    prepareSigned: (...args) => workspace.signed.prepare(...args),
    stageSigned: (...args) => workspace.signed.stage(...args),
    seedSigned: (...args) => workspace.signed.seed(...args),
    setWorkflow: (...args) => workspace.builds.setWorkflow(...args),
    workflowRuns: (...args) => workspace.builds.workflowRuns(...args),
    workflowArtifacts: (...args) => workspace.builds.workflowArtifacts(...args),
    prepareBuild: (...args) => workspace.builds.prepareBuild(...args),
    setBuildChannel: (...args) => workspace.builds.setBuildChannel(...args),
    previewBuild: (...args) => workspace.builds.previewBuild(...args),
    stageBuild: (...args) => workspace.builds.stageBuild(...args),
    stageAndSeedCandidate: (...args) => workspace.builds.stageAndSeedCandidate(...args),
    seedBuild: (...args) => workspace.builds.seedBuild(...args),
    stopBuildSeed: (...args) => workspace.builds.stopBuildSeed(...args),
    previewStage: (id, dir) => workspace.previewStage(id, dir),
    stage: (id, preview, confirmedChannel) => workspace.stage(id, preview, confirmedChannel),
    startSeed: id => workspace.startSeed(id),
    stopSeed: id => workspace.stopSeed(id)
  }
  for (const [name, action] of Object.entries(actions)) {
    ipcMain.handle('grocer:' + name, async (event, ...args) => {
      try {
        if (closing || event.sender !== window?.webContents || event.senderFrame !== event.sender.mainFrame ||
            event.senderFrame.url.split(/[?#]/)[0] !== pathToFileURL(page).href) throw new Error('This window cannot access the workspace.')
        await ready
        return { ok: true, value: await action(...args) }
      } catch (err) { return { ok: false, error: err.message } }
    })
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => { if (app.isReady() && !closing) openWindow() })
  app.whenReady().then(() => {
    nativeTheme.themeSource = 'dark'
    if (!app.isPackaged && app.dock && fs.existsSync(icon)) app.dock.setIcon(icon)
    workspace = new Workspace(app.getPath('userData'))
    workspace.on('state', state => { if (window && !window.isDestroyed()) window.webContents.send('grocer:state', state) })
    ready = workspace.init()
    ready.catch(err => dialog.showErrorBox('Could not read the Grocer workspace', err.message))
    register()
    openWindow()
    app.on('activate', () => { if (!closing) openWindow() })
  }).catch(err => { dialog.showErrorBox('Could not start Grocer', err.message); app.quit() })
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
  app.on('before-quit', event => {
    if (!workspace || closed) return
    event.preventDefault()
    if (closing) return
    closing = true
    workspace.close().catch(err => console.error(err.message)).finally(() => { closed = true; app.quit() })
  })
}
