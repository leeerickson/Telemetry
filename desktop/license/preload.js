// Bridge for the registration window: only these calls reach the main process.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('silm', {
  status: () => ipcRenderer.invoke('silm:status'),
  activate: (email, code) => ipcRenderer.invoke('silm:activate', email, code),
  deactivate: () => ipcRenderer.invoke('silm:deactivate'),
  request: (name, email, message) => ipcRenderer.invoke('silm:request', name, email, message),
  resend: (email) => ipcRenderer.invoke('silm:resend', email),
  paste: () => ipcRenderer.invoke('silm:paste'),
  openPage: () => ipcRenderer.invoke('silm:openPage'),
  close: (result) => ipcRenderer.send('silm:close', result),
});
