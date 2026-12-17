import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getPaths } from "../shared/paths.ts";

export interface TurnFileChange {
  relPath: string;
  existedBefore: boolean;
  beforeBlob: string | null;
  beforeMode?: number;
  action: "created" | "modified" | "deleted";
}

export interface RecordedTurnCheckpoint {
  turnIndex: number;
  userMessage: string;
  timestamp: number;
  cwd: string | null;
  projectRoot: string | null;
  changes: Record<string, TurnFileChange>;
}

interface ConvCheckpointFile {
  convId: string;
  turns: RecordedTurnCheckpoint[];
}

export interface ActiveTurnTracker {
  convId: string;
  turnIndex: number;
  userMessage: string;
  projectRoot: string | null;
  cwd: string | null;
  startedAt: number;
  preImages: Map<
    string,
    {
      relPath: string;
      existedBefore: boolean;
      beforeBlob: string | null;
      beforeMode: number;
    }
  >;
}

function getTurnCheckpointsRoot(customBaseDir?: string): string {
  const base =
    customBaseDir ||
    (process.env.PIDEV_TEST_CONFIG_DIR
      ? path.join(process.env.PIDEV_TEST_CONFIG_DIR, "turn-checkpoints")
      : path.join(getPaths().home, ".pidev", "checkpoints"));
  fs.mkdirSync(base, { recursive: true });
  return base;
}

function getBlobsDir(customBaseDir?: string): string {
  const dir = path.join(getTurnCheckpointsRoot(customBaseDir), "blobs");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getConvCheckpointPath(convId: string, customBaseDir?: string): string {
  const safe = String(convId || "default").replace(/[^a-zA-Z0-9_-]/g, "_");
  return path.join(getTurnCheckpointsRoot(customBaseDir), `${safe}.json`);
}

function storeBlob(buf: Buffer, customBaseDir?: string): string {
  const hash = crypto.createHash("sha256").update(buf).digest("hex");
  const blobPath = path.join(getBlobsDir(customBaseDir), hash);
  if (!fs.existsSync(blobPath)) {
    fs.writeFileSync(blobPath, buf);
  }
  return hash;
}

function readBlob(hash: string | null, customBaseDir?: string): Buffer | null {
  if (!hash) return null;
  const blobPath = path.join(getBlobsDir(customBaseDir), hash);
  if (!fs.existsSync(blobPath)) return null;
  return fs.readFileSync(blobPath);
}

function loadConvCheckpoints(convId: string, customBaseDir?: string): ConvCheckpointFile {
  const p = getConvCheckpointPath(convId, customBaseDir);
  if (!fs.existsSync(p)) return { convId, turns: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as Partial<ConvCheckpointFile>;
    return {
      convId,
      turns: Array.isArray(parsed.turns) ? parsed.turns : [],
    };
  } catch {
    return { convId, turns: [] };
  }
}

function saveConvCheckpoints(
  convId: string,
  data: ConvCheckpointFile,
  customBaseDir?: string
): void {
  const p = getConvCheckpointPath(convId, customBaseDir);
  fs.writeFileSync(p, JSON.stringify(data, null, 2) + "\n", "utf8");
}

export function beginTurnTracker(params: {
  convId: string;
  turnIndex: number;
  userMessage?: string;
  projectRoot?: string | null;
  cwd?: string | null;
}): ActiveTurnTracker {
  return {
    convId: params.convId,
    turnIndex: params.turnIndex,
    userMessage: String(params.userMessage || "").slice(0, 120),
    projectRoot: params.projectRoot || null,
    cwd: params.cwd || null,
    startedAt: Date.now(),
    preImages: new Map(),
  };
}

export function capturePrePatchFileImage(
  tracker: ActiveTurnTracker,
  targetFullPath: string,
  relPathHint?: string,
  customBaseDir?: string
): void {
  const resolved = path.resolve(targetFullPath);
  if (tracker.preImages.has(resolved)) return;

  const baseRoot = tracker.projectRoot || tracker.cwd || path.dirname(resolved);
  let relPath = relPathHint || path.basename(resolved);
  if (!relPathHint) {
    try {
      const rr = fs.realpathSync(baseRoot);
      if (resolved.startsWith(rr + path.sep)) {
        relPath = path.relative(rr, resolved).replace(/\\/g, "/");
      }
    } catch {
      // ignore
    }
  }

  if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
    const st = fs.statSync(resolved);
    const buf = fs.readFileSync(resolved);
    const beforeBlob = storeBlob(buf, customBaseDir);
    tracker.preImages.set(resolved, {
      relPath,
      existedBefore: true,
      beforeBlob,
      beforeMode: st.mode,
    });
  } else {
    tracker.preImages.set(resolved, {
      relPath,
      existedBefore: false,
      beforeBlob: null,
      beforeMode: 0o644,
    });
  }
}

export function finalizeTurnTracker(
  tracker: ActiveTurnTracker,
  customBaseDir?: string
): { turnIndex: number; changedCount: number } {
  const changes: Record<string, TurnFileChange> = {};

  for (const [fullPath, pre] of tracker.preImages.entries()) {
    const existsNow = fs.existsSync(fullPath) && fs.statSync(fullPath).isFile();
    if (!pre.existedBefore && existsNow) {
      changes[fullPath] = {
        relPath: pre.relPath,
        existedBefore: false,
        beforeBlob: null,
        action: "created",
      };
    } else if (pre.existedBefore && !existsNow) {
      changes[fullPath] = {
        relPath: pre.relPath,
        existedBefore: true,
        beforeBlob: pre.beforeBlob,
        beforeMode: pre.beforeMode,
        action: "deleted",
      };
    } else if (pre.existedBefore && existsNow) {
      const nowBuf = fs.readFileSync(fullPath);
      const nowHash = crypto.createHash("sha256").update(nowBuf).digest("hex");
      if (nowHash !== pre.beforeBlob) {
        changes[fullPath] = {
          relPath: pre.relPath,
          existedBefore: true,
          beforeBlob: pre.beforeBlob,
          beforeMode: pre.beforeMode,
          action: "modified",
        };
      }
    }
  }

  const data = loadConvCheckpoints(tracker.convId, customBaseDir);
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
  saveConvCheckpoints(tracker.convId, data, customBaseDir);

  return {
    turnIndex: tracker.turnIndex,
    changedCount: Object.keys(changes).length,
  };
}

export function getRollbackPreview(
  convId: string,
  fromTurnIndex: number,
  customBaseDir?: string
): {
  fromTurnIndex: number;
  hasRecordedTurns: boolean;
  files: Array<{
    fullPath: string;
    relPath: string;
    existedBefore: boolean;
    beforeBlob: string | null;
    beforeMode?: number;
    action: string;
    willDo: "restore" | "delete";
  }>;
} {
  const data = loadConvCheckpoints(convId, customBaseDir);
  const earliestPerFile = new Map<
    string,
    {
      fullPath: string;
      relPath: string;
      existedBefore: boolean;
      beforeBlob: string | null;
      beforeMode?: number;
      action: string;
      willDo: "restore" | "delete";
    }
  >();

  for (const turn of data.turns) {
    if (turn.turnIndex < fromTurnIndex) continue;
    for (const [fullPath, info] of Object.entries(turn.changes || {})) {
      if (!earliestPerFile.has(fullPath)) {
        earliestPerFile.set(fullPath, {
          fullPath,
          relPath: info.relPath || path.basename(fullPath),
          existedBefore: Boolean(info.existedBefore),
          beforeBlob: info.beforeBlob || null,
          beforeMode: info.beforeMode,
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

export function rollbackFromTurn(
  convId: string,
  fromTurnIndex: number,
  customBaseDir?: string
): { restoredFiles: string[]; deletedFiles: string[]; skippedFiles: string[] } {
  const preview = getRollbackPreview(convId, fromTurnIndex, customBaseDir);
  const restoredFiles: string[] = [];
  const deletedFiles: string[] = [];
  const skippedFiles: string[] = [];

  for (const item of preview.files) {
    try {
      if (!item.existedBefore) {
        if (fs.existsSync(item.fullPath)) {
          fs.unlinkSync(item.fullPath);
          deletedFiles.push(item.relPath);
        }
      } else {
        const buf = readBlob(item.beforeBlob, customBaseDir);
        if (buf !== null) {
          fs.mkdirSync(path.dirname(item.fullPath), { recursive: true });
          const tmp = `${item.fullPath}.pidev-rb.${process.pid}.${Date.now()}`;
          fs.writeFileSync(tmp, buf);
          if (item.beforeMode) {
            try {
              fs.chmodSync(tmp, item.beforeMode);
            } catch {
              // ignore on Windows
            }
          }
          fs.renameSync(tmp, item.fullPath);
          restoredFiles.push(item.relPath);
        } else {
          skippedFiles.push(item.relPath);
        }
      }
    } catch {
      skippedFiles.push(item.relPath);
    }
  }

  pruneCheckpointsFromTurn(convId, fromTurnIndex, customBaseDir);
  return { restoredFiles, deletedFiles, skippedFiles };
}

export function pruneCheckpointsFromTurn(
  convId: string,
  fromTurnIndex: number,
  customBaseDir?: string
): void {
  const data = loadConvCheckpoints(convId, customBaseDir);
  data.turns = data.turns.filter((t) => t.turnIndex < fromTurnIndex);
  saveConvCheckpoints(convId, data, customBaseDir);
}

export function deleteConversationCheckpoints(convId: string, customBaseDir?: string): void {
  const p = getConvCheckpointPath(convId, customBaseDir);
  try {
    if (fs.existsSync(p)) fs.unlinkSync(p);
  } catch {
    // ignore
  }
}
