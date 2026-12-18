export type EolStyle = "CRLF" | "LF";

export interface ProjectEntry {
  id: string;
  name: string;
  path: string;
  expanded: boolean;
  createdAt: number;
}

export interface DirEntry {
  name: string;
  relPath: string;
  fullPath: string;
  isDir: boolean;
  isTextCandidate: boolean;
  size: number;
}

export interface FileReadResult {
  path: string;
  fullPath: string;
  fileUrl: string;
  ext: string;
  size: number;
  truncated: boolean;
  binary: boolean;
  content: string;
  eol: EolStyle;
}

export interface FileWriteResult {
  ok: boolean;
  path: string;
  fullPath: string;
  size: number;
  lines: number;
}

export interface WorkspaceIndexEntry {
  relPath: string;
  fullPath: string;
  name: string;
  isTextCandidate: boolean;
  size: number;
}

export interface WorkspaceSettings {
  applyMode: "auto" | "preview";
  autoCapture: boolean;
  autoOpenBrowser: boolean;
  verifyCommand: string;
  verifyEnabled: boolean;
  verifyTimeoutSec: number;
  tier1AutoRepair: boolean;
  tier2AutoReload: boolean;
  neuralMergeModel: string;
  tier1RepairModel: string;
  ollamaBaseUrl: string;
  customRepairEndpoint: string;
  customRepairApiKey: string;
  customRepairApiModel: string;
  centralSerena: boolean;
  /** Run the independent Claude/Gemini audit right after each patch + verify turn (default OFF). */
  autoAuditAfterImplement: boolean;
  theme: "dark" | "light";
  fontStyle: "paper" | "modern";
}

export interface ContextMetrics {
  selectedCount: number;
  bucketACount: number;
  bucketBCount: number;
  totalBytes: number;
  bucketABytes: number;
  bucketBBytes: number;
  cacheRatio: number;
  tokenEstimate: number;
  excludedFiles: string[];
}

export interface ContextPackageResult {
  shotId: string;
  payload: string;
  metrics: ContextMetrics;
  bucketAFiles: string[];
  bucketBFiles: string[];
  fileHashes: Record<string, string>;
}

export interface SerenaGraphResult {
  addedFiles: string[];
  allSelectedFiles: string[];
  source: "serena-lsp" | "static-imports" | "hybrid";
  detail: string;
}

export type PatchStageTag =
  | "mpatch"
  | "fuzzy-ts"
  | "neural-1.7b"
  | "direct-new"
  | "direct-delete"
  | "manual-merge";

export interface FilePatchOutcome {
  relPath: string;
  fullPath: string;
  operation: "modify" | "create" | "delete";
  stage: PatchStageTag;
  applied: boolean;
  needsManualMerge: boolean;
  beforeContent: string;
  afterContent: string;
  rawPatchSnippet: string;
  eol: EolStyle;
  error?: string;
}

export interface DiagnosticItem {
  relPath: string;
  line: number;
  severity: "error" | "warning";
  symbol?: string;
  message: string;
  source: "serena-lsp" | "command";
}

export interface VerifyReport {
  passed: boolean;
  status: "VERIFIED_PASS" | "VERIFIED_FAIL" | "SKIPPED";
  serenaErrors: DiagnosticItem[];
  commandExecuted: string | null;
  commandExitCode: number | null;
  rawOutputLength: number;
  compressedLog: string;
  compressedBy: "rtk" | "builtin" | "none";
  durationMs: number;
}

export interface Tier1RepairAttempt {
  attempt: number;
  provider: "ollama" | "custom-api";
  model: string;
  patchedFiles: string[];
  passed: boolean;
  summary: string;
}

export interface ShotRecord {
  shotId: string;
  workspaceRoot: string;
  taskPrompt: string;
  createdAt: number;
  tokenEstimate: number;
  cacheRatio: number;
  status: string;
  files: FilePatchOutcome[];
  checkpointCreated: boolean;
  rolledBackAt?: number;
  verifyReport?: VerifyReport;
  tier1Attempts?: Tier1RepairAttempt[];
  failureDeltaPayload?: string;
  notice?: string;
}

export interface PtySessionInfo {
  ptyId: string;
  cwd: string;
  title: string;
  backend: "node-pty" | "python-pty" | "pipe-fallback";
  pid: number;
  alive: boolean;
}

export interface PtyDataEvent {
  ptyId: string;
  data: string;
}

export interface PtyExitEvent {
  ptyId: string;
  exitCode: number;
  signal?: number;
}

export interface DoctorCheckItem {
  id: string;
  name: string;
  ok: boolean;
  warn?: boolean;
  detail: string;
  fixHint?: string;
}

export interface DoctorReport {
  platform: string;
  arch: string;
  home: string;
  allCriticalOk: boolean;
  checks: DoctorCheckItem[];
}

export interface OllamaPullProgress {
  model: string;
  status: string;
  completed?: number;
  total?: number;
  percent: number;
  done: boolean;
  error?: string;
}
