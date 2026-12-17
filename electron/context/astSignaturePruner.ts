import path from "node:path";

export interface AstPruneResult {
  outline: string;
  originalBytes: number;
  outlineBytes: number;
  savedRatio: number;
}

const JS_TS_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"]);
const C_STYLE_EXTS = new Set([".rs", ".go", ".java", ".cs", ".c", ".cc", ".cpp", ".h", ".hpp", ".kt", ".swift"]);

function countBraceDelta(line: string): number {
  let delta = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    const prev = i > 0 ? line[i - 1] : "";
    if (prev === "\\") continue;
    if (!inDouble && !inBacktick && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && !inBacktick && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && ch === "`") {
      inBacktick = !inBacktick;
      continue;
    }
    if (inSingle || inDouble || inBacktick) continue;
    // Strip single-line `//` comment remainder
    if (ch === "/" && line[i + 1] === "/") break;
    if (ch === "{") delta++;
    else if (ch === "}") delta--;
  }
  return delta;
}

function pruneBraceLanguage(contentLf: string, isJsTs: boolean): string {
  const lines = contentLf.split("\n");
  const out: string[] = [];

  let braceDepth = 0;
  let skipBodyUntilDepth: number | null = null;
  let insideTypeBlockUntilDepth: number | null = null;
  let insideClassDepth: number | null = null;
  let inBlockComment = false;
  let multiLineImport = false;
  let pendingSigLines: string[] = [];

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx];
    const trimmed = rawLine.trim();

    // Handle `/* ... */` block comments (keep brief JSDoc headers <= 3 lines at top/class level, skip deep ones)
    if (inBlockComment) {
      if (trimmed.includes("*/")) {
        inBlockComment = false;
      }
      continue;
    }
    if (trimmed.startsWith("/*")) {
      if (!trimmed.includes("*/")) {
        inBlockComment = true;
      }
      if (trimmed.startsWith("/**") && skipBodyUntilDepth === null && trimmed.includes("*/")) {
        out.push(rawLine);
      }
      continue;
    }

    const delta = countBraceDelta(rawLine);
    const prevDepth = braceDepth;
    const nextDepth = Math.max(0, braceDepth + delta);

    // If currently skipping a function/method body, check if we closed back to target depth
    if (skipBodyUntilDepth !== null) {
      braceDepth = nextDepth;
      if (braceDepth <= skipBodyUntilDepth) {
        skipBodyUntilDepth = null;
      }
      continue;
    }

    // Multi-line import continuation
    if (multiLineImport) {
      out.push(rawLine);
      if (trimmed.includes("from ") || trimmed.endsWith(";") || trimmed.includes("}")) {
        multiLineImport = false;
      }
      braceDepth = nextDepth;
      continue;
    }

    // If inside an `interface` / `type` / `enum` / `struct` / `trait` block, keep full type member declarations!
    if (insideTypeBlockUntilDepth !== null) {
      out.push(rawLine);
      braceDepth = nextDepth;
      if (braceDepth <= insideTypeBlockUntilDepth) {
        insideTypeBlockUntilDepth = null;
      }
      continue;
    }

    // Check if class block ended
    if (insideClassDepth !== null && nextDepth < insideClassDepth) {
      out.push(rawLine);
      insideClassDepth = null;
      braceDepth = nextDepth;
      continue;
    }

    if (!trimmed) {
      braceDepth = nextDepth;
      continue;
    }

    // If collecting multi-line function/method signature `(a: Foo,\n b: Bar): Baz {`
    if (pendingSigLines.length > 0) {
      pendingSigLines.push(trimmed);
      if (rawLine.includes("{")) {
        const joined = pendingSigLines.join(" ").replace(/\s*\{[\s\S]*$/, " { /* ... */ }");
        const indent = pendingSigLines[0].startsWith("export") || prevDepth === 0 ? "" : "  ";
        out.push(`${indent}${joined}`);
        pendingSigLines = [];
        if (nextDepth > prevDepth) {
          skipBodyUntilDepth = prevDepth;
        }
      } else if (trimmed.endsWith(";")) {
        const indent = prevDepth === 0 ? "" : "  ";
        out.push(`${indent}${pendingSigLines.join(" ")}`);
        pendingSigLines = [];
      } else if (pendingSigLines.length > 8) {
        pendingSigLines = [];
      }
      braceDepth = nextDepth;
      continue;
    }

    // 1. Imports / package / module headers
    if (
      (isJsTs && (trimmed.startsWith("import ") || trimmed.startsWith("export * from ") || (trimmed.startsWith("export {") && trimmed.includes("from ")))) ||
      (!isJsTs && (trimmed.startsWith("use ") || trimmed.startsWith("import ") || trimmed.startsWith("package ") || trimmed.startsWith("#include ") || trimmed.startsWith("mod ")))
    ) {
      out.push(rawLine);
      if (isJsTs && trimmed.startsWith("import ") && !trimmed.includes("from ") && !trimmed.endsWith(";") && !trimmed.startsWith("import \"") && !trimmed.startsWith("import '")) {
        multiLineImport = true;
      }
      braceDepth = nextDepth;
      continue;
    }

    // 2. Type / Interface / Enum / Struct / Trait blocks (preserve full contract!)
    const isTypeHeader = isJsTs
      ? /^(?:export\s+)?(?:declare\s+)?(?:interface|type|enum)\s+[A-Za-z0-9_$]+/.test(trimmed)
      : /^(?:pub(?:\([^)]*\))?\s+)?(?:type|struct|enum|trait|interface)\s+[A-Za-z0-9_]+/.test(trimmed);

    if (isTypeHeader) {
      out.push(rawLine);
      if (nextDepth > prevDepth) {
        insideTypeBlockUntilDepth = prevDepth;
      }
      braceDepth = nextDepth;
      continue;
    }

    // 3. Class / Impl headers (enter class outline mode so fields & method signatures are preserved)
    const isClassHeader = isJsTs
      ? /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+[A-Za-z0-9_$]+/.test(trimmed)
      : /^(?:pub(?:\([^)]*\))?\s+)?(?:abstract\s+|final\s+)?(?:class|impl)\b/.test(trimmed);

    if (isClassHeader && prevDepth === 0) {
      out.push(rawLine);
      if (nextDepth > prevDepth) {
        insideClassDepth = nextDepth;
      }
      braceDepth = nextDepth;
      continue;
    }

    // 4. Top-level function / arrow-function / const declarations
    if (prevDepth === 0) {
      const isFnStart = isJsTs
        ? /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*[A-Za-z0-9_$]*\s*[<(]/.test(trimmed) ||
          /^(?:export\s+)(?:const|let|var)\s+[A-Za-z0-9_$]+\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z0-9_$]+)\s*(?::[^=]+)?=>/.test(trimmed)
        : /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|func)\b/.test(trimmed) ||
          /^(?:public|protected|private|static|async|virtual|inline|\s)+[A-Za-z0-9_<>:*&]+\s+[A-Za-z0-9_]+\s*\(/.test(trimmed);

      if (isFnStart) {
        if (rawLine.includes("{")) {
          const head = rawLine.replace(/\s*\{[\s\S]*$/, " { /* ... */ }");
          out.push(head);
          if (nextDepth > prevDepth) {
            skipBodyUntilDepth = prevDepth;
          }
        } else {
          pendingSigLines = [trimmed];
        }
        braceDepth = nextDepth;
        continue;
      }

      // Exported or uppercase constants (1-line summary)
      if (
        isJsTs &&
        /^(?:export\s+)(?:const|let|var)\s+[A-Za-z0-9_$]+/.test(trimmed)
      ) {
        const single = rawLine.includes("{") || rawLine.includes("[")
          ? rawLine.replace(/=\s*[\[{][\s\S]*$/, "= /* ... */;")
          : rawLine;
        out.push(single);
        if (nextDepth > prevDepth) {
          skipBodyUntilDepth = prevDepth;
        }
        braceDepth = nextDepth;
        continue;
      }

      if (isJsTs && /^export\s+(?:default\s+|\{)/.test(trimmed)) {
        out.push(rawLine);
        braceDepth = nextDepth;
        continue;
      }
    }

    // 5. Inside a class/impl block: preserve field signatures & method headers, skip method bodies
    if (insideClassDepth !== null && prevDepth === insideClassDepth) {
      if (trimmed.startsWith("//")) {
        braceDepth = nextDepth;
        continue;
      }
      if (rawLine.includes("(")) {
        // Method / constructor signature
        if (rawLine.includes("{")) {
          const head = rawLine.replace(/\s*\{[\s\S]*$/, " { /* ... */ }");
          out.push(head);
          if (nextDepth > prevDepth) {
            skipBodyUntilDepth = prevDepth;
          }
        } else if (trimmed.endsWith(";")) {
          out.push(rawLine);
        } else {
          pendingSigLines = [trimmed];
        }
      } else {
        // Class property declaration
        const propLine = rawLine.includes("=") && (rawLine.includes("{") || rawLine.includes("["))
          ? rawLine.replace(/=\s*[\[{][\s\S]*$/, "= /* ... */;")
          : rawLine;
        out.push(propLine);
        if (nextDepth > prevDepth) {
          skipBodyUntilDepth = prevDepth;
        }
      }
      braceDepth = nextDepth;
      continue;
    }

    braceDepth = nextDepth;
  }

  return out.join("\n").trim();
}

function prunePythonSignatures(contentLf: string): string {
  const lines = contentLf.split("\n");
  const out: string[] = [];
  let skipIndentGreaterThan: number | null = null;
  let justEmittedDefAtIndent: number | null = null;
  let inTripleQuote: string | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    // Handle multi-line docstrings/strings
    if (inTripleQuote) {
      if (trimmed.includes(inTripleQuote)) {
        inTripleQuote = null;
      }
      continue;
    }

    const indent = rawLine.match(/^[ \t]*/)?.[0].replace(/\t/g, "    ").length ?? 0;

    if (skipIndentGreaterThan !== null) {
      if (indent > skipIndentGreaterThan) {
        // Capture single-line docstring immediately following `def`/`class`
        if (
          justEmittedDefAtIndent !== null &&
          (trimmed.startsWith('"""') || trimmed.startsWith("'''"))
        ) {
          const quote = trimmed.slice(0, 3);
          if (trimmed.length > 6 && trimmed.endsWith(quote)) {
            out.push(rawLine);
          } else {
            const firstDoc = trimmed.slice(3).trim();
            if (firstDoc) {
              out.push(`${" ".repeat(indent)}${quote}${firstDoc} ...${quote}`);
            }
            inTripleQuote = quote;
          }
          justEmittedDefAtIndent = null;
        }
        continue;
      }
      skipIndentGreaterThan = null;
      justEmittedDefAtIndent = null;
    }

    if (
      trimmed.startsWith("import ") ||
      trimmed.startsWith("from ") ||
      trimmed.startsWith("@")
    ) {
      out.push(rawLine);
      continue;
    }

    if (/^class\s+[A-Za-z0-9_]+/.test(trimmed)) {
      out.push(rawLine);
      justEmittedDefAtIndent = indent;
      continue;
    }

    if (/^(?:async\s+)?def\s+[A-Za-z0-9_]+\s*\(/.test(trimmed)) {
      const defLine = trimmed.endsWith(":") ? `${rawLine} ...` : rawLine;
      out.push(defLine);
      skipIndentGreaterThan = indent;
      justEmittedDefAtIndent = indent;
      continue;
    }

    // Top-level or class-level type annotations / constants (`FOO: int = 1` or `bar: str`)
    if (indent <= 4 && (/^[A-Za-z0-9_]+\s*:\s*[^=]+/.test(trimmed) || /^[A-Z][A-Z0-9_]+\s*=/.test(trimmed))) {
      const clean = rawLine.length > 120 ? rawLine.slice(0, 117) + "..." : rawLine;
      out.push(clean);
    }
  }

  return out.join("\n").trim();
}

function pruneStructuredDataOrDocs(ext: string, contentLf: string): string {
  if (ext === ".json") {
    try {
      const parsed = JSON.parse(contentLf) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const summary: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (k === "name" || k === "version" || k === "main" || k === "type" || k === "scripts") {
            summary[k] = v;
          } else if (
            (k === "dependencies" || k === "devDependencies") &&
            v &&
            typeof v === "object"
          ) {
            summary[k] = Object.keys(v as Record<string, unknown>);
          } else if (Array.isArray(v)) {
            summary[k] = `[Array(${v.length})]`;
          } else if (v && typeof v === "object") {
            summary[k] = `{${Object.keys(v as Record<string, unknown>).slice(0, 12).join(", ")}}`;
          } else {
            summary[k] = v;
          }
        }
        return JSON.stringify(summary, null, 2);
      }
    } catch {
      // fall through
    }
  }

  if (ext === ".md" || ext === ".mdx") {
    return contentLf
      .split("\n")
      .filter((ln) => /^#{1,3}\s+\S/.test(ln.trim()))
      .slice(0, 40)
      .join("\n");
  }

  // Generic fallback: keep first 35 non-empty lines capped at 1800 chars
  return contentLf
    .split("\n")
    .filter((ln) => ln.trim().length > 0)
    .slice(0, 35)
    .join("\n")
    .slice(0, 1800);
}

/**
 * Compresses a neighbor/dependency source file into typed AST/structural signatures
 * (`TZeroAlgorithm` / `RepoGraph` / `LocAgent` principle), retaining imports, exported types,
 * interfaces, class fields, and function/method signatures while stripping implementation bodies.
 */
export function pruneToAstSignatures(relPath: string, contentLf: string): AstPruneResult {
  const normalized = contentLf.replace(/\r\n?/g, "\n");
  const originalBytes = Buffer.byteLength(normalized, "utf8");
  const ext = path.extname(relPath).toLowerCase();

  let outline = "";
  if (JS_TS_EXTS.has(ext)) {
    outline = pruneBraceLanguage(normalized, true);
  } else if (ext === ".py") {
    outline = prunePythonSignatures(normalized);
  } else if (C_STYLE_EXTS.has(ext)) {
    outline = pruneBraceLanguage(normalized, false);
  } else {
    outline = pruneStructuredDataOrDocs(ext, normalized);
  }

  if (!outline) {
    outline = pruneStructuredDataOrDocs(ext, normalized);
  }

  const outlineBytes = Buffer.byteLength(outline, "utf8");
  const savedRatio =
    originalBytes > 0 ? Math.max(0, Math.round(((originalBytes - outlineBytes) / originalBytes) * 100)) : 0;

  return {
    outline,
    originalBytes,
    outlineBytes,
    savedRatio,
  };
}
