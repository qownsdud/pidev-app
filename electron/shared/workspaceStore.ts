import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type {
  DirEntry,
  EolStyle,
  FileReadResult,
  FileWriteResult,
  ProjectEntry,
  ShotRecord,
  WorkspaceIndexEntry,
  WorkspaceSettings,
} from "../../src/types/pidevBridge.ts";
import { getPaths, isUnsafeRootOrHome } from "./paths.ts";

export const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "dist-electron",
  "release",
  "build",
  "install",
  "log",
  "__pycache__",
  ".venv",
  "venv",
  ".serena",
  ".next",
  "target",
  "coverage",
]);

export const NON_TEXT_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".ico",
  ".avif",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".tgz",
  ".xz",
  ".7z",
  ".rar",
  ".mp3",
  ".wav",
  ".ogg",
  ".m4a",
  ".flac",
  ".mp4",
  ".webm",
  ".mov",
  ".mkv",
  ".wasm",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".bin",
  ".dat",
  ".sqlite",
  ".db",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".pyc",
  ".class",
  ".o",
  ".a",
  ".asar",
]);

export const DEFAULT_SETTINGS: WorkspaceSettings = {
  applyMode: "auto",
  autoCapture: true,
  autoOpenBrowser: true,
  verifyCommand: "",
  verifyEnabled: true,
  verifyTimeoutSec: 45,
  tier1AutoRepair: false,
  tier2AutoReload: false,
  neuralMergeModel: "Osmosis/Osmosis-Apply-1.7B",
  tier1RepairModel: "qwen2.5-coder:7b",
  ollamaBaseUrl: "http://127.0.0.1:11434",
  customRepairEndpoint: "",
  customRepairApiKey: "",
  customRepairApiModel: "",
  centralSerena: true,
  autoAuditAfterImplement: false,
  theme: "dark",
  fontStyle: "modern",
};

interface PersistedStore {
  projects: ProjectEntry[];
  activeWorkspaceRoot: string | null;
  settings: WorkspaceSettings;
  verifyCommandByWorkspace: Record<string, string>;
  shotsByWorkspace: Record<string, ShotRecord[]>;
}

export function isTextCandidatePath(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  if (NON_TEXT_EXTS.has(ext)) return false;
  return true;
}

export function detectBufferEol(buf: Buffer | string): EolStyle {
  const text = typeof buf === "string" ? buf : buf.toString("utf8");
  const crlfIdx = text.indexOf("\r\n");
  if (crlfIdx !== -1) return "CRLF";
  return "LF";
}

export function isBinaryBuffer(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 4096));
  return sample.includes(0);
}

export function assertInsideWorkspace(
  workspaceRoot: string,
  relPath: string
): { realRoot: string; fullPath: string; normalizedRel: string } {
  if (!workspaceRoot || !fs.existsSync(workspaceRoot)) {
    throw new Error(`워크스페이스 루트가 존재하지 않습니다: ${workspaceRoot}`);
  }
  if (path.isAbsolute(relPath)) {
    throw new Error(`절대 경로는 허용되지 않습니다: ${relPath}`);
  }
  const cleaned = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (cleaned.split("/").includes("..")) {
    throw new Error(`경로 이탈(..)이 감지되어 차단되었습니다: ${relPath}`);
  }
  const realRoot = fs.realpathSync(workspaceRoot);
  const fullPath = path.resolve(realRoot, cleaned || ".");
  if (fullPath !== realRoot && !fullPath.startsWith(realRoot + path.sep)) {
    throw new Error(`워크스페이스 외부 경로 접근이 차단되었습니다: ${relPath}`);
  }

  // If target or parent already exists as symlink pointing outside realRoot, block it
  let probe = fullPath;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (fs.existsSync(probe)) {
    const realProbe = fs.realpathSync(probe);
    if (realProbe !== realRoot && !realProbe.startsWith(realRoot + path.sep)) {
      throw new Error(`심볼릭 링크를 통한 워크스페이스 외부 접근이 차단되었습니다: ${relPath}`);
    }
  }

  const normalizedRel = path.relative(realRoot, fullPath).replace(/\\/g, "/");
  return { realRoot, fullPath, normalizedRel };
}

export class WorkspaceStore {
  private readonly storePath: string;
  private data: PersistedStore;

  constructor(customStorePath?: string) {
    const paths = getPaths();
    this.storePath = customStorePath || paths.workspaceStoreFile;
    this.data = this.loadFromDisk();
  }

  private loadFromDisk(): PersistedStore {
    try {
      if (fs.existsSync(this.storePath)) {
        const raw = JSON.parse(fs.readFileSync(this.storePath, "utf8")) as Partial<PersistedStore>;
        const projects = Array.isArray(raw.projects)
          ? raw.projects
              .filter((p) => p && typeof p.path === "string" && fs.existsSync(p.path))
              .map((p) => ({
                id: p.id || crypto.randomUUID(),
                name: p.name || path.basename(p.path),
                path: p.path,
                expanded: p.expanded ?? true,
                createdAt: p.createdAt || Date.now(),
              }))
          : [];
        const settings: WorkspaceSettings = {
          ...DEFAULT_SETTINGS,
          ...(raw.settings || {}),
        };
        const active =
          raw.activeWorkspaceRoot && fs.existsSync(raw.activeWorkspaceRoot)
            ? raw.activeWorkspaceRoot
            : projects[0]?.path || null;
        return {
          projects,
          activeWorkspaceRoot: active,
          settings,
          verifyCommandByWorkspace: raw.verifyCommandByWorkspace || {},
          shotsByWorkspace: raw.shotsByWorkspace || {},
        };
      }
    } catch {
      // fallback to clean store
    }
    return {
      projects: [],
      activeWorkspaceRoot: null,
      settings: { ...DEFAULT_SETTINGS },
      verifyCommandByWorkspace: {},
      shotsByWorkspace: {},
    };
  }

  save(): void {
    fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
    fs.writeFileSync(this.storePath, JSON.stringify(this.data, null, 2) + "\n", "utf8");
  }

  getProjects(): ProjectEntry[] {
    return this.data.projects;
  }

  getActiveWorkspaceRoot(): string | null {
    return this.data.activeWorkspaceRoot;
  }

  setActiveWorkspaceRoot(workspaceRoot: string | null): string | null {
    if (!workspaceRoot) {
      this.data.activeWorkspaceRoot = null;
      this.save();
      return null;
    }
    const resolved = fs.realpathSync(path.resolve(workspaceRoot));
    this.assertAllowedWorkspace(resolved);
    this.data.activeWorkspaceRoot = resolved;
    this.save();
    return resolved;
  }

  assertAllowedWorkspace(targetDir: string): string {
    const resolved = fs.realpathSync(path.resolve(targetDir));
    for (const proj of this.data.projects) {
      try {
        const projReal = fs.realpathSync(proj.path);
        if (resolved === projReal || resolved.startsWith(projReal + path.sep)) {
          return resolved;
        }
      } catch {
        // ignore missing project
      }
    }
    throw new Error(`등록되지 않은 프로젝트 경로입니다: ${targetDir}`);
  }

  addProject(dirPath: string): ProjectEntry {
    const resolved = fs.realpathSync(path.resolve(dirPath));
    if (!fs.statSync(resolved).isDirectory()) {
      throw new Error("선택한 경로가 디렉터리가 아닙니다.");
    }
    if (isUnsafeRootOrHome(resolved)) {
      throw new Error(`루트/홈 디렉터리(${resolved})는 프로젝트로 추가할 수 없습니다.`);
    }
    const existing = this.data.projects.find((p) => p.path === resolved);
    if (existing) {
      this.data.activeWorkspaceRoot = existing.path;
      this.save();
      return existing;
    }
    const proj: ProjectEntry = {
      id: crypto.randomUUID(),
      name: path.basename(resolved),
      path: resolved,
      expanded: true,
      createdAt: Date.now(),
    };
    this.data.projects.unshift(proj);
    this.data.activeWorkspaceRoot = proj.path;
    this.save();
    return proj;
  }

  removeProject(projectId: string): void {
    const target = this.data.projects.find((p) => p.id === projectId);
    this.data.projects = this.data.projects.filter((p) => p.id !== projectId);
    if (target && this.data.activeWorkspaceRoot === target.path) {
      this.data.activeWorkspaceRoot = this.data.projects[0]?.path || null;
    }
    this.save();
  }

  getSettings(workspaceRoot?: string | null): WorkspaceSettings {
    const root = workspaceRoot || this.data.activeWorkspaceRoot;
    const wsCmd = root ? this.data.verifyCommandByWorkspace[root] : undefined;
    return {
      ...this.data.settings,
      verifyCommand: wsCmd !== undefined ? wsCmd : this.data.settings.verifyCommand,
    };
  }

  updateSettings(patch: Partial<WorkspaceSettings>, workspaceRoot?: string | null): WorkspaceSettings {
    const root = workspaceRoot || this.data.activeWorkspaceRoot;
    if (patch.verifyCommand !== undefined && root) {
      this.data.verifyCommandByWorkspace[root] = patch.verifyCommand;
    }
    this.data.settings = {
      ...this.data.settings,
      ...patch,
    };
    this.save();
    return this.getSettings(root);
  }

  getShots(workspaceRoot: string | null): ShotRecord[] {
    if (!workspaceRoot) return [];
    return this.data.shotsByWorkspace[workspaceRoot] || [];
  }

  upsertShot(shot: ShotRecord): void {
    const list = this.data.shotsByWorkspace[shot.workspaceRoot] || [];
    const idx = list.findIndex((s) => s.shotId === shot.shotId);
    if (idx >= 0) {
      list[idx] = shot;
    } else {
      list.unshift(shot);
    }
    this.data.shotsByWorkspace[shot.workspaceRoot] = list.slice(0, 30);
    this.save();
  }
}

export function listWorkspaceDir(workspaceRoot: string, relDir = ""): DirEntry[] {
  const { realRoot, fullPath } = assertInsideWorkspace(workspaceRoot, relDir);
  const entries = fs.readdirSync(fullPath, { withFileTypes: true });
  const items: DirEntry[] = [];

  for (const ent of entries) {
    if (ent.name === ".git") continue;
    if (ent.isDirectory() && IGNORED_DIRS.has(ent.name)) continue;
    const itemFull = path.join(fullPath, ent.name);
    let st: fs.Stats;
    try {
      st = fs.statSync(itemFull);
    } catch {
      continue;
    }
    const rel = path.relative(realRoot, itemFull).replace(/\\/g, "/");
    const isDir = st.isDirectory();
    items.push({
      name: ent.name,
      relPath: rel,
      fullPath: itemFull,
      isDir,
      isTextCandidate: !isDir && isTextCandidatePath(itemFull) && st.size <= 2 * 1024 * 1024,
      size: isDir ? 0 : st.size,
    });
  }

  items.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return items;
}

const fileIndexCache = new Map<
  string,
  {
    maxDepth: number;
    maxFiles: number;
    expiresAt: number;
    result: { root: string; files: WorkspaceIndexEntry[]; truncated: boolean };
  }
>();

export function invalidateWorkspaceIndexCache(workspaceRoot?: string): void {
  if (!workspaceRoot) {
    fileIndexCache.clear();
    return;
  }
  try {
    const real = fs.realpathSync(workspaceRoot);
    fileIndexCache.delete(real);
  } catch {
    fileIndexCache.clear();
  }
}

export function indexWorkspaceFiles(
  workspaceRoot: string,
  { maxDepth = 7, maxFiles = 4000 } = {}
): { root: string; files: WorkspaceIndexEntry[]; truncated: boolean } {
  const realRoot = fs.realpathSync(workspaceRoot);
  const now = Date.now();
  const cached = fileIndexCache.get(realRoot);
  if (
    cached &&
    cached.expiresAt > now &&
    cached.maxDepth >= maxDepth &&
    cached.maxFiles >= maxFiles
  ) {
    if (cached.result.files.length <= maxFiles) {
      return cached.result;
    }
    return {
      root: realRoot,
      files: cached.result.files.slice(0, maxFiles),
      truncated: true,
    };
  }
  const files: WorkspaceIndexEntry[] = [];
  let truncated = false;

  function walk(dir: string, depth: number): void {
    if (files.length >= maxFiles) {
      truncated = true;
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const ent of entries) {
      if (files.length >= maxFiles) {
        truncated = true;
        return;
      }
      const full = path.join(dir, ent.name);
      if (ent.name === ".git") continue;
      if (ent.isDirectory()) {
        if (IGNORED_DIRS.has(ent.name)) continue;
        if (depth < maxDepth) walk(full, depth + 1);
      } else if (ent.isFile()) {
        let size = 0;
        try {
          size = fs.statSync(full).size;
        } catch {
          continue;
        }
        const rel = path.relative(realRoot, full).replace(/\\/g, "/");
        files.push({
          relPath: rel,
          fullPath: full,
          name: ent.name,
          isTextCandidate: isTextCandidatePath(full) && size <= 2 * 1024 * 1024,
          size,
        });
      }
    }
  }

  walk(realRoot, 0);
  const result = { root: realRoot, files, truncated };
  fileIndexCache.set(realRoot, {
    maxDepth,
    maxFiles,
    expiresAt: Date.now() + 8_000,
    result,
  });
  return result;
}

export function readWorkspaceFile(workspaceRoot: string, relPath: string): FileReadResult {
  const { fullPath, normalizedRel } = assertInsideWorkspace(workspaceRoot, relPath);
  const stat = fs.statSync(fullPath);
  if (!stat.isFile()) {
    throw new Error(`파일이 아닙니다: ${relPath}`);
  }
  const ext = path.extname(fullPath).toLowerCase();
  const fileUrl = pathToFileURL(fullPath).href;
  const maxBytes = 1024 * 1024; // 1MB viewer limit

  if (stat.size > maxBytes) {
    const fd = fs.openSync(fullPath, "r");
    const buf = Buffer.alloc(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    fs.closeSync(fd);
    const slice = buf.subarray(0, bytesRead);
    const binary = NON_TEXT_EXTS.has(ext) || isBinaryBuffer(slice);
    return {
      path: normalizedRel,
      fullPath,
      fileUrl,
      ext,
      size: stat.size,
      truncated: true,
      binary,
      content: binary ? "" : slice.toString("utf8") + "\n\n... (1MB 초과로 미리보기가 생략됨)",
      eol: binary ? "LF" : detectBufferEol(slice),
    };
  }

  const buf = fs.readFileSync(fullPath);
  const binary = NON_TEXT_EXTS.has(ext) || isBinaryBuffer(buf);
  return {
    path: normalizedRel,
    fullPath,
    fileUrl,
    ext,
    size: stat.size,
    truncated: false,
    binary,
    content: binary ? "" : buf.toString("utf8"),
    eol: binary ? "LF" : detectBufferEol(buf),
  };
}

export function writeWorkspaceFile(
  workspaceRoot: string,
  relPath: string,
  content: string
): FileWriteResult {
  const { fullPath, normalizedRel } = assertInsideWorkspace(workspaceRoot, relPath);
  if (fs.existsSync(fullPath) && !fs.statSync(fullPath).isFile()) {
    throw new Error("디렉터리에는 덮어쓸 수 없습니다.");
  }
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, "utf8");
  invalidateWorkspaceIndexCache(workspaceRoot);
  const stat = fs.statSync(fullPath);
  return {
    ok: true,
    path: normalizedRel,
    fullPath,
    size: stat.size,
    lines: content.split(/\r?\n/).length,
  };
}

export function detectRecommendedVerifyCommand(workspaceRoot: string | null): string {
  if (!workspaceRoot || !fs.existsSync(workspaceRoot)) return "";
  try {
    const pkgPath = path.join(workspaceRoot, "package.json");
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
        scripts?: Record<string, string>;
      };
      const scripts = pkg.scripts || {};
      if (scripts.typecheck) return "npm run typecheck";
      if (scripts.check) return "npm run check";
      if (scripts.test && !scripts.test.includes("no test specified")) return "npm test";
      if (scripts.build) return "npm run build";
    }
    if (fs.existsSync(path.join(workspaceRoot, "tsconfig.json"))) {
      return "npx tsc --noEmit";
    }
    if (
      fs.existsSync(path.join(workspaceRoot, "pyproject.toml")) ||
      fs.existsSync(path.join(workspaceRoot, "pytest.ini"))
    ) {
      return "pytest -q";
    }
    if (fs.existsSync(path.join(workspaceRoot, "Cargo.toml"))) {
      return "cargo check";
    }
    if (fs.existsSync(path.join(workspaceRoot, "go.mod"))) {
      return "go vet ./...";
    }
  } catch {
    // ignore
  }
  return "";
}

export function getGitModifiedFiles(workspaceRoot: string): { files: string[]; detail: string } {
  const realRoot = fs.realpathSync(workspaceRoot);
  try {
    const out = execFileSync("git", ["status", "--porcelain", "-uall"], {
      cwd: realRoot,
      encoding: "utf8",
      timeout: 8000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const result: string[] = [];
    for (const rawLine of out.split(/\r?\n/)) {
      if (rawLine.length < 4) continue;
      const status = rawLine.slice(0, 2);
      if (status.includes("D") && !fs.existsSync(path.join(realRoot, rawLine.slice(3).trim()))) {
        continue;
      }
      let relPart = rawLine.slice(3).trim();
      const arrowIdx = relPart.indexOf(" -> ");
      if (arrowIdx !== -1) {
        relPart = relPart.slice(arrowIdx + 4).trim();
      }
      if (relPart.startsWith('"') && relPart.endsWith('"')) {
        relPart = relPart.slice(1, -1);
      }
      try {
        const { fullPath, normalizedRel } = assertInsideWorkspace(realRoot, relPart);
        if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) continue;
        if (!isTextCandidatePath(fullPath)) continue;
        const buf = fs.readFileSync(fullPath);
        if (isBinaryBuffer(buf)) continue;
        result.push(normalizedRel);
      } catch {
        // skip invalid or outside paths
      }
    }
    const uniq = Array.from(new Set(result)).sort((a, b) => a.localeCompare(b));
    return {
      files: uniq,
      detail: uniq.length > 0 ? `Git 변경 텍스트 파일 ${uniq.length}개 선택됨` : "Git 변경 텍스트 파일이 없습니다",
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      files: [],
      detail: `Git 상태 조회 실패: ${msg.split("\n")[0]}`,
    };
  }
}
