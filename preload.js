// プリロード
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('spriteAPI', {
  getDir: () => ipcRenderer.invoke('sprites:get-dir'),
  listCached: (nos) => ipcRenderer.invoke('sprites:list-cached', nos),
  download: (nos) => ipcRenderer.send('sprites:download', nos),
  onProgress: (cb) => ipcRenderer.on('sprites:progress', (_, d) => cb(d)),
  onDone: (cb) => ipcRenderer.on('sprites:done', (_, d) => cb(d)),
});

contextBridge.exposeInMainWorld('captureAPI', {
  getSources: () => ipcRenderer.invoke('capture:get-sources'),
});

contextBridge.exposeInMainWorld('geminiAPI', {
  analyze: (dataUrl) => ipcRenderer.invoke('gemini:analyze', dataUrl),
});
