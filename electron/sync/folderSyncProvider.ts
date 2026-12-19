import fs from "node:fs";
import path from "node:path";
import type { SyncProvider } from "./syncTypes.ts";

/**
 * Shared Folder Sync Provider (Dual-Boot Ubuntu/Windows NTFS/exFAT partition or local sync folder):
 * - Zero network dependency: reads/writes `usage__<machineId>.json` and `blueprint__*.json`
 *   directly on the mounted shared directory with LF normalization and atomic temp+rename fallback.
 */
export class FolderSyncProvider implements SyncProvider {
  readonly kind = "folder" as const;
  private readonly folderPath: string;

  constructor(folderPath: string) {
    this.folderPath = path.resolve(String(folderPath || "").trim());
  }

  private ensureDir(): string {
    if (!this.folderPath) {
      throw new Error("동기화 공유 폴더 경로가 지정되지 않았습니다.");
    }
    fs.mkdirSync(this.folderPath, { recursive: true });
    return this.folderPath;
  }

  async pushFiles(
    files: Record<string, string>
  ): Promise<{ remoteId?: string; syncedAt: number }> {
    const dir = this.ensureDir();
    for (const [rawName, content] of Object.entries(files)) {
      const safeName = path.basename(rawName);
      if (!safeName.endsWith(".json")) continue;
      const dest = path.join(dir, safeName);
      const normalizedLf = content.replace(/\r\n?/g, "\n");
      const tmp = path.join(dir, `.${safeName}.tmp.${process.pid}.${Date.now()}`);
      try {
        fs.writeFileSync(tmp, normalizedLf, "utf8");
        fs.renameSync(tmp, dest);
      } catch {
        // Fallback for certain NTFS/exFAT mount options where atomic rename over existing file raises EPERM
        try {
          if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
        } catch {
          // ignore
        }
        fs.writeFileSync(dest, normalizedLf, "utf8");
      }
    }
    return { remoteId: dir, syncedAt: Date.now() };
  }

  async pullAllFiles(): Promise<{
    files: Record<string, string>;
    notModified?: boolean;
    remoteId?: string;
  }> {
    if (!this.folderPath || !fs.existsSync(this.folderPath)) {
      return { files: {}, remoteId: this.folderPath };
    }
    const out: Record<string, string> = {};
    for (const ent of fs.readdirSync(this.folderPath, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      if (!ent.name.endsWith(".json")) continue;
      if (!ent.name.startsWith("usage__") && !ent.name.startsWith("blueprint__")) {
        continue;
      }
      try {
        const raw = fs.readFileSync(path.join(this.folderPath, ent.name), "utf8");
        out[ent.name] = raw.replace(/\r\n?/g, "\n");
      } catch {
        // skip locked or unreadable file
      }
    }
    return { files: out, remoteId: this.folderPath };
  }
}
