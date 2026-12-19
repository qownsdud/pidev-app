import type { AuditSeverity, PlanCompliance } from "../../src/types/auditorBridge.ts";

export type SyncProviderKind = "none" | "gist" | "folder";

export interface UsageRollupBucket {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  requests: number;
  audits: number;
}

export interface MachineUsageDocument {
  schemaVersion: 1;
  machineId: string; // e.g. "desktop-linux", "desktop-win32", "laptop-linux"
  machineLabel: string;
  platform: string;
  updatedAt: number;
  /** Keyed by `YYYY-MM-DD` (UTC/local normalized ISO date, pruned to 90 days). */
  daily: Record<string, UsageRollupBucket>;
  /** Keyed by `YYYY-MM` (pruned to 24 months). */
  monthly: Record<string, UsageRollupBucket>;
  totals: UsageRollupBucket;
}

export interface BlueprintAuditSummary {
  auditId: string;
  createdAt: number;
  verdict: string;
  planCompliance: PlanCompliance;
  counts: Record<AuditSeverity, number>;
}

export interface BlueprintHandoverDocument {
  schemaVersion: 1;
  repoSlug: string;
  machineId: string;
  machineLabel: string;
  branch: string | null;
  headCommit: string | null;
  updatedAt: number;
  /** Normalized with `LF (\n)` line endings and POSIX relative paths (`src/...`). */
  decisionsMd: string;
  /** Normalized with `LF (\n)` line endings and POSIX relative paths (`src/...`). */
  taskMd: string;
  allowedScope: string[];
  latestAudit: BlueprintAuditSummary | null;
}

export interface PeerMachineRegistryDocument {
  schemaVersion: 1;
  machineId: string;
  machineLabel: string;
  platform: string;
  owner: string;
  address: string;
  transport: "lan" | "tailscale" | "ssh";
  pairingToken?: string;
  updatedAt: number;
}

export interface SyncConfigData {
  version: 1;
  provider: SyncProviderKind;
  machineId: string;
  machineLabel: string;
  shareBlueprints: boolean;
  idleDebounceSec: number;
  gistId: string;
  gistApiBaseUrl?: string;
  encryptedGistToken: string;
  folderPath: string;
}

export interface SyncProvider {
  readonly kind: SyncProviderKind;
  pushFiles(
    files: Record<string, string>,
    signal?: AbortSignal
  ): Promise<{ remoteId?: string; syncedAt: number }>;
  pullAllFiles(
    signal?: AbortSignal
  ): Promise<{ files: Record<string, string>; notModified?: boolean; remoteId?: string }>;
}

export interface MachineTelemetrySummary {
  machineId: string;
  machineLabel: string;
  platform: string;
  isLocal: boolean;
  updatedAt: number;
  today: UsageRollupBucket;
  sevenDays: UsageRollupBucket;
  thirtyDays: UsageRollupBucket;
  totals: UsageRollupBucket;
}

export function createEmptyUsageBucket(): UsageRollupBucket {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 0,
    requests: 0,
    audits: 0,
  };
}

export function addUsageBuckets(a: UsageRollupBucket, b: Partial<UsageRollupBucket>): UsageRollupBucket {
  return {
    inputTokens: (a.inputTokens || 0) + (b.inputTokens || 0),
    outputTokens: (a.outputTokens || 0) + (b.outputTokens || 0),
    cacheReadTokens: (a.cacheReadTokens || 0) + (b.cacheReadTokens || 0),
    totalTokens: (a.totalTokens || 0) + (b.totalTokens || 0),
    requests: (a.requests || 0) + (b.requests || 0),
    audits: (a.audits || 0) + (b.audits || 0),
  };
}

/**
 * Cross-OS Normalization (`Windows CRLF + \` <-> `Ubuntu LF + /`):
 * Converts CRLF to LF and normalizes relative path bullets inside `.pidev/` markdown to POSIX `/`.
 */
export function normalizePosixLfText(raw: string): string {
  return String(raw ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/^(\s*[-*]\s+`?)([A-Za-z0-9._-]+(?:\\[A-Za-z0-9._*-]+)+)(`?\s*)$/gm, (_m, pre, winRel, post) => {
      return `${pre}${String(winRel).replace(/\\/g, "/")}${post}`;
    });
}

export function normalizePosixRelPath(relPath: string): string {
  return String(relPath || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "");
}
