const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("pidevDesktop", {
  isDesktop: true,
  pickFolder: () => ipcRenderer.invoke("pick-folder"),
  openPath: (filePath) => ipcRenderer.invoke("open-path", filePath),
});
