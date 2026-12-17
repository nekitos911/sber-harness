// The window has no native title bar, so the page draws the buttons itself. This preload is the only channel it has:
// window actions and a request to choose a folder through the main process.
const { contextBridge, ipcRenderer } = require('electron');

const maximized = () => {
  let value = false;
  try {
    value = ipcRenderer.sendSync('desktop:maximized') === true;
  } catch {}
  return value;
};

contextBridge.exposeInMainWorld('harnessDesktop', {
  platform: process.platform,
  maximizable: process.platform !== 'darwin', // macOS keeps its own traffic lights at the left
  closable: process.platform !== 'darwin',
  maximized: maximized(),
  minimize: () => ipcRenderer.send('desktop:minimize'),
  toggleMaximize: () => ipcRenderer.send('desktop:toggle-maximize'),
  close: () => ipcRenderer.send('desktop:close'),
  newWindow: () => ipcRenderer.invoke('desktop:new-window'),
  preferences: (patch) => ipcRenderer.invoke('desktop:preferences', patch),
  keepAwake: (mode) => ipcRenderer.invoke('desktop:keep-awake', mode),
  onKeepAwake: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('desktop:keep-awake-changed', listener);
    return () => ipcRenderer.removeListener('desktop:keep-awake-changed', listener);
  },
  runtimeMode: () => ipcRenderer.invoke('desktop:runtime-mode'),
  resourceMetrics: accounted => ipcRenderer.invoke('desktop:resource-metrics', accounted),
  cancelDrain: () => ipcRenderer.invoke('desktop:cancel-drain'),
  onClosePrompt: callback => {
    const listener = (_event, prompt) => callback(prompt);
    ipcRenderer.on('desktop:close-prompt', listener);
    return () => ipcRenderer.removeListener('desktop:close-prompt', listener);
  },
  closeResponse: (id, action, remember = false) => ipcRenderer.invoke('desktop:close-response', { id, action, remember }),
  onDestination: (callback) => {
    const read = () => ipcRenderer.invoke('desktop:destination').then(target => { if (target) callback(target); }).catch(() => {});
    ipcRenderer.on('desktop:navigate', read);
    read();
    return () => ipcRenderer.removeListener('desktop:navigate', read);
  },
  pickFolder: (initial) => ipcRenderer.invoke('desktop:pick-folder', initial),
  // a double click on the title bar maximises the window, as a system one does
  doubleClick: () => ipcRenderer.send('desktop:double-click'),
  // the shell says when the window became maximised, so the button shows the right icon
  onMaximized: (fn) => {
    const listener = (_event, value) => fn(Boolean(value));
    ipcRenderer.on('desktop:maximized-changed', listener);
    return () => ipcRenderer.removeListener('desktop:maximized-changed', listener);
  },
});
