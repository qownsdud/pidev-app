import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { getPaths } from "./paths.mjs";

const SNAPSHOT_IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "build",
  "install",
  "log",
  "__pycache__",
  ".venv",
  "venv",
  ".serena",
  "dist",
]);

// In-memory mtime+size -> sha256 cache so turn snapshots stay ~5ms fast
const hashCache = new Map();

function getCheckpointsRoot() {
  const { pidevDir } = getPaths();
  const dir = path.join(pidevDir, "checkpoints");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getBlobsDir() {
  const dir = path.join(getCheckpointsRoot(), "blobs");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getConvCheckpointPath(convId) {
  const safe = String(convId || "default").replace(/[^a-zA-Z0-9_-]/g, "_");
  return path.join(getCheckpointsRoot(), `${safe}.json`);
}

function storeBlob(buf) {
  const hash = crypto.createHash("sha256").update(buf).digest("hex");
  const blobPath = path.join(getBlobsDir(), hash);
  if (!fs.existsSync(blobPath)) {
    fs.writeFileSync(blobPath, buf);
  }
  return hash;
}

function readBlob(hash) {
  if (!hash) return null;
  const blobPath = path.join(getBlobsDir(), hash);
  if (!fs.existsSync(blobPath)) return null;
  return fs.readFileSync(blobPath);
}

function snapshotFileBlob(fullPath, stat, maxFileBytes = 4 * 1024 * 1024) {
  if (!stat || !stat.isFile() || stat.size > maxFileBytes) return null;
  const cached = hashCache.get(fullPath);
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
    // Ensure blob still exists on disk
    if (fs.existsSync(path.join(getBlobsDir(), cached.hash))) {
      return cached.hash;
    }
  }
  try {
    const buf = fs.readFileSync(fullPath);
    const hash = storeBlob(buf);
    hashCache.set(fullPath, { size: stat.size, mtimeMs: stat.mtimeMs, hash });
    return hash;
  } catch {
    return null;
  }
}

export function snapshotWorkspaceState(
  rootDir,
  { maxDepth = 6, maxFiles = 2500, maxFileBytes = 4 * 1024 * 1024 } = {}
) {
  const map = new Map();
  if (!rootDir || !fs.existsSync(rootDir)) return map;
  let realRoot;
  try {
    realRoot = fs.realpathSync(rootDir);
  } catch {
    return map;
  }

  let count = 0;
  function walk(dir, depth) {
    if (count >= maxFiles) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (count >= maxFiles) return;
      if (ent.isDirectory()) {
        if (SNAPSHOT_IGNORED_DIRS.has(ent.name)) continue;
        if (depth < maxDepth) walk(path.join(dir, ent.name), depth + 1);
      } else if (ent.isFile()) {
        count++;
        const full = path.join(dir, ent.name);
        try {
          const st = fs.statSync(full);
          const blobHash = snapshotFileBlob(full, st, maxFileBytes);
          const rel = path.relative(realRoot, full).replace(/\\/g, "/");
          map.set(full, {
            relPath: rel,
            size: st.size,
            mtimeMs: st.mtimeMs,
            blobHash,
          });
        } catch {}
      }
    }
  }

  walk(realRoot, 0);
  return map;
}

function loadConvCheckpoints(convId) {
  const p = getConvCheckpointPath(convId);
  if (!fs.existsSync(p)) return { convId, turns: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
    return {
      convId,
      turns: Array.isArray(parsed.turns) ? parsed.turns : [],
    };
  } catch {
    return { convId, turns: [] };
  }
}

function saveConvCheckpoints(convId, data) {
  const p = getConvCheckpointPath(convId);
  fs.writeFileSync(p, JSON.stringify(data, null, 2), "utf8");
}

export function beginTurnCheckpoint({
  convId,
  turnIndex,
  userMessage = "",
  projectRoot = null,
  cwd = null,
}) {
  const snapRoot = projectRoot || cwd;
  const preSnap = snapRoot ? snapshotWorkspaceState(snapRoot) : new Map();
  return {
    convId,
    turnIndex,
    userMessage: String(userMessage || "").slice(0, 120),
    projectRoot: projectRoot || null,
    cwd: cwd || null,
    snapRoot: snapRoot || null,
    startedAt: Date.now(),
    preSnap,
    toolPreImages: new Map(),
  };
}

export function recordToolPreImage(tracker, targetFullPath) {
  if (!tracker || !targetFullPath) return;
  const resolved = path.resolve(targetFullPath);
  if (tracker.toolPreImages.has(resolved)) return;

  const baseRoot = tracker.snapRoot || tracker.cwd || path.dirname(resolved);
  let relPath = path.basename(resolved);
  try {
    const rr = fs.realpathSync(baseRoot);
    if (resolved.startsWith(rr + path.sep)) {
      relPath = path.relative(rr, resolved).replace(/\\/g, "/");
    }
  } catch {}

  if (fs.existsSync(resolved)) {
    try {
      const st = fs.statSync(resolved);
      if (!st.isFile()) return;
      const beforeBlob = snapshotFileBlob(resolved, st);
      tracker.toolPreImages.set(resolved, {
        relPath,
        existedBefore: true,
        beforeBlob,
      });
    } catch {}
  } else {
    tracker.toolPreImages.set(resolved, {
      relPath,
      existedBefore: false,
      beforeBlob: null,
    });
  }
}

export function finalizeTurnCheckpoint(tracker) {
  if (!tracker || !tracker.convId) return null;
  const changes = {};

  // 1. Diff workspace snapshot before vs after turn (catches write, edit, Serena, AND bash!)
  if (tracker.snapRoot && fs.existsSync(tracker.snapRoot)) {
    const postSnap = snapshotWorkspaceState(tracker.snapRoot);

    for (const [fullPath, postInfo] of postSnap.entries()) {
      const preInfo = tracker.preSnap.get(fullPath);
      if (!preInfo) {
        changes[fullPath] = {
          relPath: postInfo.relPath,
          existedBefore: false,
          beforeBlob: null,
          action: "created",
        };
      } else if (
        preInfo.blobHash !== postInfo.blobHash ||
        (preInfo.blobHash === null &&
          (preInfo.size !== postInfo.size || preInfo.mtimeMs !== postInfo.mtimeMs))
      ) {
        changes[fullPath] = {
          relPath: preInfo.relPath,
          existedBefore: true,
          beforeBlob: preInfo.blobHash,
          action: "modified",
        };
      }
    }

    for (const [fullPath, preInfo] of tracker.preSnap.entries()) {
      if (!postSnap.has(fullPath)) {
        changes[fullPath] = {
          relPath: preInfo.relPath,
          existedBefore: true,
          beforeBlob: preInfo.blobHash,
          action: "deleted",
        };
      }
    }
  }

  // 2. Merge tool-level pre-images (covers files outside workspace snapshot or huge repos)
  for (const [fullPath, info] of tracker.toolPreImages.entries()) {
    if (changes[fullPath]) continue;
    const existsNow = fs.existsSync(fullPath);
    if (!info.existedBefore && existsNow) {
      changes[fullPath] = {
        relPath: info.relPath,
        existedBefore: false,
        beforeBlob: null,
        action: "created",
      };
    } else if (info.existedBefore && !existsNow) {
      changes[fullPath] = {
        relPath: info.relPath,
        existedBefore: true,
        beforeBlob: info.beforeBlob,
        action: "deleted",
      };
    } else if (info.existedBefore && existsNow) {
      try {
        const st = fs.statSync(fullPath);
        const nowHash = snapshotFileBlob(fullPath, st);
        if (nowHash !== info.beforeBlob) {
          changes[fullPath] = {
            relPath: info.relPath,
            existedBefore: true,
            beforeBlob: info.beforeBlob,
            action: "modified",
          };
        }
      } catch {}
    }
  }

  const data = loadConvCheckpoints(tracker.convId);
  data.turns = data.turns.filter((t) => t.turnIndex < tracker.turnIndex);
  data.turns.push({
    turnIndex: tracker.turnIndex,
    userMessage: tracker.userMessage,
    timestamp: tracker.startedAt,
    cwd: tracker.cwd,
    projectRoot: tracker.projectRoot,
    changes,
  });
  data.turns.sort((a, b) => a.turnIndex - b.turnIndex);
  saveConvCheckpoints(tracker.convId, data);

  return {
    turnIndex: tracker.turnIndex,
    changedCount: Object.keys(changes).length,
  };
}

export function getRollbackPreview(convId, fromTurnIndex) {
  const data = loadConvCheckpoints(convId);
  const earliestPerFile = new Map();

  for (const turn of data.turns) {
    if (turn.turnIndex < fromTurnIndex) continue;
    for (const [fullPath, info] of Object.entries(turn.changes || {})) {
      if (!earliestPerFile.has(fullPath)) {
        earliestPerFile.set(fullPath, {
          fullPath,
          relPath: info.relPath || path.basename(fullPath),
          existedBefore: Boolean(info.existedBefore),
          beforeBlob: info.beforeBlob || null,
          action: info.action || (info.existedBefore ? "modified" : "created"),
          willDo: info.existedBefore ? "restore" : "delete",
        });
      }
    }
  }

  const files = Array.from(earliestPerFile.values()).sort((a, b) =>
    a.relPath.localeCompare(b.relPath)
  );
  return {
    fromTurnIndex,
    hasRecordedTurns: data.turns.some((t) => t.turnIndex >= fromTurnIndex),
    files,
  };
}

export function rollbackFromTurn(convId, fromTurnIndex) {
  const preview = getRollbackPreview(convId, fromTurnIndex);
  const restoredFiles = [];
  const deletedFiles = [];
  const skippedFiles = [];

  for (const item of preview.files) {
    try {
      if (!item.existedBefore) {
        if (fs.existsSync(item.fullPath)) {
          fs.unlinkSync(item.fullPath);
          deletedFiles.push(item.relPath);
        }
      } else {
        const buf = readBlob(item.beforeBlob);
        if (buf !== null) {
          fs.mkdirSync(path.dirname(item.fullPath), { recursive: true });
          fs.writeFileSync(item.fullPath, buf);
          restoredFiles.push(item.relPath);
        } else {
          skippedFiles.push(item.relPath);
        }
      }
    } catch {
      skippedFiles.push(item.relPath);
    }
  }

  pruneCheckpointsFromTurn(convId, fromTurnIndex);
  return { restoredFiles, deletedFiles, skippedFiles };
}

export function pruneCheckpointsFromTurn(convId, fromTurnIndex) {
  const data = loadConvCheckpoints(convId);
  data.turns = data.turns.filter((t) => t.turnIndex < fromTurnIndex);
  saveConvCheckpoints(convId, data);
}

export function deleteConversationCheckpoints(convId) {
  const p = getConvCheckpointPath(convId);
  try {
    if (fs.existsSync(p)) fs.unlinkSync(p);
  } catch {}
}
