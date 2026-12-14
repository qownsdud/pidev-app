import os from "node:os";
import path from "node:path";
import fs from "node:fs";

export function getHomeDir() {
  return fs.realpathSync(os.homedir());
}

export function isUnsafeRootOrHome(targetDir) {
  let resolved;
  try {
    resolved = fs.realpathSync(path.resolve(targetDir));
  } catch {
    resolved = path.resolve(targetDir);
  }

  const home = getHomeDir();
  const parsed = path.parse(resolved);
  if (resolved === parsed.root) return true; // "/" on POSIX, "C:\" on Windows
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

export function getPaths() {
  const home = getHomeDir();
  const isWin = process.platform === "win32";
  const localBin = isWin
    ? path.join(home, "AppData", "Local", "pidev", "bin")
    : path.join(home, ".local", "bin");
  const openHarnessCfg = path.join(home, ".config", "open-harness");
  const openHarnessCache = path.join(home, ".cache", "open-harness");
  const pidevDir = path.join(home, ".pidev");
  const attachmentsDir = path.join(pidevDir, "attachments");
  const piAgentDir = path.join(home, ".pi", "agent");
  const serenaDir = path.join(home, ".serena");

  return {
    home,
    localBin,
    openHarnessCfg,
    openHarnessCache,
    pidevDir,
    attachmentsDir,
    emptyWorkspace: path.join(openHarnessCache, "empty-workspace"),
    piAgentDir,
    piMcpJson: path.join(piAgentDir, "mcp.json"),
    piAuthJson: path.join(piAgentDir, "auth.json"),
    piAgentsMd: path.join(piAgentDir, "AGENTS.md"),
    piRtkExt: path.join(piAgentDir, "extensions", "rtk.ts"),
    serenaDir,
    serenaConfigYml: path.join(serenaDir, "serena_config.yml"),
    serenaProjectsDir: path.join(serenaDir, "projects"),
  };
}
