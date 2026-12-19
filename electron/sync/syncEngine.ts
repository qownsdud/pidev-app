import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { countBySeverity, loadAuditReport } from "../auditor/auditService.ts";
import {
  parseAllowedScope,
  readPidevDocs,
  writePidevDoc,
} from "../auditor/pidevStateSync.ts";
import { getSessionsDir } from "../compat/conversationStore.ts";
import { computeLocalMachineId } from "../daemon/hostGateway.ts";
import { decryptSecretString, encryptSecretString } from "../daemon/secretStore.ts";
import { getPaths } from "../shared/paths.ts";
import { FolderSyncProvider } from "./folderSyncProvider.ts";
import { GistSyncProvider, tryReadGhCliToken } from "./gistSyncProvider.ts";
import {
  type BlueprintHandoverDocument,
  type MachineTelemetrySummary,
  type MachineUsageDocument,
  type PeerMachineRegistryDocument,
  type SyncConfigData,
  type SyncProvider,
  type SyncProviderKind,
  type UsageRollupBucket,
  addUsageBuckets,
  createEmptyUsageBucket,
  normalizePosixLfText,
  normalizePosixRelPath,
} from "./syncTypes.ts";

interface LocalSyncStateFile {
  version: 1;
  dirty: boolean;
  dirtyUsage: boolean;
  dirtyBlueprints: Record<string, BlueprintHandoverDocument>;
  usage: MachineUsageDocument;
  backfilledCompleted: boolean;
}

interface PeersCacheFile {
  version: 1;
  lastSyncedAt: number | null;
  lastError: string | null;
  lastEtag?: string | null;
  machines: Record<string, MachineUsageDocument>;
  blueprints: Record<string, BlueprintHandoverDocument>;
  registry?: Record<string, PeerMachineRegistryDocument>;
}

function toDateKey(ts: number): string {
  const d = new Date(ts || Date.now());
  return d.toISOString().slice(0, 10); // YYYY-MM-DD
}

function toMonthKey(ts: number): string {
  return toDateKey(ts).slice(0, 7); // YYYY-MM
}

function atomicWriteJson(filePath: string, obj: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

function computeRepoSlug(workspaceRoot: string): string {
  const baseName = path
    .basename(workspaceRoot)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  try {
    const remoteRes = spawnSync("git", ["config", "--get", "remote.origin.url"], {
      cwd: workspaceRoot,
      encoding: "utf8",
      timeout: 3000,
      windowsHide: true,
    });
    if (remoteRes.status === 0 && remoteRes.stdout.trim()) {
      const url = remoteRes.stdout.trim().replace(/\.git$/i, "");
      const m = url.match(/[:/]([^/:]+\/[^/:]+)$/);
      if (m) {
        return m[1]
          .toLowerCase()
          .replace(/[^a-z0-9._-]+/g, "__")
          .slice(0, 64);
      }
    }
  } catch {
    // fallback to folder basename
  }
  return baseName || "workspace";
}

function readGitBranchAndHead(workspaceRoot: string): {
  branch: string | null;
  headCommit: string | null;
} {
  try {
    const br = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: workspaceRoot,
      encoding: "utf8",
      timeout: 3000,
      windowsHide: true,
    });
    const hd = spawnSync("git", ["rev-parse", "--short=12", "HEAD"], {
      cwd: workspaceRoot,
      encoding: "utf8",
      timeout: 3000,
      windowsHide: true,
    });
    return {
      branch: br.status === 0 && br.stdout.trim() ? br.stdout.trim() : null,
      headCommit: hd.status === 0 && hd.stdout.trim() ? hd.stdout.trim() : null,
    };
  } catch {
    return { branch: null, headCommit: null };
  }
}

export class AsyncSyncEngine {
  private readonly syncDir: string;
  private readonly configPath: string;
  private readonly localStatePath: string;
  private readonly peersCachePath: string;

  private config: SyncConfigData;
  private localState: LocalSyncStateFile;
  private peersCache: PeersCacheFile;
  private debounceTimer: NodeJS.Timeout | null = null;
  private peerPollTimer: NodeJS.Timeout | null = null;
  private inflightSync: Promise<{ ok: boolean; syncedAt: number | null; error?: string }> | null =
    null;
  private localEndpoint: {
    address: string;
    transport: "lan" | "tailscale" | "ssh";
    pairingToken?: string;
    owner?: string;
  } | null = null;
  private pcPublished = false;
  private gistReconciled = false;
  private onPeersDiscovered: ((peers: PeerMachineRegistryDocument[]) => void) | null = null;

  setLocalDaemonEndpoint(info: {
    address: string;
    transport: "lan" | "tailscale" | "ssh";
    pairingToken?: string;
    owner?: string;
  } | null): void {
    this.localEndpoint = info;
    this.pcPublished = false;
    if (info && this.config.provider !== "none") {
      this.localState.dirty = true;
      this.saveLocalState();
      // Port is random per launch: publish the fresh address right away so peers never see a stale one.
      const t = setTimeout(() => {
        void this.syncNow().catch(() => undefined);
      }, 1500);
      t.unref?.();
    }
  }

  setPeerRegistryListener(fn: (peers: PeerMachineRegistryDocument[]) => void): void {
    this.onPeersDiscovered = fn;
    const cached = Object.values(this.peersCache.registry || {}).filter(
      (p) => p && p.machineId && p.machineId !== this.config.machineId
    );
    if (cached.length > 0) {
      fn(cached);
    }
  }

  constructor(opts: { customSyncDir?: string; machineIdOverride?: string } = {}) {
    const baseData = process.env.PIDEV_TEST_CONFIG_DIR || getPaths().pidevDataDir;
    this.syncDir = opts.customSyncDir || path.join(baseData, "sync");
    fs.mkdirSync(this.syncDir, { recursive: true });

    this.configPath = path.join(this.syncDir, "sync-config.json");
    this.localStatePath = path.join(this.syncDir, "local-state.json");
    this.peersCachePath = path.join(this.syncDir, "peers-cache.json");

    const defaultMachineId = opts.machineIdOverride || computeLocalMachineId();
    this.config = this.loadConfig(defaultMachineId);
    this.localState = this.loadLocalState(this.config.machineId, this.config.machineLabel);
    this.peersCache = this.loadPeersCache();

    if (!this.localState.backfilledCompleted) {
      this.backfillFromExistingSessionJsonl();
    }
  }

  private loadConfig(defaultMachineId: string): SyncConfigData {
    const fallback: SyncConfigData = {
      version: 1,
      provider: "none",
      machineId: defaultMachineId,
      machineLabel: `${os.hostname()} (${process.platform})`,
      shareBlueprints: true,
      idleDebounceSec: 60,
      gistId: "",
      encryptedGistToken: "",
      folderPath: "",
    };
    if (!fs.existsSync(this.configPath)) return fallback;
    try {
      const raw = JSON.parse(fs.readFileSync(this.configPath, "utf8")) as Partial<SyncConfigData>;
      return {
        ...fallback,
        ...raw,
        machineId: raw.machineId || defaultMachineId,
      };
    } catch {
      return fallback;
    }
  }

  private loadLocalState(machineId: string, machineLabel: string): LocalSyncStateFile {
    const emptyUsage: MachineUsageDocument = {
      schemaVersion: 1,
      machineId,
      machineLabel,
      platform: process.platform,
      updatedAt: Date.now(),
      daily: {},
      monthly: {},
      totals: createEmptyUsageBucket(),
    };
    if (!fs.existsSync(this.localStatePath)) {
      return {
        version: 1,
        dirty: false,
        dirtyUsage: false,
        dirtyBlueprints: {},
        usage: emptyUsage,
        backfilledCompleted: false,
      };
    }
    try {
      const raw = JSON.parse(
        fs.readFileSync(this.localStatePath, "utf8")
      ) as Partial<LocalSyncStateFile>;
      return {
        version: 1,
        dirty: Boolean(raw.dirty),
        dirtyUsage: Boolean(raw.dirtyUsage),
        dirtyBlueprints: raw.dirtyBlueprints || {},
        usage: raw.usage
          ? {
              ...emptyUsage,
              ...raw.usage,
              machineId,
              machineLabel,
            }
          : emptyUsage,
        backfilledCompleted: Boolean(raw.backfilledCompleted),
      };
    } catch {
      return {
        version: 1,
        dirty: false,
        dirtyUsage: false,
        dirtyBlueprints: {},
        usage: emptyUsage,
        backfilledCompleted: false,
      };
    }
  }

  private loadPeersCache(): PeersCacheFile {
    const fallback: PeersCacheFile = {
      version: 1,
      lastSyncedAt: null,
      lastError: null,
      machines: {},
      blueprints: {},
    };
    if (!fs.existsSync(this.peersCachePath)) return fallback;
    try {
      const raw = JSON.parse(
        fs.readFileSync(this.peersCachePath, "utf8")
      ) as Partial<PeersCacheFile>;
      return {
        version: 1,
        lastSyncedAt: typeof raw.lastSyncedAt === "number" ? raw.lastSyncedAt : null,
        lastError: typeof raw.lastError === "string" ? raw.lastError : null,
        lastEtag: typeof raw.lastEtag === "string" ? raw.lastEtag : null,
        machines: raw.machines || {},
        blueprints: raw.blueprints || {},
      };
    } catch {
      return fallback;
    }
  }

  private saveConfig(): void {
    atomicWriteJson(this.configPath, this.config);
  }

  private saveLocalState(): void {
    atomicWriteJson(this.localStatePath, this.localState);
  }

  private savePeersCache(): void {
    atomicWriteJson(this.peersCachePath, this.peersCache);
  }

  /**
   * One-time lightweight backfill from existing local `~/.config/open-harness/sessions/*.jsonl`
   * so historical per-day/per-month stats are immediately populated without re-scanning on every request.
   */
  private backfillFromExistingSessionJsonl(): void {
    try {
      const dir = getSessionsDir();
      if (fs.existsSync(dir)) {
        const seen = new Set<string>();
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          if (!ent.isFile() || !ent.name.endsWith(".jsonl")) continue;
          const full = path.join(dir, ent.name);
          const content = fs.readFileSync(full, "utf8");
          for (const line of content.split("\n")) {
            if (!line.trim()) continue;
            try {
              const rec = JSON.parse(line) as {
                id?: string;
                timestamp?: string | number;
                message?: { usage?: Record<string, number>; timestamp?: number };
              };
              const u = rec.message?.usage;
              if (!u) continue;
              const inp = Number(u.input || 0);
              const out = Number(u.output || 0);
              const cacheR = Number(u.cacheRead || 0);
              const total = Number(u.totalTokens) || inp + out + cacheR;
              if (!total) continue;
              const key = rec.id || `${ent.name}:${rec.timestamp}:${total}`;
              if (seen.has(key)) continue;
              seen.add(key);

              const tsNum =
                typeof rec.message?.timestamp === "number"
                  ? rec.message.timestamp
                  : typeof rec.timestamp === "string"
                    ? Date.parse(rec.timestamp) || Date.now()
                    : Number(rec.timestamp) || Date.now();
              this.applyUsageIncrementInMemory(
                {
                  inputTokens: inp,
                  outputTokens: out,
                  cacheReadTokens: cacheR,
                  totalTokens: total,
                  requests: 1,
                  audits: 0,
                },
                tsNum
              );
            } catch {
              // skip malformed line
            }
          }
        }
      }
    } catch {
      // non-fatal
    }
    this.localState.backfilledCompleted = true;
    this.saveLocalState();
  }

  private pruneRollupWindows(): void {
    const dayKeys = Object.keys(this.localState.usage.daily).sort();
    while (dayKeys.length > 90) {
      const oldest = dayKeys.shift()!;
      delete this.localState.usage.daily[oldest];
    }
    const monthKeys = Object.keys(this.localState.usage.monthly).sort();
    while (monthKeys.length > 24) {
      const oldest = monthKeys.shift()!;
      delete this.localState.usage.monthly[oldest];
    }
  }

  private applyUsageIncrementInMemory(delta: Partial<UsageRollupBucket>, ts = Date.now()): void {
    const dKey = toDateKey(ts);
    const mKey = toMonthKey(ts);
    const u = this.localState.usage;
    u.daily[dKey] = addUsageBuckets(u.daily[dKey] || createEmptyUsageBucket(), delta);
    u.monthly[mKey] = addUsageBuckets(u.monthly[mKey] || createEmptyUsageBucket(), delta);
    u.totals = addUsageBuckets(u.totals || createEmptyUsageBucket(), delta);
    u.updatedAt = Date.now();
    this.pruneRollupWindows();
  }

  /**
   * 0ms Local-First Turn Usage Recorder (`dirty = true` + 60s idle debounce).
   */
  recordTurnUsageLocalFirst(params: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    totalTokens: number;
    timestamp?: number;
  }): void {
    if (
      params.inputTokens <= 0 &&
      params.outputTokens <= 0 &&
      params.cacheReadTokens <= 0 &&
      params.totalTokens <= 0
    ) {
      return;
    }
    this.applyUsageIncrementInMemory(
      {
        inputTokens: params.inputTokens,
        outputTokens: params.outputTokens,
        cacheReadTokens: params.cacheReadTokens,
        totalTokens:
          params.totalTokens || params.inputTokens + params.outputTokens + params.cacheReadTokens,
        requests: 1,
      },
      params.timestamp || Date.now()
    );
    this.localState.dirty = true;
    this.localState.dirtyUsage = true;
    this.saveLocalState();
    this.scheduleIdleDebounceSync();
  }

  /**
   * 0ms Local-First Audit & Blueprint Handover Recorder (strictly excludes chat history & uncommitted code!).
   */
  recordBlueprintAndAuditLocalFirst(
    workspaceRoot: string,
    opts: { incrementAuditCount?: boolean } = {}
  ): BlueprintHandoverDocument | null {
    if (opts.incrementAuditCount) {
      this.applyUsageIncrementInMemory({ audits: 1 }, Date.now());
      this.localState.dirty = true;
      this.localState.dirtyUsage = true;
    }

    if (!workspaceRoot || !fs.existsSync(workspaceRoot)) {
      if (opts.incrementAuditCount) {
        this.saveLocalState();
        this.scheduleIdleDebounceSync();
      }
      return null;
    }

    const realRoot = fs.realpathSync(workspaceRoot);
    const docs = readPidevDocs(realRoot);
    const decisionsNorm = normalizePosixLfText(docs.decisions);
    const taskNorm = normalizePosixLfText(docs.task);
    const allowedScope = parseAllowedScope(taskNorm).map(normalizePosixRelPath);
    const { branch, headCommit } = readGitBranchAndHead(realRoot);
    const latestReport = loadAuditReport(realRoot);

    const repoSlug = computeRepoSlug(realRoot);
    const bpDoc: BlueprintHandoverDocument = {
      schemaVersion: 1,
      repoSlug,
      machineId: this.config.machineId,
      machineLabel: this.config.machineLabel,
      branch,
      headCommit,
      updatedAt: Date.now(),
      decisionsMd: decisionsNorm,
      taskMd: taskNorm,
      allowedScope,
      latestAudit: latestReport
        ? {
            auditId: latestReport.id,
            createdAt: latestReport.createdAt,
            verdict: latestReport.parsed.verdict,
            planCompliance: latestReport.parsed.planCompliance,
            counts: countBySeverity(latestReport.parsed.findings),
          }
        : null,
    };

    if (this.config.shareBlueprints) {
      this.localState.dirtyBlueprints[repoSlug] = bpDoc;
      this.localState.dirty = true;
    }
    this.saveLocalState();
    this.scheduleIdleDebounceSync();
    return bpDoc;
  }

  private scheduleIdleDebounceSync(): void {
    if (this.config.provider === "none") return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    const waitMs = Math.max(2_000, (this.config.idleDebounceSec || 60) * 1000);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.syncNow();
    }, waitMs);
    this.debounceTimer.unref?.();
  }

  private createActiveProvider(): SyncProvider | null {
    if (this.config.provider === "folder") {
      if (!this.config.folderPath.trim()) return null;
      return new FolderSyncProvider(this.config.folderPath);
    }
    if (this.config.provider === "gist") {
      const decToken = decryptSecretString(this.config.encryptedGistToken);
      return new GistSyncProvider({
        token: decToken,
        gistId: this.config.gistId,
        apiBaseUrl: this.config.gistApiBaseUrl,
        initialEtag: this.peersCache.lastEtag || null,
        onGistIdCreated: (newId) => {
          this.config.gistId = newId;
          this.saveConfig();
        },
        onEtagUpdated: (etag) => {
          this.peersCache.lastEtag = etag;
        },
      });
    }
    return null;
  }

  updateConfig(patch: {
    provider?: SyncProviderKind;
    machineLabel?: string;
    shareBlueprints?: boolean;
    idleDebounceSec?: number;
    gistId?: string;
    gistToken?: string;
    gistApiBaseUrl?: string;
    folderPath?: string;
  }): SyncConfigData {
    if (patch.provider) this.config.provider = patch.provider;
    if (typeof patch.machineLabel === "string" && patch.machineLabel.trim()) {
      this.config.machineLabel = patch.machineLabel.trim();
      this.localState.usage.machineLabel = this.config.machineLabel;
    }
    if (typeof patch.shareBlueprints === "boolean") {
      this.config.shareBlueprints = patch.shareBlueprints;
    }
    if (typeof patch.idleDebounceSec === "number" && patch.idleDebounceSec >= 1) {
      this.config.idleDebounceSec = Math.floor(patch.idleDebounceSec);
    }
    if (typeof patch.gistId === "string") {
      this.config.gistId = patch.gistId.trim();
    }
    if (typeof patch.gistApiBaseUrl === "string") {
      this.config.gistApiBaseUrl = patch.gistApiBaseUrl.trim() || undefined;
    }
    if (typeof patch.gistToken === "string") {
      this.config.encryptedGistToken = patch.gistToken.trim()
        ? encryptSecretString(patch.gistToken.trim())
        : "";
    }
    if (typeof patch.folderPath === "string") {
      this.config.folderPath = patch.folderPath.trim();
    }

    // Mark local usage dirty when first enabling a provider so existing totals upload immediately
    if (this.config.provider !== "none") {
      this.localState.dirty = true;
      this.localState.dirtyUsage = true;
    }
    this.saveConfig();
    this.saveLocalState();
    return this.getPublicConfigView();
  }

  getPublicConfigView(): SyncConfigData & { hasGistToken: boolean; ghCliTokenAvailable: boolean } {
    const hasStoredToken = Boolean(decryptSecretString(this.config.encryptedGistToken));
    const ghAvail = Boolean(tryReadGhCliToken());
    return {
      ...this.config,
      encryptedGistToken: "",
      hasGistToken: hasStoredToken || ghAvail,
      ghCliTokenAvailable: ghAvail,
    };
  }

  /**
   * Executes `Write-Own` upload of dirty local documents followed by `Read-All` peer download.
   */
  async syncNow(opts: {
    activeWorkspaceRoot?: string | null;
    pushOnly?: boolean;
    signal?: AbortSignal;
  } = {}): Promise<{ ok: boolean; syncedAt: number | null; error?: string }> {
    if (this.inflightSync) return this.inflightSync;

    this.inflightSync = (async () => {
      if (opts.activeWorkspaceRoot && this.config.shareBlueprints) {
        this.recordBlueprintAndAuditLocalFirst(opts.activeWorkspaceRoot);
      }

      const provider = this.createActiveProvider();
      if (!provider) {
        return { ok: true, syncedAt: this.peersCache.lastSyncedAt };
      }

      try {
        if (provider instanceof GistSyncProvider && !this.gistReconciled) {
          const rec = await provider.reconcileCanonicalGist(opts.signal);
          if (rec.ok) this.gistReconciled = true;
          if (rec.changed) {
            this.peersCache.lastEtag = null;
            this.localState.dirty = true;
            this.pcPublished = false;
            this.saveLocalState();
          }
        }

        // 1. Write-Own: push ONLY `usage__<this.machineId>.json` and `blueprint__<repo>__<this.machineId>.json`
        const needPcPublish = Boolean(this.localEndpoint?.address) && !this.pcPublished;
        if (this.localState.dirty || needPcPublish) {
          const outgoing: Record<string, string> = {};
          const ownUsageName = `usage__${this.config.machineId}.json`;
          outgoing[ownUsageName] = JSON.stringify(this.localState.usage, null, 2) + "\n";

          if (this.config.shareBlueprints) {
            for (const [slug, bp] of Object.entries(this.localState.dirtyBlueprints)) {
              const bpFile = `blueprint__${slug}__${this.config.machineId}.json`;
              outgoing[bpFile] = JSON.stringify(bp, null, 2) + "\n";
            }
          }

          if (this.localEndpoint?.address) {
            const pcDoc: PeerMachineRegistryDocument = {
              schemaVersion: 1,
              machineId: this.config.machineId,
              machineLabel: this.config.machineLabel,
              platform: process.platform,
              owner: this.localEndpoint.owner || os.userInfo().username || "user",
              address: this.localEndpoint.address,
              transport: this.localEndpoint.transport,
              pairingToken: this.localEndpoint.pairingToken,
              updatedAt: Date.now(),
            };
            outgoing[`pc__${this.config.machineId}.json`] = JSON.stringify(pcDoc, null, 2) + "\n";
          }

          await provider.pushFiles(outgoing, opts.signal);
          if (outgoing[`pc__${this.config.machineId}.json`]) this.pcPublished = true;
          this.localState.dirty = false;
          this.localState.dirtyUsage = false;
          this.localState.dirtyBlueprints = {};
          this.saveLocalState();
        }

        if (opts.pushOnly) {
          const now = Date.now();
          this.peersCache.lastSyncedAt = now;
          this.peersCache.lastError = null;
          this.savePeersCache();
          return { ok: true, syncedAt: now };
        }

        // 2. Read-All: pull all `usage__*.json` and `blueprint__*.json` across all machines/OSes
        const pulled = await provider.pullAllFiles(opts.signal);
        if (!pulled.notModified) {
          const nextMachines: Record<string, MachineUsageDocument> = {
            ...this.peersCache.machines,
          };
          const nextBlueprints: Record<string, BlueprintHandoverDocument> = {
            ...this.peersCache.blueprints,
          };
          const nextRegistry: Record<string, PeerMachineRegistryDocument> = {
            ...(this.peersCache.registry || {}),
          };

          for (const [filename, rawJson] of Object.entries(pulled.files)) {
            try {
              if (filename.startsWith("usage__")) {
                const doc = JSON.parse(rawJson) as MachineUsageDocument;
                if (doc && doc.machineId && doc.schemaVersion === 1) {
                  nextMachines[doc.machineId] = doc;
                }
              } else if (filename.startsWith("blueprint__")) {
                const bp = JSON.parse(rawJson) as BlueprintHandoverDocument;
                if (bp && bp.repoSlug && bp.schemaVersion === 1) {
                  const prev = nextBlueprints[bp.repoSlug];
                  if (!prev || (bp.updatedAt || 0) >= (prev.updatedAt || 0)) {
                    nextBlueprints[bp.repoSlug] = bp;
                  }
                }
              } else if (filename.startsWith("pc__")) {
                const pc = JSON.parse(rawJson) as PeerMachineRegistryDocument;
                if (pc && pc.machineId && pc.address && pc.schemaVersion === 1) {
                  nextRegistry[pc.machineId] = pc;
                }
              }
            } catch {
              // ignore malformed peer file
            }
          }

          this.peersCache.machines = nextMachines;
          this.peersCache.blueprints = nextBlueprints;
          this.peersCache.registry = nextRegistry;

          if (this.onPeersDiscovered) {
            const peerList = Object.values(nextRegistry).filter(
              (p) => p.machineId !== this.config.machineId
            );
            this.onPeersDiscovered(peerList);
          }
        }

        const now = Date.now();
        this.peersCache.lastSyncedAt = now;
        this.peersCache.lastError = null;
        this.savePeersCache();
        return { ok: true, syncedAt: now };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.peersCache.lastError = msg;
        this.savePeersCache();
        return { ok: false, syncedAt: this.peersCache.lastSyncedAt, error: msg };
      }
    })();

    try {
      return await this.inflightSync;
    } finally {
      this.inflightSync = null;
    }
  }

  /**
   * Non-blocking boot recovery: flushes any pending `dirty` state from previous offline work
   * and refreshes `peers-cache.json` once in the background.
   */
  bootSyncNonBlocking(): void {
    if (this.config.provider !== "none") {
      void this.syncNow().catch(() => undefined);
    }
    this.startPeerPollLoop();
  }

  /**
   * Lightweight periodic ETag-backed peer poll (every 15s) so newly started PCs
   * appear automatically without restarting pidev (GitHub 304 costs 0 rate-limit quota).
   */
  private startPeerPollLoop(): void {
    if (this.peerPollTimer || process.env.PIDEV_TEST_CONFIG_DIR) return;
    this.peerPollTimer = setInterval(() => {
      if (this.config.provider === "none") return;
      void this.syncNow().catch(() => undefined);
    }, 15_000);
    this.peerPollTimer.unref?.();
  }

  /**
   * Bounded shutdown flush (`before-quit` / `SIGINT` / `SIGTERM`):
   * Waits at most `maxWaitMs` (default 1,800ms <= 2s). If offline or slow, returns cleanly
   * without delaying app exit — `dirty = true` guarantees automatic recovery on next boot.
   */
  async flushOnShutdown(maxWaitMs = 1800): Promise<void> {
    if (this.peerPollTimer) {
      clearInterval(this.peerPollTimer);
      this.peerPollTimer = null;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (!this.localState.dirty || this.config.provider === "none") return;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), maxWaitMs);
    timer.unref?.();
    try {
      await Promise.race([
        this.syncNow({ pushOnly: true, signal: controller.signal }),
        new Promise<void>((resolve) => setTimeout(resolve, maxWaitMs)),
      ]);
    } catch {
      // keep dirty=true on disk for next boot
    } finally {
      clearTimeout(timer);
    }
  }

  private summarizeMachineDoc(doc: MachineUsageDocument, isLocal: boolean): MachineTelemetrySummary {
    const now = Date.now();
    const todayKey = toDateKey(now);
    const sevenDayKeys = new Set<string>();
    const thirtyDayKeys = new Set<string>();
    for (let d = 0; d < 30; d++) {
      const key = toDateKey(now - d * 86_400_000);
      if (d < 7) sevenDayKeys.add(key);
      thirtyDayKeys.add(key);
    }

    let sevenDays = createEmptyUsageBucket();
    let thirtyDays = createEmptyUsageBucket();
    for (const [dateKey, bucket] of Object.entries(doc.daily || {})) {
      if (sevenDayKeys.has(dateKey)) sevenDays = addUsageBuckets(sevenDays, bucket);
      if (thirtyDayKeys.has(dateKey)) thirtyDays = addUsageBuckets(thirtyDays, bucket);
    }

    return {
      machineId: doc.machineId,
      machineLabel: doc.machineLabel || doc.machineId,
      platform: doc.platform || "unknown",
      isLocal,
      updatedAt: doc.updatedAt || 0,
      today: doc.daily?.[todayKey] || createEmptyUsageBucket(),
      sevenDays,
      thirtyDays,
      totals: doc.totals || createEmptyUsageBucket(),
    };
  }

  getAggregatedStatus(activeWorkspaceRoot?: string | null) {
    // Always overlay freshest local `this.localState.usage` over cached peers (`Read-All`)
    const mergedDocs = new Map<string, MachineUsageDocument>();
    for (const [id, doc] of Object.entries(this.peersCache.machines)) {
      mergedDocs.set(id, doc);
    }
    mergedDocs.set(this.config.machineId, this.localState.usage);

    const machines: MachineTelemetrySummary[] = [];
    let allToday = createEmptyUsageBucket();
    let allSevenDays = createEmptyUsageBucket();
    let allThirtyDays = createEmptyUsageBucket();
    let allTotals = createEmptyUsageBucket();

    for (const [id, doc] of mergedDocs.entries()) {
      const sum = this.summarizeMachineDoc(doc, id === this.config.machineId);
      machines.push(sum);
      allToday = addUsageBuckets(allToday, sum.today);
      allSevenDays = addUsageBuckets(allSevenDays, sum.sevenDays);
      allThirtyDays = addUsageBuckets(allThirtyDays, sum.thirtyDays);
      allTotals = addUsageBuckets(allTotals, sum.totals);
    }

    machines.sort((a, b) => {
      if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    });

    let activeRepoSlug: string | null = null;
    let peerBlueprintForActiveRepo: BlueprintHandoverDocument | null = null;
    if (activeWorkspaceRoot && fs.existsSync(activeWorkspaceRoot)) {
      activeRepoSlug = computeRepoSlug(fs.realpathSync(activeWorkspaceRoot));
      peerBlueprintForActiveRepo = this.peersCache.blueprints[activeRepoSlug] || null;
    }

    return {
      config: this.getPublicConfigView(),
      dirty: this.localState.dirty,
      lastSyncedAt: this.peersCache.lastSyncedAt,
      lastError: this.peersCache.lastError,
      aggregated: {
        today: allToday,
        sevenDays: allSevenDays,
        thirtyDays: allThirtyDays,
        totals: allTotals,
      },
      machines,
      activeRepoSlug,
      peerBlueprintForActiveRepo,
      allBlueprints: Object.values(this.peersCache.blueprints).sort(
        (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)
      ),
    };
  }

  /**
   * Imports a peer machine's handed-over `decisions.md` and `task.md` into `workspaceRoot/.pidev/`.
   */
  applyPeerBlueprintToWorkspace(
    workspaceRoot: string,
    repoSlug?: string
  ): BlueprintHandoverDocument {
    if (!workspaceRoot || !fs.existsSync(workspaceRoot)) {
      throw new Error("도면을 반영할 워크스페이스 경로가 존재하지 않습니다.");
    }
    const realRoot = fs.realpathSync(workspaceRoot);
    const slug = repoSlug || computeRepoSlug(realRoot);
    const bp = this.peersCache.blueprints[slug];
    if (!bp) {
      throw new Error(`동기화된 도면 인계 데이터(${slug})가 없습니다.`);
    }
    if (bp.decisionsMd?.trim()) {
      writePidevDoc(realRoot, "decisions", bp.decisionsMd);
    }
    if (bp.taskMd?.trim()) {
      writePidevDoc(realRoot, "task", bp.taskMd);
    }
    return bp;
  }
}
