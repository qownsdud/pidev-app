import { contextBridge, ipcRenderer, webUtils } from "electron";

const desktopApi = {
  isDesktop: true,
  pickFolder: (): Promise<string | null> => ipcRenderer.invoke("pick-folder"),
  pickFiles: (): Promise<string[]> => ipcRenderer.invoke("pick-files"),
  openPath: (filePath: string): Promise<string> => ipcRenderer.invoke("open-path", filePath),
  openExternal: (url: string): Promise<string> => ipcRenderer.invoke("open-external", url),
  copyClipboard: (text: string): Promise<boolean> => ipcRenderer.invoke("copy-clipboard", text),
  getFilePath: (file: File): string => {
    try {
      if (webUtils && typeof webUtils.getPathForFile === "function") {
        return webUtils.getPathForFile(file) || "";
      }
      return ((file as unknown as { path?: string }) && (file as unknown as { path?: string }).path) || "";
    } catch {
      return "";
    }
  },
};

contextBridge.exposeInMainWorld("pidevDesktop", desktopApi);
