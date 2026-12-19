import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { EolStyle } from "../../src/types/pidevBridge.ts";
import { getPaths } from "../shared/paths.ts";
import { assertInsideWorkspace, detectBufferEol } from "../shared/workspaceStore.ts";

export interface CheckpointFileEntry {
  index: number;
  relPath: string;
  existed: boolean;
  eol: EolStyle;
  mode: number;
  size: number;
  sha256: string | null;
  backupFile: string | null;
}

export interface CheckpointManifest {
  version: 1;
  shotId: string;
  workspaceRoot: string;
  workspaceHash: string;
  createdAt: number;
  entries: CheckpointFileEntry[];
}

export function computeWorkspaceHash(workspaceRoot: string): string {
  const realRoot = fs.existsSync(workspaceRoot)
    ? fs.realpathSync(workspaceRoot)
    : path.resolve(workspaceRoot);
  return crypto.createHash("sha256").update(realRoot, "utf8").digest("hex").slice(0, 16);
}

function sanitizeShotDirName(shotId: string): string {
  const cleaned = shotId.replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new Error(`유효하지 않은 shotId: ${shotId}`);
  }
  return cleaned;
}

export class CheckpointManager {
  private readonly checkpointsRoot: string;
  private readonly fallbackRoots: string[];
  private readonly maxShotsPerWorkspace: number;

  constructor(
    checkpointsRoot?: string,
    maxShotsPerWorkspace = 30,
    fallbackRoots: string[] = []
  ) {
    this.checkpointsRoot =
      checkpointsRoot || path.join(getPaths().pidevDataDir, "checkpoints");
    this.fallbackRoots = fallbackRoots.filter((r) => r && r !== this.checkpointsRoot);
    this.maxShotsPerWorkspace = maxShotsPerWorkspace;
  }

  getBaseDir(): string {
    return this.checkpointsRoot;
  }

  getShotDir(workspaceRoot: string, shotId: string): string {
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const safeShot = sanitizeShotDirName(shotId);
    const primary = path.join(this.checkpointsRoot, wsHash, safeShot);
    if (fs.existsSync(path.join(primary, "manifest.json"))) return primary;
    for (const fb of this.fallbackRoots) {
      const cand = path.join(fb, wsHash, safeShot);
      if (fs.existsSync(path.join(cand, "manifest.json"))) return cand;
    }
    return primary;
  }

  hasCheckpoint(workspaceRoot: string, shotId: string): boolean {
    const shotDir = this.getShotDir(workspaceRoot, shotId);
    return fs.existsSync(path.join(shotDir, "manifest.json"));
  }

  createCheckpoint(
    workspaceRoot: string,
    shotId: string,
    targetRelPaths: string[]
  ): CheckpointManifest {
    const realRoot = fs.realpathSync(workspaceRoot);
    const wsHash = computeWorkspaceHash(realRoot);
    const shotDir = this.getShotDir(realRoot, shotId);
    const filesDir = path.join(shotDir, "files");

    fs.rmSync(shotDir, { recursive: true, force: true });
    fs.mkdirSync(filesDir, { recursive: true });

    const uniqueRels: string[] = [];
    const seen = new Set<string>();
    for (const rawRel of targetRelPaths) {
      const { normalizedRel } = assertInsideWorkspace(realRoot, rawRel);
      if (normalizedRel && !seen.has(normalizedRel)) {
        seen.add(normalizedRel);
        uniqueRels.push(normalizedRel);
      }
    }
    uniqueRels.sort((a, b) => a.localeCompare(b));

    const entries: CheckpointFileEntry[] = [];

    for (let idx = 0; idx < uniqueRels.length; idx++) {
      const relPath = uniqueRels[idx];
      const { fullPath } = assertInsideWorkspace(realRoot, relPath);
      const existed = fs.existsSync(fullPath) && fs.statSync(fullPath).isFile();

      if (existed) {
        const stat = fs.statSync(fullPath);
        const rawBuf = fs.readFileSync(fullPath);
        const eol = detectBufferEol(rawBuf);
        const sha256 = crypto.createHash("sha256").update(rawBuf).digest("hex");
        const backupRel = path.posix.join("files", `${idx}.bin`);
        fs.writeFileSync(path.join(shotDir, backupRel), rawBuf);

        entries.push({
          index: idx,
          relPath,
          existed: true,
          eol,
          mode: stat.mode,
          size: rawBuf.length,
          sha256,
          backupFile: backupRel,
        });
      } else {
        entries.push({
          index: idx,
          relPath,
          existed: false,
          eol: "LF",
          mode: 0o644,
          size: 0,
          sha256: null,
          backupFile: null,
        });
      }
    }

    const manifest: CheckpointManifest = {
      version: 1,
      shotId,
      workspaceRoot: realRoot,
      workspaceHash: wsHash,
      createdAt: Date.now(),
      entries,
    };

    const manifestPath = path.join(shotDir, "manifest.json");
    const tmpManifest = `${manifestPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpManifest, JSON.stringify(manifest, null, 2) + "\n", "utf8");
    fs.renameSync(tmpManifest, manifestPath);

    this.pruneOldCheckpoints(realRoot);
    return manifest;
  }

  readManifest(workspaceRoot: string, shotId: string): CheckpointManifest {
    const shotDir = this.getShotDir(workspaceRoot, shotId);
    const manifestPath = path.join(shotDir, "manifest.json");
    if (!fs.existsSync(manifestPath)) {
      throw new Error(`체크포인트를 찾을 수 없습니다 (${shotId})`);
    }
    return JSON.parse(fs.readFileSync(manifestPath, "utf8")) as CheckpointManifest;
  }

  rollback(
    workspaceRoot: string,
    shotId: string
  ): { restored: string[]; deleted: string[] } {
    const realRoot = fs.realpathSync(workspaceRoot);
    const shotDir = this.getShotDir(realRoot, shotId);
    const manifest = this.readManifest(realRoot, shotId);

    const restored: string[] = [];
    const deleted: string[] = [];

    for (const entry of manifest.entries) {
      const { fullPath, normalizedRel } = assertInsideWorkspace(realRoot, entry.relPath);

      if (entry.existed) {
        if (!entry.backupFile) {
          throw new Error(`백업 파일 메타데이터가 누락되었습니다: ${normalizedRel}`);
        }
        const backupFull = path.join(shotDir, entry.backupFile);
        if (!fs.existsSync(backupFull)) {
          throw new Error(`백업 바이너리가 존재하지 않습니다: ${normalizedRel}`);
        }
        const origBytes = fs.readFileSync(backupFull);
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        const tmpRestore = `${fullPath}.pidev-rb.${process.pid}.${Date.now()}`;
        fs.writeFileSync(tmpRestore, origBytes);
        try {
          fs.chmodSync(tmpRestore, entry.mode);
        } catch {
          // ignore chmod on Windows/FAT
        }
        fs.renameSync(tmpRestore, fullPath);
        restored.push(normalizedRel);
      } else {
        if (fs.existsSync(fullPath)) {
          fs.unlinkSync(fullPath);
          deleted.push(normalizedRel);
          this.cleanupEmptyParentDirs(realRoot, path.dirname(fullPath));
        }
      }
    }

    return { restored, deleted };
  }

  private cleanupEmptyParentDirs(realRoot: string, startDir: string): void {
    let cur = startDir;
    while (cur !== realRoot && cur.startsWith(realRoot + path.sep)) {
      try {
        const items = fs.readdirSync(cur);
        if (items.length === 0) {
          fs.rmdirSync(cur);
          cur = path.dirname(cur);
        } else {
          break;
        }
      } catch {
        break;
      }
    }
  }

  pruneOldCheckpoints(workspaceRoot: string): void {
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const wsCheckpointDir = path.join(this.checkpointsRoot, wsHash);
    if (!fs.existsSync(wsCheckpointDir)) return;

    const shots: Array<{ dir: string; createdAt: number }> = [];
    for (const ent of fs.readdirSync(wsCheckpointDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const full = path.join(wsCheckpointDir, ent.name);
      const manifestPath = path.join(full, "manifest.json");
      let createdAt = 0;
      try {
        if (fs.existsSync(manifestPath)) {
          const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
            createdAt?: number;
          };
          createdAt = Number(parsed.createdAt || 0);
        } else {
          createdAt = fs.statSync(full).mtimeMs;
        }
      } catch {
        createdAt = 0;
      }
      shots.push({ dir: full, createdAt });
    }

    if (shots.length <= this.maxShotsPerWorkspace) return;
    shots.sort((a, b) => b.createdAt - a.createdAt);
    for (const stale of shots.slice(this.maxShotsPerWorkspace)) {
      try {
        fs.rmSync(stale.dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}
