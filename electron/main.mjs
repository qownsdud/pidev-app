import { app, BrowserWindow, dialog, ipcMain, shell } from "electron";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { startUiServer } from "../src/ui-server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Match StartupWMClass=pidev in pidev.desktop so Ubuntu Dock shows the pidev icon (not unknown gear)
app.setName("pidev");
if (process.platform === "linux" && typeof app.setDesktopName === "function") {
  app.setDesktopName("pidev.desktop");
}

// Ensure user-local binaries (~/.local/bin) are in PATH when launched from GUI desktop launcher
if (process.platform !== "win32") {
  const localBin = path.join(os.homedir(), ".local", "bin");
  const curPath = process.env.PATH || "/usr/local/bin:/usr/bin:/bin";
  if (!curPath.split(":").includes(localBin)) {
    process.env.PATH = `${localBin}:${curPath}`;
  }
}

let mainWindow = null;
let uiServer = null;

app.whenReady().then(async () => {
  const started = await startUiServer({ port: 0 });
  uiServer = started.server;

  ipcMain.handle("pick-folder", async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      properties: ["openDirectory"],
      title: "작업할 프로젝트 폴더 선택",
    });
    if (res.canceled || !res.filePaths.length) return null;
    return res.filePaths[0];
  });

  ipcMain.handle("pick-files", async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      properties: ["openFile", "multiSelections"],
      title: "첨부할 파일 선택",
    });
    if (res.canceled || !res.filePaths.length) return [];
    return res.filePaths;
  });

  ipcMain.handle("open-path", async (_, filePath) => {
    if (!filePath) return "empty path";
    return await shell.openPath(String(filePath));
  });

  ipcMain.handle("open-external", async (_, rawUrl) => {
    const u = String(rawUrl || "").trim();
    if (!/^https?:\/\//i.test(u)) return "invalid url";
    await shell.openExternal(u);
    return "";
  });

  mainWindow = new BrowserWindow({
    width: 1240,
    height: 820,
    minWidth: 880,
    minHeight: 600,
    title: "pidev",
    icon: path.join(__dirname, "..", "assets", "icon.png"),
    backgroundColor: "#f8f9fc",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // Allow websites to preview inside the right viewer iframe by stripping framing restrictions on subFrames only
  mainWindow.webContents.session.webRequest.onHeadersReceived(
    { urls: ["http://*/*", "https://*/*"] },
    (details, callback) => {
      if (details.resourceType !== "subFrame") {
        callback({ responseHeaders: details.responseHeaders });
        return;
      }
      const headers = { ...(details.responseHeaders || {}) };
      for (const key of Object.keys(headers)) {
        const lower = key.toLowerCase();
        if (lower === "x-frame-options" || lower === "frame-options") {
          delete headers[key];
        } else if (lower === "content-security-policy") {
          headers[key] = headers[key].map((val) =>
            String(val).replace(/frame-ancestors[^;]*(;|$)/gi, "")
          );
        }
      }
      callback({ responseHeaders: headers });
    }
  );

  // Open popups / target=_blank links in the OS default browser instead of spawning Electron windows
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url);
    }
    return { action: "deny" };
  });

  mainWindow.setMenuBarVisibility(false);
  await mainWindow.loadURL(started.url);
});

app.on("window-all-closed", () => {
  if (uiServer) {
    try {
      uiServer.close();
    } catch {}
  }
  app.quit();
});
