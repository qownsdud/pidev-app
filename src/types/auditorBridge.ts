/**
 * Single-source-of-truth contracts for the independent code-audit pipeline
 * (`.pidev/` state sync, Claude CLI runner, local facts, audit reports).
 * Shared by `electron/auditor/*`, the HTTP routes, and `src/auditorUi.ts`.
 */

export type AuditSeverity = "CRITICAL" | "WARN" | "NIT";
export type PlanCompliance = "MATCH" | "PARTIAL" | "DEVIATED" | "UNKNOWN";
export type AuditEngineUsed = "claude" | "gemini-fallback";
export type ClaudeRunMode = "audit" | "edit";
export type ClaudeModelChoice = "auto" | "sonnet" | "opus" | "haiku";
export type ClaudeModeChoice = "auto" | "audit" | "edit";
export type ThinkingChoice = "auto" | "off" | "low" | "medium" | "high";

export interface ChangedFileEntry {
  path: string;
  status: "modified" | "added" | "deleted" | "renamed" | "untracked";
}

export interface GitDiffSnapshot {
  isGitRepo: boolean;
  diffText: string;
  changedFiles: ChangedFileEntry[];
  truncated: boolean;
  note?: string;
}

export interface FactLocation {
  file: string;
  line: number | null;
  snippet: string;
}

export interface StructuralFileChange {
  file: string;
  importsAdded: string[];
  importsRemoved: string[];
  signaturesAdded: string[];
  signaturesRemoved: string[];
  signaturesChanged: string[];
  symbolsNow?: string[];
  source: "serena" | "regex";
}

export interface TrickScanResult {
  scopeViolations: FactLocation[];
  emptyCatches: FactLocation[];
  typeSuppressions: FactLocation[];
  anyUsages: FactLocation[];
  testSkips: FactLocation[];
  newTodos: FactLocation[];
}

export interface VerifySummary {
  ran: boolean;
  passed: boolean | null;
  status: string;
  command: string | null;
  errorCount: number;
  summary: string;
}

export interface LocalFacts {
  changedFiles: ChangedFileEntry[];
  allowedScope: string[];
  structure: StructuralFileChange[];
  tricks: TrickScanResult;
  verify: VerifySummary;
}

export interface AuditFlowStep {
  step: string;
  deviation: boolean;
  note?: string;
}

export interface AuditFinding {
  id: string;
  severity: AuditSeverity;
  title: string;
  file: string | null;
  line: number | null;
  condition: string;
  fix: string;
}

export interface AuditFileRole {
  file: string;
  role: string;
}

export interface ParsedAuditReport {
  parsedAsJson: boolean;
  verdict: string;
  planCompliance: PlanCompliance;
  complianceNote: string;
  fileRoles?: AuditFileRole[];
  executionFlow: AuditFlowStep[];
  findings: AuditFinding[];
  rawMarkdown: string;
}

export interface AuditReport {
  id: string;
  createdAt: number;
  workspaceRoot: string;
  engineUsed: AuditEngineUsed;
  modelUsed: string;
  fallbackReason?: string;
  inputs: {
    sections: string[];
    decisionsChars: number;
    taskChars: number;
    diffChars: number;
    changedFiles: ChangedFileEntry[];
    selectedFiles?: string[];
    connectedFiles?: string[];
    diffTruncated: boolean;
  };
  localFacts: LocalFacts;
  parsed: ParsedAuditReport;
  durationMs: number;
}

export interface ClaudeCliProbe {
  installed: boolean;
  binPath: string | null;
  version: string | null;
  supportedFlags: string[];
  error?: string;
}

export interface PidevStateSnapshot {
  workspaceRoot: string;
  isGitRepo: boolean;
  decisions: string;
  task: string;
  latestAudit: AuditReport | null;
  lastEditCheckpointId: string | null;
}
