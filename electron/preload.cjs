const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("pidevDesktop", {
  isDesktop: true,
  pickFolder: () => ipcRenderer.invoke("pick-folder"),
  pickFiles: () => ipcRenderer.invoke("pick-files"),
  openPath: (filePath) => ipcRenderer.invoke("open-path", filePath),
  openExternal: (url) => ipcRenderer.invoke("open-external", url),
  getFilePath: (file) => {
    try {
      if (webUtils && typeof webUtils.getPathForFile === "function") {
        return webUtils.getPathForFile(file) || "";
      }
      return (file && file.path) || "";
    } catch {
      return "";
    }
  },
});
