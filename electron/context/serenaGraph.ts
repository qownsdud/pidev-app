import fs from "node:fs";
import path from "node:path";
import type { SerenaGraphResult } from "../../src/types/pidevBridge.ts";
import { serenaPool } from "../shared/serenaClient.ts";
import { assertInsideWorkspace, indexWorkspaceFiles } from "../shared/workspaceStore.ts";

const RESOLVE_EXTS = [
  "",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".rs",
  ".go",
  ".css",
  ".json",
];

function extractImportSpecifiers(content: string, ext: string): string[] {
  const specs: string[] = [];

  if ([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte"].includes(ext)) {
    const importRe =
      /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']|require\(\s*["']([^"']+)["']\s*\)|import\(\s*["']([^"']+)["']\s*\)/g;
    let m: RegExpExecArray | null;
    while ((m = importRe.exec(content)) !== null) {
      const spec = m[1] || m[2] || m[3];
      if (spec) specs.push(spec.trim());
    }
  } else if (ext === ".py") {
    const fromRe = /^\s*from\s+([.\w]+)\s+import\s+([\w,\s*]+)/gm;
    let m: RegExpExecArray | null;
    while ((m = fromRe.exec(content)) !== null) {
      specs.push(`py:${m[1]}`);
    }
    const impRe = /^\s*import\s+([\w.]+)/gm;
    while ((m = impRe.exec(content)) !== null) {
      specs.push(`py:${m[1]}`);
    }
  } else if ([".c", ".cc", ".cpp", ".h", ".hpp"].includes(ext)) {
    const incRe = /^\s*#include\s+"([^"]+)"/gm;
    let m: RegExpExecArray | null;
    while ((m = incRe.exec(content)) !== null) {
      specs.push(m[1]);
    }
  } else if (ext === ".rs") {
    const modRe = /^\s*(?:pub\s+)?mod\s+([a-zA-Z0-9_]+)\s*;/gm;
    let m: RegExpExecArray | null;
    while ((m = modRe.exec(content)) !== null) {
      specs.push(`./${m[1]}.rs`);
      specs.push(`./${m[1]}/mod.rs`);
    }
  } else if (ext === ".css") {
    const cssRe = /@import\s+["']([^"']+)["']/g;
    let m: RegExpExecArray | null;
    while ((m = cssRe.exec(content)) !== null) {
      specs.push(m[1]);
    }
  }

  return specs;
}

function resolveImportToRelPath(
  fromRelPath: string,
  spec: string,
  knownRelPaths: Set<string>
): string | null {
  if (spec.startsWith("py:")) {
    const pyMod = spec.slice(3);
    const fromDir = path.posix.dirname(fromRelPath);
    if (pyMod.startsWith(".")) {
      const dots = pyMod.match(/^\.+/)?.[0].length || 1;
      let baseDir = fromDir;
      for (let i = 1; i < dots; i++) {
        baseDir = path.posix.dirname(baseDir);
      }
      const rest = pyMod.slice(dots).replace(/\./g, "/");
      const candBase = rest ? path.posix.join(baseDir, rest) : baseDir;
      for (const cand of [`${candBase}.py`, `${candBase}/__init__.py`]) {
        const clean = cand.replace(/^\.\//, "");
        if (knownRelPaths.has(clean)) return clean;
      }
      return null;
    }
    const asPath = pyMod.replace(/\./g, "/");
    for (const cand of [`${asPath}.py`, `${asPath}/__init__.py`, `src/${asPath}.py`]) {
      if (knownRelPaths.has(cand)) return cand;
    }
    return null;
  }

  let baseCandidate: string;
  if (spec.startsWith("./") || spec.startsWith("../")) {
    const fromDir = path.posix.dirname(fromRelPath);
    baseCandidate = path.posix.normalize(path.posix.join(fromDir, spec));
  } else if (spec.startsWith("@/") || spec.startsWith("~/")) {
    baseCandidate = path.posix.normalize(path.posix.join("src", spec.slice(2)));
  } else {
    return null;
  }

  const candidates = new Set<string>();
  for (const ext of RESOLVE_EXTS) {
    candidates.add(baseCandidate + ext);
  }
  // Handle TS ESM imports that write `.js` for `.ts`/`.tsx` source files
  if (/\.(?:m?js|cjs)$/.test(baseCandidate)) {
    const stripped = baseCandidate.replace(/\.(?:m?js|cjs)$/, "");
    candidates.add(`${stripped}.ts`);
    candidates.add(`${stripped}.tsx`);
  }
  for (const idxExt of [".ts", ".tsx", ".js", ".mjs"]) {
    candidates.add(path.posix.join(baseCandidate, `index${idxExt}`));
  }

  for (const c of candidates) {
    const clean = c.replace(/^\.\//, "");
    if (knownRelPaths.has(clean)) return clean;
  }
  return null;
}

function parseTopSymbolNamesFromSerenaOverview(rawOverview: string): string[] {
  const names = new Set<string>();
  try {
    const parsed = JSON.parse(rawOverview) as unknown;
    const visit = (node: unknown): void => {
      if (!node) return;
      if (Array.isArray(node)) {
        for (const item of node) visit(item);
        return;
      }
      if (typeof node === "object") {
        const obj = node as Record<string, unknown>;
        if (typeof obj.name_path === "string" && obj.name_path) {
          names.add(obj.name_path);
        } else if (typeof obj.name === "string" && obj.name) {
          names.add(obj.name);
        }
        for (const val of Object.values(obj)) {
          if (Array.isArray(val) || (val && typeof val === "object")) {
            visit(val);
          }
        }
      }
    };
    visit(parsed);
  } catch {
    // Fallback regex extraction for text/YAML overview output
    const re = /(?:name_path|name)\s*[:=]\s*["']?([A-Za-z_][A-Za-z0-9_/]*)["']?/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(rawOverview)) !== null) {
      names.add(m[1]);
    }
  }
  return Array.from(names).slice(0, 12);
}

function extractRelPathsFromSerenaRefs(
  rawRefs: string,
  knownRelPaths: Set<string>
): string[] {
  const hits = new Set<string>();
  try {
    const parsed = JSON.parse(rawRefs) as unknown;
    const visit = (node: unknown): void => {
      if (!node) return;
      if (typeof node === "string") {
        const norm = node.replace(/\\/g, "/").replace(/^\.\//, "");
        if (knownRelPaths.has(norm)) hits.add(norm);
        return;
      }
      if (Array.isArray(node)) {
        for (const x of node) visit(x);
        return;
      }
      if (typeof node === "object") {
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
          const normKey = k.replace(/\\/g, "/").replace(/^\.\//, "");
          if (knownRelPaths.has(normKey)) hits.add(normKey);
          visit(v);
        }
      }
    };
    visit(parsed);
  } catch {
    // Fallback scan for known workspace paths in text response
    for (const rel of knownRelPaths) {
      if (rawRefs.includes(rel)) {
        hits.add(rel);
      }
    }
  }
  return Array.from(hits);
}

export async function expandSerenaOneHopRefs(
  workspaceRoot: string,
  selectedRelPaths: string[],
  opts: { useSerenaLsp?: boolean } = {}
): Promise<SerenaGraphResult> {
  const realRoot = fs.realpathSync(workspaceRoot);
  const validSelected = new Set<string>();

  for (const rel of selectedRelPaths) {
    try {
      const { fullPath, normalizedRel } = assertInsideWorkspace(realRoot, rel);
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        validSelected.add(normalizedRel);
      }
    } catch {
      // ignore invalid
    }
  }

  if (validSelected.size === 0) {
    return {
      addedFiles: [],
      allSelectedFiles: [],
      source: "static-imports",
      detail: "먼저 기준이 될 소스 파일을 1개 이상 체크하세요.",
    };
  }

  const indexed = indexWorkspaceFiles(realRoot, { maxDepth: 7, maxFiles: 3500 });
  const textFiles = indexed.files.filter((f) => f.isTextCandidate);
  const knownRelPaths = new Set(textFiles.map((f) => f.relPath));

  const discovered = new Set<string>();

  // 1. Outgoing & Incoming 1-Hop Static Import/Reference Graph
  const importsByFile = new Map<string, Set<string>>();
  for (const f of textFiles) {
    if (f.size > 512 * 1024) continue;
    let content: string;
    try {
      content = fs.readFileSync(f.fullPath, "utf8");
    } catch {
      continue;
    }
    const ext = path.extname(f.relPath).toLowerCase();
    const specs = extractImportSpecifiers(content, ext);
    const targets = new Set<string>();
    for (const sp of specs) {
      const resolved = resolveImportToRelPath(f.relPath, sp, knownRelPaths);
      if (resolved) targets.add(resolved);
    }
    importsByFile.set(f.relPath, targets);
  }

  for (const sel of validSelected) {
    const outgoing = importsByFile.get(sel);
    if (outgoing) {
      for (const target of outgoing) {
        if (!validSelected.has(target)) discovered.add(target);
      }
    }
  }

  for (const [caller, targets] of importsByFile.entries()) {
    if (validSelected.has(caller)) continue;
    for (const sel of validSelected) {
      if (targets.has(sel)) {
        discovered.add(caller);
        break;
      }
    }
  }

  // 2. Serena LSP 1-Hop Symbol Reference Expansion (when Serena is available and enabled)
  let usedSerena = false;
  if (opts.useSerenaLsp !== false && serenaPool.isAvailable()) {
    const sampleSelected = Array.from(validSelected).slice(0, 6);
    for (const rel of sampleSelected) {
      const overview = await serenaPool.getSymbolsOverview(realRoot, rel, 7000);
      if (!overview) continue;
      usedSerena = true;
      const symbols = parseTopSymbolNamesFromSerenaOverview(overview);
      for (const sym of symbols.slice(0, 6)) {
        const refs = await serenaPool.findReferencingSymbols(realRoot, rel, sym, 6000);
        if (!refs) continue;
        for (const refRel of extractRelPathsFromSerenaRefs(refs, knownRelPaths)) {
          if (!validSelected.has(refRel)) {
            discovered.add(refRel);
          }
        }
      }
    }
  }

  const addedFiles = Array.from(discovered).sort((a, b) => a.localeCompare(b));
  const allSelectedFiles = Array.from(new Set([...validSelected, ...addedFiles])).sort((a, b) =>
    a.localeCompare(b)
  );
  const source: SerenaGraphResult["source"] = usedSerena
    ? addedFiles.length > 0
      ? "hybrid"
      : "serena-lsp"
    : "static-imports";

  return {
    addedFiles,
    allSelectedFiles,
    source,
    detail:
      addedFiles.length > 0
        ? `1-Hop 연관 파일 ${addedFiles.length}개 추가됨 (${usedSerena ? "Serena LSP + 정적 참조" : "정적 참조 그래프"})`
        : `추가할 새 1-Hop 연관 파일이 없습니다 (${usedSerena ? "Serena LSP 확인 완료" : "정적 참조 확인 완료"})`,
  };
}
