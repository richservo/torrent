const { contextBridge, ipcRenderer, webUtils } = require('electron')

contextBridge.exposeInMainWorld('api', {
  addTrackers: (h, text) => ipcRenderer.invoke('add-trackers', h, text),
  removeTracker: (h, url) => ipcRenderer.invoke('remove-tracker', h, url),
  pickTorrentFiles:() => ipcRenderer.invoke('pick-torrent-files'),
  pathForFile: file => webUtils.getPathForFile(file), // real path of a dropped file
  getSettings: () => ipcRenderer.invoke('get-settings'),
  setSettings: s => ipcRenderer.invoke('set-settings', s),
  pickFolder: () => ipcRenderer.invoke('pick-folder'),
  add: (magnet, folder, opts) => ipcRenderer.invoke('add', { magnet, folder, opts }),
  stop: h => ipcRenderer.invoke('stop', h),
  start: h => ipcRenderer.invoke('start', h),
  remove: h => ipcRenderer.invoke('remove', h),
  openFolder: h => ipcRenderer.invoke('open-folder', h),
  copyMagnet: h => ipcRenderer.invoke('copy-magnet', h),
  setExpanded: list => ipcRenderer.invoke('set-expanded', list),
  setStrategy: (h, s) => ipcRenderer.invoke('set-strategy', h, s),
  selectFile: (h, i, sel) => ipcRenderer.invoke('select-file', h, i, sel),
  onUpdate: cb => ipcRenderer.on('update', (_e, d) => cb(d)),
  onDone: cb => ipcRenderer.on('done', (_e, d) => cb(d)),
  onError: cb => ipcRenderer.on('error', (_e, d) => cb(d))
})
