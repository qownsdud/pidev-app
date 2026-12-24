import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BrowserWindow, Notification, app, clipboard, dialog, ipcMain, safeStorage, screen, shell } from "electron";
import { startCompatUiServer } from "./compat/uiCompatServer.ts";
import { getOrCreateDaemonPairingToken } from "./daemon/pidevdServer.ts";
import { configureSecretCipher } from "./daemon/secretStore.ts";
import { enrichProcessPath, getPaths } from "./shared/paths.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

enrichProcessPath();

// Match StartupWMClass=pidev in pidev.desktop so Ubuntu Dock shows the pidev icon
app.setName("pidev");
if (process.platform === "win32") {
  app.setAppUserModelId("dev.pidev.desktop");
}
if (
  process.platform === "linux" &&
  typeof (app as unknown as { setDesktopName?: (n: string) => void }).setDesktopName ===
    "function"
) {
  (app as unknown as { setDesktopName: (n: string) => void }).setDesktopName("pidev.desktop");
}

function isGoogleAuthOrigin(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    const h = u.hostname.toLowerCase();
    return h === "accounts.google.com" || h === "gemini.google.com";
  } catch {
    return false;
  }
}

let mainWindow: BrowserWindow | null = null;
let shutdownCompatServer: (() => Promise<void>) | null = null;
const activeNotifications = new Set<Notification>();

app.whenReady().then(async () => {
  configureSecretCipher({
    isAvailable: () => safeStorage.isEncryptionAvailable(),
    encrypt: (plainText: string) => safeStorage.encryptString(plainText),
    decrypt: (encrypted: Buffer) => safeStorage.decryptString(encrypted),
  });

  // Listen on LAN/Tailscale too so other PCs signed in with the same GitHub account can attach.
  // Remote requests must present the pairing token; this machine's own window is exempt.
  const started = await startCompatUiServer({
    port: 0,
    bindHost: "0.0.0.0",
    authToken: getOrCreateDaemonPairingToken(),
    loopbackBypassAuth: true,
    checkpointsDir: path.join(getPaths().pidevDataDir, "checkpoints"),
    fallbackCheckpointsDirs: [path.join(app.getPath("userData"), "checkpoints")],
  });
  shutdownCompatServer = started.shutdown;

  ipcMain.handle("pick-folder", async () => {
    if (!mainWindow) return null;
    const res = await dialog.showOpenDialog(mainWindow, {
      properties: ["openDirectory"],
      title: "작업할 프로젝트 폴더 선택",
    });
    if (res.canceled || !res.filePaths.length) return null;
    return res.filePaths[0];
  });

  ipcMain.handle("pick-files", async () => {
    if (!mainWindow) return [];
    const res = await dialog.showOpenDialog(mainWindow, {
      properties: ["openFile", "multiSelections"],
      title: "첨부할 파일 선택",
    });
    if (res.canceled || !res.filePaths.length) return [];
    return res.filePaths;
  });

  ipcMain.handle("open-path", async (_ev, filePath: string) => {
    if (!filePath) return "empty path";
    return shell.openPath(String(filePath));
  });

  ipcMain.handle("open-external", async (_ev, rawUrl: string) => {
    const u = String(rawUrl || "").trim();
    if (!/^https?:\/\//i.test(u)) return "invalid url";
    await shell.openExternal(u);
    return "";
  });

  ipcMain.handle("copy-clipboard", (_ev, text: string) => {
    clipboard.writeText(String(text ?? ""));
    return true;
  });

  ipcMain.handle(
    "notify-completion",
    (
      _ev,
      rawPayload?: {
        title?: string;
        body?: string;
        conversationId?: string;
        hostId?: string;
        force?: boolean;
      }
    ) => {
      if (!mainWindow || mainWindow.isDestroyed()) {
        return { shown: false, reason: "no-window" };
      }
      const isForeground =
        mainWindow.isFocused() && mainWindow.isVisible() && !mainWindow.isMinimized();
      if (isForeground && !rawPayload?.force) {
        return { shown: false, reason: "focused" };
      }
      const title =
        String(rawPayload?.title || "pidev — 작업 완료")
          .trim()
          .slice(0, 100) || "pidev — 작업 완료";
      const body =
        String(rawPayload?.body || "작업이 완료되었습니다.")
          .trim()
          .slice(0, 200) || "작업이 완료되었습니다.";
      const conversationId = rawPayload?.conversationId
        ? String(rawPayload.conversationId)
        : undefined;
      const hostId = rawPayload?.hostId ? String(rawPayload.hostId) : undefined;
      const iconPath = path.join(__dirname, "..", "assets", "icon.png");

      if (Notification.isSupported()) {
        const notif = new Notification({
          title,
          body,
          icon: iconPath,
          silent: false,
          urgency: "normal",
        });
        activeNotifications.add(notif);
        const cleanup = () => activeNotifications.delete(notif);
        notif.once("close", cleanup);
        notif.once("failed", cleanup);
        notif.once("click", () => {
          cleanup();
          if (!mainWindow || mainWindow.isDestroyed()) return;
          if (mainWindow.isMinimized()) mainWindow.restore();
          mainWindow.show();
          mainWindow.focus();
          mainWindow.webContents.send("notification-clicked", {
            conversationId,
            hostId,
          });
        });
        notif.show();
      } else if (process.platform === "linux") {
        execFile("notify-send", ["-a", "pidev", "-i", iconPath, title, body], () => {});
      }

      try {
        mainWindow.flashFrame(true);
      } catch {}

      return { shown: true };
    }
  );

  const workArea = screen.getPrimaryDisplay().workAreaSize;
  const initialWidth = Math.min(Math.round(1240 * 1.2), workArea.width);

  mainWindow = new BrowserWindow({
    width: initialWidth,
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
      webviewTag: false,
    },
  });

  // Allow non-auth documentation/localhost websites to preview inside right viewer iframe (subFrame only)
  mainWindow.webContents.session.webRequest.onHeadersReceived(
    { urls: ["http://*/*", "https://*/*"] },
    (details, callback) => {
      if (details.resourceType !== "subFrame" || isGoogleAuthOrigin(details.url)) {
        callback({ responseHeaders: details.responseHeaders });
        return;
      }
      const headers = { ...(details.responseHeaders || {}) };
      for (const key of Object.keys(headers)) {
        const lower = key.toLowerCase();
        if (lower === "x-frame-options" || lower === "frame-options") {
          delete headers[key];
        } else if (lower === "content-security-policy" && Array.isArray(headers[key])) {
          headers[key] = headers[key].map((val) =>
            String(val).replace(/frame-ancestors[^;]*(;|$)/gi, "")
          );
        }
      }
      callback({ responseHeaders: headers });
    }
  );

  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (!url.startsWith(started.url)) {
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) {
        void shell.openExternal(url);
      }
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  mainWindow.on("focus", () => {
    try {
      mainWindow?.flashFrame(false);
    } catch {}
  });

  mainWindow.setMenuBarVisibility(false);
  await mainWindow.loadURL(started.url);
});

let isQuitting = false;

app.on("before-quit", (event) => {
  if (!isQuitting && shutdownCompatServer) {
    isQuitting = true;
    event.preventDefault();
    const fn = shutdownCompatServer;
    shutdownCompatServer = null;
    void fn().finally(() => app.quit());
  }
});

app.on("window-all-closed", () => {
  app.quit();
});
