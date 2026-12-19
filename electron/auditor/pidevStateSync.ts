import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type {
  ChangedFileEntry,
  GitDiffSnapshot,
} from "../../src/types/auditorBridge.ts";

export const PIDEV_DIR_NAME = ".pidev";

export const DECISIONS_TEMPLATE = `# Project Decisions
> 작업이 바뀌어도 유지되는 프로젝트 전역 원칙만 적습니다.

## 원칙
- 
`;

export const TASK_TEMPLATE = `# Current Task
## 1. 최종 합의 목표
- 

## 2. 진행할 체크리스트
- [ ] 

## 3. 합의된 실행 흐름
- 입력 -> 처리 단계 A -> 분기 B -> 출력

## 4. 수정 허용 파일 범위
- 

## 5. 하지 않을 것 (기각된 대안 및 사유)
- 
`;

export interface PidevPaths {
  dir: string;
  decisions: string;
  task: string;
  archiveDir: string;
  auditsDir: string;
  stateFile: string;
}

export interface PidevRuntimeState {
  latestAuditId: string | null;
  lastEditCheckpointId: string | null;
}

export function resolveSharedDecisionsRoot(workspaceRoot: string): string {
  const realRoot = fs.existsSync(workspaceRoot)
    ? fs.realpathSync(workspaceRoot)
    : path.resolve(workspaceRoot);
  const commonDir = resolveGitCommonDir(realRoot);
  if (!commonDir) return realRoot;

  // In a standard repo + linked worktree setup, `commonDir` is `<mainRepo>/.git`
  if (path.basename(commonDir) === ".git") {
    const candidateMainRoot = path.dirname(commonDir);
    try {
      if (fs.existsSync(candidateMainRoot) && fs.statSync(candidateMainRoot).isDirectory()) {
        const realMainRoot = fs.realpathSync(candidateMainRoot);
        if (realMainRoot !== realRoot) {
          // Confirm `realRoot` is its own worktree top-level (not just a subdir inside `realMainRoot`)
          const topRes = runGit(realRoot, ["rev-parse", "--show-toplevel"]);
          if (topRes.ok && topRes.stdout.trim()) {
            const realTop = fs.realpathSync(topRes.stdout.trim());
            if (realTop === realRoot) {
              return realMainRoot;
            }
          }
        }
      }
    } catch {
      // fall back to realRoot
    }
  }
  return realRoot;
}

export function getPidevPaths(workspaceRoot: string): PidevPaths {
  const dir = path.join(workspaceRoot, PIDEV_DIR_NAME);
  const sharedRoot = resolveSharedDecisionsRoot(workspaceRoot);
  const sharedDir = path.join(sharedRoot, PIDEV_DIR_NAME);
  return {
    dir,
    decisions: path.join(sharedDir, "decisions.md"),
    task: path.join(dir, "task.md"),
    archiveDir: path.join(dir, "archive"),
    auditsDir: path.join(dir, "audits"),
    stateFile: path.join(dir, "state.json"),
  };
}

function runGit(
  cwd: string,
  args: string[],
  maxBuffer = 64 * 1024 * 1024
): { ok: boolean; stdout: string; stderr: string } {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 20_000,
    maxBuffer,
    windowsHide: true,
  });
  return {
    ok: res.status === 0,
    stdout: res.stdout || "",
    stderr: res.stderr || (res.error ? res.error.message : ""),
  };
}

const gitDirCache = new Map<string, { val: string | null; expiresAt: number }>();
const gitCommonDirCache = new Map<string, { val: string | null; expiresAt: number }>();

function hasAncestorDotGit(startDir: string): { dotGitPath: string; isDir: boolean } | null {
  let cur = path.resolve(startDir);
  while (true) {
    const candidate = path.join(cur, ".git");
    try {
      if (fs.existsSync(candidate)) {
        const st = fs.statSync(candidate);
        return { dotGitPath: candidate, isDir: st.isDirectory() };
      }
    } catch {
      // ignore
    }
    const parent = path.dirname(cur);
    if (!parent || parent === cur) return null;
    cur = parent;
  }
}

/** Returns the absolute git dir (handles worktrees / `.git` files) or `null` when not a repo. */
export function resolveGitDir(workspaceRoot: string): string | null {
  const now = Date.now();
  const hit = gitDirCache.get(workspaceRoot);
  if (hit && hit.expiresAt > now) return hit.val;

  const anc = hasAncestorDotGit(workspaceRoot);
  if (!anc) {
    gitDirCache.set(workspaceRoot, { val: null, expiresAt: now + 30_000 });
    return null;
  }
  if (anc.isDir) {
    gitDirCache.set(workspaceRoot, { val: anc.dotGitPath, expiresAt: now + 60_000 });
    return anc.dotGitPath;
  }

  const res = runGit(workspaceRoot, ["rev-parse", "--absolute-git-dir"]);
  if (res.ok && res.stdout.trim()) {
    const val = res.stdout.trim();
    gitDirCache.set(workspaceRoot, { val, expiresAt: now + 60_000 });
    return val;
  }
  try {
    const raw = fs.readFileSync(anc.dotGitPath, "utf8").trim();
    const m = raw.match(/^gitdir:\s*(.+)$/i);
    if (m) {
      const val = path.resolve(path.dirname(anc.dotGitPath), m[1].trim());
      gitDirCache.set(workspaceRoot, { val, expiresAt: now + 60_000 });
      return val;
    }
  } catch {
    // fall through
  }
  gitDirCache.set(workspaceRoot, { val: null, expiresAt: now + 15_000 });
  return null;
}

/**
 * Returns the shared `$GIT_COMMON_DIR` (`<mainRepo>/.git` across all linked worktrees).
 * Git reads `info/exclude` exclusively from `$GIT_COMMON_DIR/info/exclude`.
 */
export function resolveGitCommonDir(workspaceRoot: string): string | null {
  const now = Date.now();
  const hit = gitCommonDirCache.get(workspaceRoot);
  if (hit && hit.expiresAt > now) return hit.val;

  const anc = hasAncestorDotGit(workspaceRoot);
  if (!anc) {
    gitCommonDirCache.set(workspaceRoot, { val: null, expiresAt: now + 30_000 });
    return null;
  }
  if (anc.isDir) {
    let realDotGit = anc.dotGitPath;
    try {
      realDotGit = fs.realpathSync(anc.dotGitPath);
    } catch {
      // keep path
    }
    gitCommonDirCache.set(workspaceRoot, { val: realDotGit, expiresAt: now + 60_000 });
    return realDotGit;
  }

  const res = runGit(workspaceRoot, ["rev-parse", "--git-common-dir"]);
  if (res.ok && res.stdout.trim()) {
    const raw = res.stdout.trim();
    const abs = path.isAbsolute(raw) ? raw : path.resolve(workspaceRoot, raw);
    let val = abs;
    try {
      val = fs.existsSync(abs) ? fs.realpathSync(abs) : abs;
    } catch {
      // keep abs
    }
    gitCommonDirCache.set(workspaceRoot, { val, expiresAt: now + 60_000 });
    return val;
  }
  const fallback = resolveGitDir(workspaceRoot);
  gitCommonDirCache.set(workspaceRoot, { val: fallback, expiresAt: now + 30_000 });
  return fallback;
}

/** Registers `.pidev/` in `.git/info/exclude` (uses common git dir for worktrees; never touches `.gitignore`). */
export function ensureGitInfoExclude(workspaceRoot: string): { registered: boolean; excludePath: string | null } {
  const commonGitDir = resolveGitCommonDir(workspaceRoot);
  if (!commonGitDir) return { registered: false, excludePath: null };
  const infoDir = path.join(commonGitDir, "info");
  const excludePath = path.join(infoDir, "exclude");
  fs.mkdirSync(infoDir, { recursive: true });
  const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, "utf8") : "";
  const lines = existing.split(/\r?\n/).map((l) => l.trim());
  if (!lines.includes(".pidev/") && !lines.includes("/.pidev/") && !lines.includes(".pidev")) {
    const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
    fs.appendFileSync(excludePath, `${prefix}# pidev auditor state (local only)\n.pidev/\n`, "utf8");
  }
  return { registered: true, excludePath };
}

export function ensurePidevState(workspaceRoot: string): PidevPaths & { isGitRepo: boolean } {
  const realRoot = fs.realpathSync(workspaceRoot);
  const p = getPidevPaths(realRoot);
  fs.mkdirSync(path.dirname(p.decisions), { recursive: true });
  fs.mkdirSync(p.archiveDir, { recursive: true });
  fs.mkdirSync(p.auditsDir, { recursive: true });
  if (!fs.existsSync(p.decisions)) fs.writeFileSync(p.decisions, DECISIONS_TEMPLATE, "utf8");
  if (!fs.existsSync(p.task)) fs.writeFileSync(p.task, TASK_TEMPLATE, "utf8");
  const { registered } = ensureGitInfoExclude(realRoot);
  const sharedRoot = path.dirname(path.dirname(p.decisions));
  if (sharedRoot !== realRoot) {
    ensureGitInfoExclude(sharedRoot);
  }
  return { ...p, isGitRepo: registered };
}

export function readPidevDocs(workspaceRoot: string): { decisions: string; task: string } {
  const p = ensurePidevState(workspaceRoot);
  return {
    decisions: fs.readFileSync(p.decisions, "utf8"),
    task: fs.readFileSync(p.task, "utf8"),
  };
}

/** Returns true when `task.md` still has only the default empty template (no agreed content yet). */
export function isTaskBlueprintEmpty(taskMd: string): boolean {
  const norm = String(taskMd || "").replace(/\r\n?/g, "\n").trim();
  if (!norm || norm === TASK_TEMPLATE.trim()) return true;
  const meaningful = norm
    .split("\n")
    .map((l) => l.trim())
    .filter(
      (l) =>
        l.length > 0 &&
        !l.startsWith("#") &&
        l !== "-" &&
        l !== "- [ ]" &&
        l !== "- 입력 -> 처리 단계 A -> 분기 B -> 출력"
    );
  return meaningful.length === 0;
}

function atomicWrite(filePath: string, content: string): void {
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, filePath);
}

export function writePidevDoc(
  workspaceRoot: string,
  kind: "decisions" | "task",
  content: string
): void {
  const p = ensurePidevState(workspaceRoot);
  const normalized = String(content ?? "").replace(/\r\n?/g, "\n");
  atomicWrite(kind === "decisions" ? p.decisions : p.task, normalized.endsWith("\n") ? normalized : normalized + "\n");
}

export function readRuntimeState(workspaceRoot: string): PidevRuntimeState {
  const p = getPidevPaths(workspaceRoot);
  try {
    const raw = JSON.parse(fs.readFileSync(p.stateFile, "utf8")) as Partial<PidevRuntimeState>;
    return {
      latestAuditId: typeof raw.latestAuditId === "string" ? raw.latestAuditId : null,
      lastEditCheckpointId:
        typeof raw.lastEditCheckpointId === "string" ? raw.lastEditCheckpointId : null,
    };
  } catch {
    return { latestAuditId: null, lastEditCheckpointId: null };
  }
}

export function writeRuntimeState(workspaceRoot: string, patch: Partial<PidevRuntimeState>): PidevRuntimeState {
  const p = ensurePidevState(workspaceRoot);
  const next = { ...readRuntimeState(workspaceRoot), ...patch };
  atomicWrite(p.stateFile, JSON.stringify(next, null, 2) + "\n");
  return next;
}

function extractTaskSection(taskMd: string, sectionNumber: number): string[] {
  const lines = taskMd.replace(/\r\n?/g, "\n").split("\n");
  const headerRe = new RegExp(`^##\\s*${sectionNumber}\\.`);
  const start = lines.findIndex((l) => headerRe.test(l.trim()));
  if (start === -1) return [];
  const out: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^#{1,2}\s/.test(lines[i].trim())) break;
    out.push(lines[i]);
  }
  return out;
}

/** Parses `## 4. 수정 허용 파일 범위` bullets (ignores the template placeholder and empty bullets). */
export function parseAllowedScope(taskMd: string): string[] {
  const out: string[] = [];
  for (const raw of extractTaskSection(taskMd, 4)) {
    const m = raw.match(/^\s*[-*]\s+(.+?)\s*$/);
    if (!m) continue;
    let entry = m[1].replace(/^`+|`+$/g, "").trim();
    entry = entry.replace(/\s+[—–-]\s+.*$/, "").trim();
    if (!entry || entry === "path/to/file.ts" || entry.startsWith("(")) continue;
    out.push(entry.replace(/\\/g, "/").replace(/^\.\//, ""));
  }
  return out;
}

function globToRegExp(pattern: string): RegExp {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        re += ".*";
        i++;
        if (pattern[i + 1] === "/") i++;
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}

export function isPidevPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  return norm === PIDEV_DIR_NAME || norm.startsWith(`${PIDEV_DIR_NAME}/`);
}

export function isPathInAllowedScope(relPath: string, allowed: string[]): boolean {
  const norm = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (isPidevPath(norm)) return true;
  for (const pat of allowed) {
    const p = pat.replace(/\/+$/, "");
    if (!p) continue;
    if (p.includes("*") || p.includes("?")) {
      if (globToRegExp(p).test(norm)) return true;
    } else if (norm === p || norm.startsWith(`${p}/`)) {
      return true;
    }
  }
  return false;
}

function isProbablyText(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 8000));
  return !sample.includes(0);
}

function synthesizeNewFileDiff(workspaceRoot: string, relPath: string): string {
  const full = path.join(workspaceRoot, relPath);
  try {
    const st = fs.statSync(full);
    if (!st.isFile()) return "";
    if (st.size > 400_000) {
      return `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n(binary or large file omitted: ${st.size} bytes)\n`;
    }
    const buf = fs.readFileSync(full);
    if (!isProbablyText(buf)) {
      return `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\nBinary file added\n`;
    }
    const text = buf.toString("utf8").replace(/\r\n?/g, "\n");
    const lines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
    return [
      `diff --git a/${relPath} b/${relPath}`,
      "new file mode 100644",
      "--- /dev/null",
      `+++ b/${relPath}`,
      `@@ -0,0 +1,${lines.length} @@`,
      ...lines.map((l) => `+${l}`),
      "",
    ].join("\n");
  } catch {
    return "";
  }
}

function parseNameStatus(raw: string): ChangedFileEntry[] {
  const out: ChangedFileEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    const code = parts[0] || "";
    const target = (parts.length >= 3 ? parts[2] : parts[1] || "").trim();
    if (!target || isPidevPath(target)) continue;
    const status: ChangedFileEntry["status"] = code.startsWith("A")
      ? "added"
      : code.startsWith("D")
        ? "deleted"
        : code.startsWith("R")
          ? "renamed"
          : "modified";
    out.push({ path: target.replace(/\\/g, "/"), status });
  }
  return out;
}

function filterPidevFromUnifiedDiff(diffText: string): string {
  const chunks = diffText.split(/(?=^diff --git )/m);
  return chunks
    .filter((chunk) => {
      const m = chunk.match(/^diff --git a\/(\S+) b\/(\S+)/);
      if (!m) return chunk.trim().length > 0;
      return !isPidevPath(m[1]) && !isPidevPath(m[2]);
    })
    .join("");
}

/**
 * Collects the current task's working-tree change set (`git diff HEAD` + untracked files),
 * always excluding `.pidev/`.
 */
export function collectGitDiff(workspaceRoot: string, maxChars = 160_000): GitDiffSnapshot {
  const gitDir = resolveGitDir(workspaceRoot);
  if (!gitDir) {
    return {
      isGitRepo: false,
      diffText: "",
      changedFiles: [],
      truncated: false,
      note: "Git 저장소가 아니어서 변경 diff를 수집할 수 없습니다.",
    };
  }
  const pathspec = ["--", ".", `:(exclude)${PIDEV_DIR_NAME}`];
  const hasHead = runGit(workspaceRoot, ["rev-parse", "--verify", "HEAD"]).ok;

  let diffText = "";
  let changed: ChangedFileEntry[] = [];
  if (hasHead) {
    diffText = runGit(workspaceRoot, ["diff", "HEAD", "--relative", "--no-color", "-M", ...pathspec]).stdout;
    changed = parseNameStatus(
      runGit(workspaceRoot, ["diff", "HEAD", "--relative", "--name-status", "-M", ...pathspec]).stdout
    );
  } else {
    diffText =
      runGit(workspaceRoot, ["diff", "--cached", "--relative", "--no-color", ...pathspec]).stdout +
      runGit(workspaceRoot, ["diff", "--relative", "--no-color", ...pathspec]).stdout;
    changed = parseNameStatus(
      runGit(workspaceRoot, ["diff", "--cached", "--relative", "--name-status", ...pathspec]).stdout +
        "\n" +
        runGit(workspaceRoot, ["diff", "--relative", "--name-status", ...pathspec]).stdout
    );
  }

  const untrackedRaw = runGit(workspaceRoot, [
    "ls-files",
    "--others",
    "--exclude-standard",
    ...pathspec,
  ]).stdout;
  for (const rel of untrackedRaw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
    if (isPidevPath(rel)) continue;
    if (changed.some((c) => c.path === rel)) continue;
    changed.push({ path: rel, status: "untracked" });
    diffText += synthesizeNewFileDiff(workspaceRoot, rel);
  }

  diffText = filterPidevFromUnifiedDiff(diffText);
  const dedup = new Map<string, ChangedFileEntry>();
  for (const c of changed) if (!isPidevPath(c.path)) dedup.set(c.path, c);

  let truncated = false;
  if (diffText.length > maxChars) {
    truncated = true;
    diffText =
      diffText.slice(0, maxChars) +
      `\n... (diff truncated: ${diffText.length - maxChars} more chars omitted) ...\n`;
  }
  return {
    isGitRepo: true,
    diffText,
    changedFiles: Array.from(dedup.values()).sort((a, b) => a.path.localeCompare(b.path)),
    truncated,
  };
}

/** Reads HEAD content of a tracked file (used by the git-baseline rollback path). */
export function readHeadFileBuffer(workspaceRoot: string, relPath: string): Buffer | null {
  const cleanRel = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  for (const spec of [`HEAD:./${cleanRel}`, `HEAD:${cleanRel}`]) {
    const res = spawnSync("git", ["show", spec], {
      cwd: workspaceRoot,
      timeout: 20_000,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    });
    if (res.status === 0 && res.stdout) {
      return Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(String(res.stdout));
    }
  }
  return null;
}
