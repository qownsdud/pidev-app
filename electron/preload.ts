import { contextBridge, ipcRenderer, webUtils } from "electron";

const desktopApi = {
  isDesktop: true,
  pickFolder: (): Promise<string | null> => ipcRenderer.invoke("pick-folder"),
  pickFiles: (): Promise<string[]> => ipcRenderer.invoke("pick-files"),
  openPath: (filePath: string): Promise<string> => ipcRenderer.invoke("open-path", filePath),
  openExternal: (url: string): Promise<string> => ipcRenderer.invoke("open-external", url),
  copyClipboard: (text: string): Promise<boolean> => ipcRenderer.invoke("copy-clipboard", text),
  notifyCompletion: (payload: {
    title?: string;
    body?: string;
    conversationId?: string;
    hostId?: string;
    force?: boolean;
  }): Promise<{ shown: boolean; reason?: string }> =>
    ipcRenderer.invoke("notify-completion", payload),
  onNotificationClick: (
    cb: (payload: { conversationId?: string; hostId?: string }) => void
  ): (() => void) => {
    const listener = (
      _ev: Electron.IpcRendererEvent,
      payload: { conversationId?: string; hostId?: string }
    ) => {
      cb(payload || {});
    };
    ipcRenderer.on("notification-clicked", listener);
    return () => {
      ipcRenderer.removeListener("notification-clicked", listener);
    };
  },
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
