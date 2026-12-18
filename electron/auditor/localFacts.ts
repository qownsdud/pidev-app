import fs from "node:fs";
import path from "node:path";
import type {
  ChangedFileEntry,
  FactLocation,
  LocalFacts,
  StructuralFileChange,
  TrickScanResult,
  VerifySummary,
} from "../../src/types/auditorBridge.ts";
import { isPathInAllowedScope, isPidevPath, parseAllowedScope } from "./pidevStateSync.ts";

export interface DiffLine {
  text: string;
  newLine: number | null;
}

export interface ParsedFileDiff {
  file: string;
  added: DiffLine[];
  removed: string[];
}

/** Parses a unified diff into per-file added (with new-file line numbers) and removed lines. */
export function parseUnifiedDiffFiles(diffText: string): ParsedFileDiff[] {
  const files: ParsedFileDiff[] = [];
  let cur: ParsedFileDiff | null = null;
  let newLineNo = 0;
  for (const raw of diffText.replace(/\r\n?/g, "\n").split("\n")) {
    const header = raw.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (header) {
      cur = { file: header[2].trim(), added: [], removed: [] };
      files.push(cur);
      continue;
    }
    if (!cur) continue;
    if (raw.startsWith("+++ ")) {
      const p = raw.slice(4).trim();
      if (p !== "/dev/null") cur.file = p.replace(/^b\//, "");
      continue;
    }
    if (raw.startsWith("--- ")) continue;
    const hunk = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      newLineNo = Number(hunk[1]);
      continue;
    }
    if (raw.startsWith("+")) {
      cur.added.push({ text: raw.slice(1), newLine: newLineNo });
      newLineNo++;
    } else if (raw.startsWith("-")) {
      cur.removed.push(raw.slice(1));
    } else if (raw.startsWith(" ")) {
      newLineNo++;
    }
  }
  return files.filter((f) => !isPidevPath(f.file));
}

const IMPORT_PATTERNS: RegExp[] = [
  /^\s*import\s+(?:[\w*{}\s,]+\s+from\s+)?["']([^"']+)["']/,
  /require\(\s*["']([^"']+)["']\s*\)/,
  /^\s*from\s+([\w.]+)\s+import\s+/,
  /^\s*import\s+([\w.]+)(?:\s+as\s+\w+)?\s*$/,
  /^\s*#\s*include\s*[<"]([^>"]+)[>"]/,
];

const SIGNATURE_PATTERNS: Array<{ re: RegExp; kind: string }> = [
  { re: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*(\w+)\s*(\([^)]*\)?.*)$/, kind: "function" },
  { re: /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+(\w+)(.*)$/, kind: "class" },
  { re: /^\s*(?:export\s+)?interface\s+(\w+)(.*)$/, kind: "interface" },
  { re: /^\s*(?:export\s+)?type\s+(\w+)\s*(=.*)$/, kind: "type" },
  { re: /^\s*export\s+(?:const|let)\s+(\w+)\s*(.*)$/, kind: "export" },
  { re: /^\s*(?:async\s+)?def\s+(\w+)\s*(\(.*)$/, kind: "def" },
  { re: /^\s*class\s+(\w+)\s*(\(.*\))?:\s*$/, kind: "pyclass" },
  {
    re: /^\s*(?:(?:inline|static|virtual|explicit|constexpr)\s+)*[\w:<>,~*&]+(?:\s+[\w:<>,*&]+)*\s+([A-Za-z_][\w:]*)\s*(\([^;{}]*\)\s*(?:const)?\s*(?:override)?\s*\{?)\s*$/,
    kind: "cpp",
  },
];

const CPP_EXTS = new Set([".c", ".cc", ".cpp", ".cxx", ".h", ".hh", ".hpp", ".hxx"]);
const CODE_KEYWORDS = new Set(["if", "for", "while", "switch", "return", "catch", "else", "new", "delete", "sizeof"]);

function extractImports(lines: string[]): string[] {
  const out = new Set<string>();
  for (const l of lines) {
    for (const re of IMPORT_PATTERNS) {
      const m = l.match(re);
      if (m) {
        out.add(m[1]);
        break;
      }
    }
  }
  return Array.from(out);
}

function extractSignatures(lines: string[], file: string): Map<string, string> {
  const ext = path.extname(file).toLowerCase();
  const out = new Map<string, string>();
  for (const l of lines) {
    if (/^\s*(?:\/\/|#(?!\s*include)|\*)/.test(l)) continue;
    for (const { re, kind } of SIGNATURE_PATTERNS) {
      if (kind === "cpp" && !CPP_EXTS.has(ext)) continue;
      const m = l.match(re);
      if (!m) continue;
      const name = m[1];
      if (CODE_KEYWORDS.has(name)) continue;
      out.set(`${kind}:${name}`, l.trim().replace(/\s*\{\s*$/, ""));
      break;
    }
  }
  return out;
}

export function extractStructuralChanges(files: ParsedFileDiff[]): StructuralFileChange[] {
  const out: StructuralFileChange[] = [];
  for (const f of files) {
    const addedText = f.added.map((a) => a.text);
    const addImports = extractImports(addedText);
    const remImports = extractImports(f.removed);
    const addSigs = extractSignatures(addedText, f.file);
    const remSigs = extractSignatures(f.removed, f.file);

    const signaturesAdded: string[] = [];
    const signaturesRemoved: string[] = [];
    const signaturesChanged: string[] = [];
    for (const [key, sig] of addSigs) {
      if (remSigs.has(key)) {
        if (remSigs.get(key) !== sig) signaturesChanged.push(`${remSigs.get(key)}  →  ${sig}`);
      } else {
        signaturesAdded.push(sig);
      }
    }
    for (const [key, sig] of remSigs) {
      if (!addSigs.has(key)) signaturesRemoved.push(sig);
    }
    const importsAdded = addImports.filter((i) => !remImports.includes(i));
    const importsRemoved = remImports.filter((i) => !addImports.includes(i));
    if (
      importsAdded.length ||
      importsRemoved.length ||
      signaturesAdded.length ||
      signaturesRemoved.length ||
      signaturesChanged.length
    ) {
      out.push({
        file: f.file,
        importsAdded,
        importsRemoved,
        signaturesAdded,
        signaturesRemoved,
        signaturesChanged,
        source: "regex",
      });
    }
  }
  return out;
}

function loc(file: string, line: DiffLine): FactLocation {
  return { file, line: line.newLine, snippet: line.text.trim().slice(0, 160) };
}

/** Scans ONLY newly added lines for mechanical shortcuts / convention violations. */
export function scanTricks(
  files: ParsedFileDiff[],
  changedFiles: ChangedFileEntry[],
  allowedScope: string[]
): TrickScanResult {
  const res: TrickScanResult = {
    scopeViolations: [],
    emptyCatches: [],
    typeSuppressions: [],
    anyUsages: [],
    testSkips: [],
    newTodos: [],
  };

  if (allowedScope.length > 0) {
    for (const c of changedFiles) {
      if (!isPathInAllowedScope(c.path, allowedScope)) {
        res.scopeViolations.push({ file: c.path, line: null, snippet: `${c.status} (허용 범위 밖)` });
      }
    }
  }

  for (const f of files) {
    const added = f.added;
    for (let i = 0; i < added.length; i++) {
      const t = added[i].text;
      const next = added[i + 1]?.text ?? "";

      // Empty catch (single-line or split across consecutive added lines)
      if (/\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/.test(t)) {
        res.emptyCatches.push(loc(f.file, added[i]));
      } else if (/\bcatch\s*(?:\([^)]*\))?\s*\{\s*$/.test(t) && /^\s*\}/.test(next)) {
        res.emptyCatches.push(loc(f.file, added[i]));
      } else if (/^\s*except\b[^:]*:\s*pass\s*(?:#.*)?$/.test(t)) {
        res.emptyCatches.push(loc(f.file, added[i]));
      } else if (/^\s*except\b[^:]*:\s*(?:#.*)?$/.test(t) && /^\s*pass\s*(?:#.*)?$/.test(next)) {
        res.emptyCatches.push(loc(f.file, added[i]));
      }

      if (/@ts-ignore|@ts-nocheck/.test(t)) res.typeSuppressions.push(loc(f.file, added[i]));
      if (/(?::\s*any\b(?!\w))|(?:\bas\s+any\b)|(?:<any>)/.test(t) && !/^\s*(?:\/\/|\*)/.test(t)) {
        res.anyUsages.push(loc(f.file, added[i]));
      }
      if (/\b(?:it|test|describe)\.skip\s*\(|\bxit\s*\(|\bxdescribe\s*\(|\bxtest\s*\(|pytest\.mark\.skip|@unittest\.skip|\bt\.skip\s*\(/.test(t)) {
        res.testSkips.push(loc(f.file, added[i]));
      }
      if (/\b(?:TODO|FIXME)\b/.test(t)) res.newTodos.push(loc(f.file, added[i]));
    }
  }
  return res;
}

export interface CollectLocalFactsInput {
  workspaceRoot: string;
  diffText: string;
  changedFiles: ChangedFileEntry[];
  taskMd: string;
  verify?: VerifySummary;
  /** Optional Serena symbol enrichment (defaults to off in tests). */
  serenaSymbols?: (relPath: string) => Promise<string[] | null>;
}

export async function collectLocalFacts(input: CollectLocalFactsInput): Promise<LocalFacts> {
  const files = parseUnifiedDiffFiles(input.diffText);
  const allowedScope = parseAllowedScope(input.taskMd);
  const structure = extractStructuralChanges(files);

  if (input.serenaSymbols) {
    for (const s of structure) {
      try {
        const full = path.join(input.workspaceRoot, s.file);
        if (!fs.existsSync(full)) continue;
        const syms = await input.serenaSymbols(s.file);
        if (syms && syms.length > 0) {
          s.symbolsNow = syms.slice(0, 40);
          s.source = "serena";
        }
      } catch {
        // Serena unavailable for this file: keep regex result
      }
    }
  }

  return {
    changedFiles: input.changedFiles,
    allowedScope,
    structure,
    tricks: scanTricks(files, input.changedFiles, allowedScope),
    verify: input.verify || {
      ran: false,
      passed: null,
      status: "SKIPPED",
      command: null,
      errorCount: 0,
      summary: "검증 게이트를 실행하지 않았습니다.",
    },
  };
}

/** Parses Serena `get_symbols_overview` raw output into a flat symbol name list. */
export function parseSerenaSymbolNames(raw: string | null): string[] {
  if (!raw) return [];
  const names = new Set<string>();
  try {
    const parsed = JSON.parse(raw) as unknown;
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) {
        node.forEach(walk);
      } else if (node && typeof node === "object") {
        const obj = node as Record<string, unknown>;
        const n = obj.name_path || obj.name;
        if (typeof n === "string") names.add(n);
        Object.values(obj).forEach((v) => {
          if (typeof v === "object") walk(v);
        });
      }
    };
    walk(parsed);
  } catch {
    for (const m of raw.matchAll(/"name(?:_path)?"\s*:\s*"([^"]+)"/g)) names.add(m[1]);
  }
  return Array.from(names);
}

export function summarizeTricks(t: TrickScanResult): Record<keyof TrickScanResult, number> {
  return {
    scopeViolations: t.scopeViolations.length,
    emptyCatches: t.emptyCatches.length,
    typeSuppressions: t.typeSuppressions.length,
    anyUsages: t.anyUsages.length,
    testSkips: t.testSkips.length,
    newTodos: t.newTodos.length,
  };
}
