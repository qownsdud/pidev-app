import { spawnSync } from "node:child_process";
import type { SyncProvider } from "./syncTypes.ts";

export function tryReadGhCliToken(): string {
  try {
    const res = spawnSync("gh", ["auth", "token"], {
      encoding: "utf8",
      timeout: 3000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (res.status === 0 && res.stdout.trim()) {
      return res.stdout.trim();
    }
  } catch {
    // gh CLI not installed or not signed in
  }
  return "";
}

export interface GistSyncProviderOptions {
  token: string;
  gistId?: string;
  apiBaseUrl?: string;
  initialEtag?: string | null;
  onGistIdCreated?: (newGistId: string) => void;
  onEtagUpdated?: (etag: string | null) => void;
}

const PIDEV_GIST_DESCRIPTION = "pidev-app Async Sync Mailbox (Usage & Blueprint Handover — Secret)";

interface GistApiResponse {
  id?: string;
  description?: string;
  public?: boolean;
  files?: Record<
    string,
    {
      filename?: string;
      content?: string;
      truncated?: boolean;
      raw_url?: string;
    } | null
  >;
}

/**
 * GitHub Secret Gist Sync Provider (`public: false`):
 * - Zero external binaries (`rclone`, FUSE, etc.): pure Node built-in `fetch` on Ubuntu & Windows.
 * - Uses `ETag` / `If-None-Match` conditional GETs so unchanged polls consume 0 GitHub API rate-limit quota.
 * - Strictly updates only caller's own `usage__<machineId>.json` / `blueprint__*.json` keys (`Write-Own`)
 *   via PATCH so sibling machines' files in the same Gist are never overwritten.
 */
export class GistSyncProvider implements SyncProvider {
  readonly kind = "gist" as const;
  private readonly token: string;
  private gistId: string;
  private readonly apiBaseUrl: string;
  private readonly onGistIdCreated?: (newGistId: string) => void;
  private readonly onEtagUpdated?: (etag: string | null) => void;
  private lastEtag: string | null = null;

  constructor(opts: GistSyncProviderOptions) {
    this.token = (opts.token || "").trim() || tryReadGhCliToken();
    this.gistId = (opts.gistId || "").trim();
    this.apiBaseUrl = (opts.apiBaseUrl || "https://api.github.com").replace(/\/+$/, "");
    this.lastEtag = opts.initialEtag || null;
    this.onGistIdCreated = opts.onGistIdCreated;
    this.onEtagUpdated = opts.onEtagUpdated;
  }

  private buildHeaders(extra: Record<string, string> = {}): Record<string, string> {
    if (!this.token) {
      throw new Error(
        "GitHub Gist 토큰이 설정되지 않았습니다 (설정에서 Gist 토큰을 입력하거나 `gh auth login`을 수행하세요)."
      );
    }
    return {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${this.token}`,
      "User-Agent": "pidev-app-async-sync/1.0",
      "X-GitHub-Api-Version": "2022-11-28",
      ...extra,
    };
  }

  /**
   * Finds an existing secret pidev-app mailbox Gist on this GitHub account
   * so a second PC connecting with the same GitHub account automatically joins the same PC group.
   */
  private async discoverExistingMailboxGist(signal?: AbortSignal): Promise<string> {
    if (this.gistId) return this.gistId;
    try {
      const res = await fetch(`${this.apiBaseUrl}/gists?per_page=30`, {
        method: "GET",
        headers: this.buildHeaders(),
        signal: signal || AbortSignal.timeout(8_000),
      });
      if (!res.ok) return "";
      const list = (await res.json()) as GistApiResponse[];
      if (!Array.isArray(list)) return "";
      const match = list.find(
        (g) =>
          g &&
          g.id &&
          g.public === false &&
          typeof g.description === "string" &&
          g.description.includes("pidev-app Async Sync Mailbox")
      );
      if (match?.id) {
        this.gistId = match.id;
        this.onGistIdCreated?.(match.id);
        return match.id;
      }
    } catch {
      // Non-fatal: fall back to creating a new mailbox Gist
    }
    return "";
  }

  async pushFiles(
    files: Record<string, string>,
    signal?: AbortSignal
  ): Promise<{ remoteId?: string; syncedAt: number }> {
    const entries = Object.entries(files).filter(([k, v]) => k && typeof v === "string");
    if (entries.length === 0) {
      return { remoteId: this.gistId || undefined, syncedAt: Date.now() };
    }

    if (!this.gistId) {
      await this.discoverExistingMailboxGist(signal);
    }

    const gistFilesPayload: Record<string, { content: string }> = {};
    for (const [name, content] of entries) {
      gistFilesPayload[name] = { content };
    }

    const isCreate = !this.gistId;
    const url = isCreate
      ? `${this.apiBaseUrl}/gists`
      : `${this.apiBaseUrl}/gists/${encodeURIComponent(this.gistId)}`;

    const body = isCreate
      ? {
          description: PIDEV_GIST_DESCRIPTION,
          public: false,
          files: gistFilesPayload,
        }
      : {
          files: gistFilesPayload,
        };

    const res = await fetch(url, {
      method: isCreate ? "POST" : "PATCH",
      headers: this.buildHeaders({ "Content-Type": "application/json; charset=utf-8" }),
      body: JSON.stringify(body),
      signal: signal || AbortSignal.timeout(12_000),
    });

    if (!res.ok) {
      const errTxt = await res.text().catch(() => "");
      throw new Error(`GitHub Gist 업로드 실패 (HTTP ${res.status}): ${errTxt.slice(0, 200)}`);
    }

    const data = (await res.json()) as GistApiResponse;
    if (data.id && data.id !== this.gistId) {
      this.gistId = data.id;
      this.onGistIdCreated?.(data.id);
    }
    // Reset ETag so next pull reflects newly patched peer view
    this.lastEtag = null;
    this.onEtagUpdated?.(null);

    return {
      remoteId: this.gistId,
      syncedAt: Date.now(),
    };
  }

  async pullAllFiles(
    signal?: AbortSignal
  ): Promise<{ files: Record<string, string>; notModified?: boolean; remoteId?: string }> {
    if (!this.gistId) {
      await this.discoverExistingMailboxGist(signal);
    }
    if (!this.gistId) {
      return { files: {}, remoteId: undefined };
    }

    const extraHeaders: Record<string, string> = {};
    if (this.lastEtag) {
      extraHeaders["If-None-Match"] = this.lastEtag;
    }

    const res = await fetch(
      `${this.apiBaseUrl}/gists/${encodeURIComponent(this.gistId)}`,
      {
        method: "GET",
        headers: this.buildHeaders(extraHeaders),
        signal: signal || AbortSignal.timeout(12_000),
      }
    );

    if (res.status === 304) {
      return { files: {}, notModified: true, remoteId: this.gistId };
    }

    if (!res.ok) {
      const errTxt = await res.text().catch(() => "");
      throw new Error(`GitHub Gist 다운로드 실패 (HTTP ${res.status}): ${errTxt.slice(0, 200)}`);
    }

    const etag = res.headers.get("etag");
    if (etag) {
      this.lastEtag = etag;
      this.onEtagUpdated?.(etag);
    }

    const data = (await res.json()) as GistApiResponse;
    const out: Record<string, string> = {};

    for (const [key, meta] of Object.entries(data.files || {})) {
      if (!meta) continue;
      const filename = meta.filename || key;
      if (
        !filename.startsWith("usage__") &&
        !filename.startsWith("blueprint__") &&
        !filename.startsWith("pc__")
      ) {
        continue;
      }
      if (meta.truncated && meta.raw_url) {
        const rawRes = await fetch(meta.raw_url, {
          headers: this.buildHeaders(),
          signal: signal || AbortSignal.timeout(10_000),
        });
        if (rawRes.ok) {
          out[filename] = await rawRes.text();
        }
      } else if (typeof meta.content === "string") {
        out[filename] = meta.content;
      }
    }

    return { files: out, remoteId: this.gistId };
  }
}
