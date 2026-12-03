// UI process: the window, file/folder pickers and opening folders. Nothing heavy runs here.
// The download engine (WebTorrent, stats, graphs) lives in engine.js, in an Electron utility
// process, so clicks are never stuck behind piece picking or peer handshakes.
import { app, BrowserWindow, ipcMain, dialog, shell, utilityProcess } from 'electron'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

let win
let engine = null
let quitting = false
let nextId = 1
const pending = new Map() // call id -> { resolve, reject }

function send (channel, data) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, data)
}

// ---------- engine process ----------

function startEngine () {
  engine = utilityProcess.fork(path.join(__dirname, 'engine.js'), [], {
    serviceName: 'Torrent engine',
    env: { ...process.env, TORRENT_DATA_DIR: app.getPath('userData') }
  })
  engine.on('message', m => {
    if (m?.type === 'reply') {
      const p = pending.get(m.id)
      if (!p) return
      pending.delete(m.id)
      if (m.error !== undefined) p.reject(new Error(m.error))
      else p.resolve(m.result)
    } else if (m?.type === 'event') {
      send(m.channel, m.data)
    }
  })
  engine.on('exit', code => {
    for (const p of pending.values()) p.reject(new Error('The download engine stopped'))
    pending.clear()
    engine = null
    if (quitting) return
    send('error', `The download engine stopped unexpectedly (exit code ${code}). Restarting it; downloads resume on their own.`)
    setTimeout(() => { if (!quitting) startEngine() }, 1000)
  })
}

function callEngine (method, args) {
  return new Promise((resolve, reject) => {
    if (!engine) return reject(new Error('The download engine is not running'))
    const id = nextId++
    pending.set(id, { resolve, reject })
    engine.postMessage({ type: 'call', id, method, args })
  })
}

// Ask the engine to save resume data and close connections; kill it if it takes too long.
function stopEngine () {
  quitting = true
  return new Promise(resolve => {
    if (!engine) return resolve()
    const e = engine
    const timer = setTimeout(() => { try { e.kill() } catch {} resolve() }, 10_000)
    e.once('exit', () => { clearTimeout(timer); resolve() })
    e.postMessage({ type: 'shutdown' })
  })
}

// ---------- window / ipc ----------

// Everything the window asks for is answered by the engine, except what needs the UI process.
const ENGINE_CALLS = ['get-settings', 'set-settings', 'add', 'add-trackers', 'remove-tracker', 'stop', 'start',
  'remove', 'set-expanded', 'set-strategy', 'select-file', 'copy-magnet']
for (const name of ENGINE_CALLS) ipcMain.handle(name, (_e, ...args) => callEngine(name, args))

ipcMain.handle('pick-folder', async () => {
  const res = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] })
  return res.canceled ? null : res.filePaths[0]
})

ipcMain.handle('pick-torrent-files', async () => {
  const res = await dialog.showOpenDialog(win, {
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Torrent files', extensions: ['torrent'] }]
  })
  return res.canceled ? [] : res.filePaths
})

ipcMain.handle('open-folder', async (_e, infoHash) => {
  const dir = await callEngine('open-folder', [infoHash])
  if (dir) shell.openPath(dir)
})

function createWindow () {
  win = new BrowserWindow({
    width: 1100,
    height: 800,
    minWidth: 700,
    minHeight: 500,
    title: 'Torrent',
    backgroundColor: '#16181c',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })
  win.loadFile(path.join(__dirname, 'index.html'))
  win.webContents.on('will-navigate', e => e.preventDefault())
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
}

// Only one copy may run: two would download into the same files at once.
if (!app.requestSingleInstanceLock()) app.exit(0)
app.on('second-instance', () => {
  if (!win) return
  if (win.isMinimized()) win.restore()
  win.focus()
})

app.whenReady().then(() => {
  startEngine()
  createWindow()
})

app.on('window-all-closed', () => {
  stopEngine().then(() => app.quit())
})
