import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { getPaths, isUnsafeRootOrHome } from "./paths.mjs";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "build",
  "install",
  "log",
  "__pycache__",
  ".venv",
  "venv",
  ".serena",
]);

function getStorePath() {
  const { openHarnessCfg } = getPaths();
  fs.mkdirSync(openHarnessCfg, { recursive: true });
  return path.join(openHarnessCfg, "pidev-workspace.json");
}

export function getSessionsDir() {
  const { openHarnessCfg } = getPaths();
  const dir = path.join(openHarnessCfg, "sessions");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function loadStore() {
  const p = getStorePath();
  const defaultLimits = { fiveHourTokens: 2000000, weeklyTokens: 20000000 };
  if (!fs.existsSync(p)) {
    return { projects: [], conversations: [], limits: defaultLimits };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
    return {
      projects: Array.isArray(parsed.projects) ? parsed.projects : [],
      conversations: Array.isArray(parsed.conversations) ? parsed.conversations : [],
      limits: {
        fiveHourTokens: Number(parsed.limits?.fiveHourTokens) || defaultLimits.fiveHourTokens,
        weeklyTokens: Number(parsed.limits?.weeklyTokens) || defaultLimits.weeklyTokens,
      },
    };
  } catch {
    return { projects: [], conversations: [], limits: defaultLimits };
  }
}

export function saveLimits({ fiveHourTokens, weeklyTokens }) {
  const store = loadStore();
  if (Number(fiveHourTokens) > 0) store.limits.fiveHourTokens = Math.floor(Number(fiveHourTokens));
  if (Number(weeklyTokens) > 0) store.limits.weeklyTokens = Math.floor(Number(weeklyTokens));
  saveStore(store);
  return store.limits;
}

function walkJsonlFiles(dir, out = []) {
  if (!dir || !fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkJsonlFiles(full, out);
    else if (ent.isFile() && ent.name.endsWith(".jsonl")) out.push(full);
  }
  return out;
}

export function computeUsageSummary() {
  const store = loadStore();
  const paths = getPaths();
  const now = Date.now();
  const cut5h = now - 5 * 3600 * 1000;
  const cut7d = now - 7 * 86400 * 1000;

  const files = [
    ...walkJsonlFiles(getSessionsDir()),
    ...walkJsonlFiles(path.join(paths.piAgentDir, "sessions")),
  ];

  const seen = new Set();
  const w5h = { tokens: 0, requests: 0, oldestTs: null };
  const w7d = { tokens: 0, requests: 0, oldestTs: null };

  for (const file of files) {
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      continue;
    }
    if (stat.mtimeMs < cut7d) continue;

    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      const msg = rec.message || rec;
      const usage = msg?.usage || rec.usage;
      if (!usage) continue;
      const total =
        Number(usage.totalTokens) ||
        (Number(usage.input || 0) + Number(usage.output || 0) + Number(usage.cacheRead || 0));
      if (!total) continue;

      const tsRaw = rec.timestamp || msg.timestamp || stat.mtimeMs;
      const ts = typeof tsRaw === "string" ? Date.parse(tsRaw) : Number(tsRaw);
      if (!Number.isFinite(ts) || ts < cut7d) continue;

      const dedupKey = rec.id || `${file}:${ts}:${total}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      w7d.tokens += total;
      w7d.requests += 1;
      if (w7d.oldestTs === null || ts < w7d.oldestTs) w7d.oldestTs = ts;
      if (ts >= cut5h) {
        w5h.tokens += total;
        w5h.requests += 1;
        if (w5h.oldestTs === null || ts < w5h.oldestTs) w5h.oldestTs = ts;
      }
    }
  }

  const resetInMs5h = w5h.oldestTs ? Math.max(0, w5h.oldestTs + 5 * 3600 * 1000 - now) : 0;
  const resetInMs7d = w7d.oldestTs ? Math.max(0, w7d.oldestTs + 7 * 86400 * 1000 - now) : 0;

  return {
    fiveHour: {
      tokens: w5h.tokens,
      requests: w5h.requests,
      limit: store.limits.fiveHourTokens,
      percent: Math.min(100, Math.round((w5h.tokens / store.limits.fiveHourTokens) * 1000) / 10),
      resetInMs: resetInMs5h,
    },
    weekly: {
      tokens: w7d.tokens,
      requests: w7d.requests,
      limit: store.limits.weeklyTokens,
      percent: Math.min(100, Math.round((w7d.tokens / store.limits.weeklyTokens) * 1000) / 10),
      resetInMs: resetInMs7d,
    },
    source: "local-sessions",
  };
}

export function saveStore(store) {
  const p = getStorePath();
  fs.writeFileSync(p, JSON.stringify(store, null, 2) + "\n", "utf8");
}

export function addProject(dirPath) {
  const resolved = fs.realpathSync(path.resolve(dirPath));
  if (!fs.statSync(resolved).isDirectory()) {
    throw new Error("선택한 경로가 디렉토리가 아닙니다.");
  }
  if (isUnsafeRootOrHome(resolved)) {
    throw new Error(`루트/홈 디렉토리(${resolved})는 프로젝트로 추가할 수 없습니다.`);
  }
  const store = loadStore();
  const existing = store.projects.find((p) => p.path === resolved);
  if (existing) return { project: existing, store };

  const project = {
    id: crypto.randomUUID(),
    name: path.basename(resolved),
    path: resolved,
    expanded: true,
    createdAt: Date.now(),
  };
  store.projects.unshift(project);
  saveStore(store);
  return { project, store };
}

export function removeProject(projectId) {
  const store = loadStore();
  store.projects = store.projects.filter((p) => p.id !== projectId);
  store.conversations = store.conversations.filter((c) => c.projectId !== projectId);
  saveStore(store);
  return store;
}

export function resolveScope(projectId, scopePath) {
  const store = loadStore();
  const paths = getPaths();
  if (!projectId) {
    fs.mkdirSync(paths.emptyWorkspace, { recursive: true });
    return { project: null, scopePath: null, cwd: paths.emptyWorkspace, isFile: false };
  }
  const proj = store.projects.find((p) => p.id === projectId);
  if (!proj) throw new Error("프로젝트를 찾을 수 없습니다.");
  if (!fs.existsSync(proj.path)) throw new Error(`프로젝트 경로가 존재하지 않습니다: ${proj.path}`);

  const realRoot = fs.realpathSync(proj.path);
  const target = scopePath ? fs.realpathSync(path.resolve(scopePath)) : realRoot;
  if (target !== realRoot && !target.startsWith(realRoot + path.sep)) {
    throw new Error("프로젝트 디렉토리 밖의 경로는 선택할 수 없습니다.");
  }
  const stat = fs.statSync(target);
  const isFile = stat.isFile();
  const cwd = isFile ? path.dirname(target) : target;
  return { project: proj, scopePath: target, cwd, isFile };
}

export function createConversation({ projectId = null, scopePath = null, title } = {}) {
  const { scopePath: resolvedScope, cwd, isFile } = resolveScope(projectId, scopePath);
  const store = loadStore();
  const now = Date.now();
  const defaultTitle = title?.trim()
    ? title.trim()
    : resolvedScope
      ? path.basename(resolvedScope)
      : "New Conversation";

  const conv = {
    id: crypto.randomUUID(),
    projectId: projectId || null,
    scopePath: resolvedScope,
    cwd,
    isFile,
    title: defaultTitle,
    createdAt: now,
    updatedAt: now,
  };
  store.conversations.unshift(conv);
  saveStore(store);
  return { conversation: conv, store };
}

export function touchConversation(convId, { title } = {}) {
  const store = loadStore();
  const conv = store.conversations.find((c) => c.id === convId);
  if (!conv) return store;
  conv.updatedAt = Date.now();
  if (title && (conv.title === "New Conversation" || conv.title === path.basename(conv.scopePath || ""))) {
    conv.title = title.slice(0, 48);
  }
  store.conversations.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  saveStore(store);
  return store;
}

export function deleteConversation(convId) {
  const store = loadStore();
  store.conversations = store.conversations.filter((c) => c.id !== convId);
  saveStore(store);
  return store;
}

function assertInsideRoot(rootDir, targetRel) {
  const realRoot = fs.realpathSync(rootDir);
  const full = path.resolve(realRoot, targetRel || ".");
  if (full !== realRoot && !full.startsWith(realRoot + path.sep)) {
    throw new Error("프로젝트 디렉토리 밖의 경로에는 접근할 수 없습니다.");
  }
  return { realRoot, full };
}

export function listProjectDir(rootDir, relDir = "") {
  const { realRoot, full } = assertInsideRoot(rootDir, relDir);
  const entries = fs.readdirSync(full, { withFileTypes: true });
  const items = [];
  for (const ent of entries) {
    if (ent.isDirectory() && IGNORED_DIRS.has(ent.name)) continue;
    const itemFull = path.join(full, ent.name);
    const rel = path.relative(realRoot, itemFull).replace(/\\/g, "/");
    items.push({
      name: ent.name,
      relPath: rel,
      fullPath: itemFull,
      isDir: ent.isDirectory(),
    });
  }
  items.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return items;
}

export function resolveProjectFile(rootDir, relPath) {
  const { realRoot, full } = assertInsideRoot(rootDir, relPath);
  const stat = fs.statSync(full);
  if (!stat.isFile()) throw new Error("파일이 아닙니다.");
  const rel = path.relative(realRoot, full).replace(/\\/g, "/");
  const ext = path.extname(full).toLowerCase();
  return { fullPath: full, relPath: rel, size: stat.size, ext };
}

export function readProjectFile(rootDir, relPath) {
  const info = resolveProjectFile(rootDir, relPath);
  const maxBytes = 512 * 1024;
  if (info.size > maxBytes) {
    const fd = fs.openSync(info.fullPath, "r");
    const buf = Buffer.alloc(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    fs.closeSync(fd);
    const slice = buf.subarray(0, bytesRead);
    const isBinary = slice.subarray(0, Math.min(slice.length, 4096)).includes(0);
    return {
      path: info.relPath,
      fullPath: info.fullPath,
      ext: info.ext,
      size: info.size,
      truncated: true,
      binary: isBinary,
      content: isBinary ? "" : slice.toString("utf8") + "\n\n... (512KB 초과로 생략됨)",
    };
  }
  const buf = fs.readFileSync(info.fullPath);
  const isBinary = buf.subarray(0, Math.min(buf.length, 4096)).includes(0);
  return {
    path: info.relPath,
    fullPath: info.fullPath,
    ext: info.ext,
    size: info.size,
    truncated: false,
    binary: isBinary,
    content: isBinary ? "" : buf.toString("utf8"),
  };
}

export function writeProjectFile(rootDir, relPath, content) {
  const { realRoot, full } = assertInsideRoot(rootDir, relPath);
  if (fs.existsSync(full) && !fs.statSync(full).isFile()) {
    throw new Error("디렉토리에는 덮어쓸 수 없습니다.");
  }
  const text = String(content ?? "");
  fs.writeFileSync(full, text, "utf8");
  const stat = fs.statSync(full);
  return {
    ok: true,
    path: path.relative(realRoot, full).replace(/\\/g, "/"),
    fullPath: full,
    size: stat.size,
    lines: text.split("\n").length,
  };
}
