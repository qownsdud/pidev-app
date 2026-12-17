import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function getHomeDir(): string {
  try {
    return fs.realpathSync(os.homedir());
  } catch {
    return os.homedir();
  }
}

export function enrichProcessPath(): void {
  const home = getHomeDir();
  const isWin = process.platform === "win32";
  const sep = isWin ? ";" : ":";
  const extras = isWin
    ? [
        path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "pidev", "bin"),
        path.join(home, ".local", "bin"),
        path.join(home, ".gemini", "bin"),
      ]
    : [
        path.join(home, ".local", "bin"),
        path.join(home, ".gemini", "bin"),
        path.join(home, ".cargo", "bin"),
      ];

  const cur = (process.env.PATH || (isWin ? "" : "/usr/local/bin:/usr/bin:/bin"))
    .split(sep)
    .filter(Boolean);
  for (const dir of extras.reverse()) {
    if (!cur.includes(dir)) {
      cur.unshift(dir);
    }
  }
  process.env.PATH = cur.join(sep);
}

export function isUnsafeRootOrHome(targetDir: string): boolean {
  let resolved: string;
  try {
    resolved = fs.realpathSync(path.resolve(targetDir));
  } catch {
    resolved = path.resolve(targetDir);
  }

  const home = getHomeDir();
  const parsed = path.parse(resolved);
  if (resolved === parsed.root) return true;
  if (resolved === home) return true;

  if (process.platform !== "win32") {
    if (resolved === "/home" || resolved === "/tmp") return true;
  } else {
    const usersRoot = path.dirname(home);
    if (resolved.toLowerCase() === usersRoot.toLowerCase()) return true;
    if (resolved.toLowerCase() === os.tmpdir().toLowerCase()) return true;
  }
  return false;
}

export interface PidevPaths {
  home: string;
  localBin: string;
  geminiBin: string;
  openHarnessCfg: string;
  openHarnessCache: string;
  emptyWorkspace: string;
  pidevDataDir: string;
  serenaDir: string;
  serenaConfigYml: string;
  serenaProjectsDir: string;
  serenaSafeScript: string;
  workspaceStoreFile: string;
}

export function getPaths(): PidevPaths {
  const home = getHomeDir();
  const isWin = process.platform === "win32";
  const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const localBin = isWin
    ? path.join(localAppData, "pidev", "bin")
    : path.join(home, ".local", "bin");
  const geminiBin = path.join(home, ".gemini", "bin");
  const openHarnessCfg = path.join(home, ".config", "open-harness");
  const openHarnessCache = path.join(home, ".cache", "open-harness");
  const pidevDataDir = isWin
    ? path.join(localAppData, "pidev")
    : process.platform === "darwin"
      ? path.join(home, "Library", "Application Support", "pidev")
      : path.join(home, ".local", "share", "pidev");

  const serenaDir = path.join(home, ".serena");

  return {
    home,
    localBin,
    geminiBin,
    openHarnessCfg,
    openHarnessCache,
    emptyWorkspace: path.join(openHarnessCache, "empty-workspace"),
    pidevDataDir,
    serenaDir,
    serenaConfigYml: path.join(serenaDir, "serena_config.yml"),
    serenaProjectsDir: path.join(serenaDir, "projects"),
    serenaSafeScript: path.join(openHarnessCfg, "serena-safe-mcp.mjs"),
    workspaceStoreFile: path.join(openHarnessCfg, "pidev-workspace.json"),
  };
}

export function findExecutable(name: string, extraCandidates: string[] = []): string | null {
  const isWin = process.platform === "win32";
  const paths = getPaths();
  const exts = isWin ? [".exe", ".cmd", ".bat", ""] : [""];
  const sep = isWin ? ";" : ":";
  const pathDirs = [
    paths.localBin,
    paths.geminiBin,
    path.join(paths.home, ".cargo", "bin"),
    ...(process.env.PATH || "").split(sep).filter(Boolean),
  ];

  for (const cand of extraCandidates) {
    if (cand && fs.existsSync(cand)) return cand;
  }
  for (const dir of pathDirs) {
    for (const ext of exts) {
      const full = path.join(dir, `${name}${ext}`);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          return full;
        }
      } catch {
        // ignore
      }
    }
  }
  return null;
}
