import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import {
  buildFallbackCompletionMarkdown,
  extractCompletionPreview,
} from "../electron/compat/uiCompatServer.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const indexHtml = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");

function extractFunctionSource(source: string, name: string): string {
  const escName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const startRe = new RegExp(`^([ \\t]*)function ${escName}\\(`, "m");
  const m = startRe.exec(source);
  assert.ok(m, `Function ${name} not found in public/index.html`);
  const indent = m[1];
  const start = m.index;
  const endRe = new RegExp(`^${indent}\\}`, "m");
  const afterStart = source.slice(start);
  const firstNewline = afterStart.indexOf("\n");
  assert.notEqual(firstNewline, -1, `Newline not found for ${name}`);
  const endMatch = endRe.exec(afterStart.slice(firstNewline + 1));
  assert.ok(endMatch, `Closing brace not found for ${name}`);
  const endIdx = start + firstNewline + 1 + endMatch.index + endMatch[0].length;
  return source.slice(start, endIdx);
}

function createMarkdownSandbox() {
  const fnNames = [
    "escapeHtml",
    "escapeAttr",
    "parseFileTokenAndLine",
    "resolveFileMention",
    "buildFileRefHtml",
    "safeDecodeUri",
    "decodeLocalFileHref",
    "isLikelyDirectoryPath",
    "formatPathDisplayHtml",
    "formatFileLinkLabelHtml",
    "isImageFilePath",
    "splitDirAndBase",
    "buildExternalFileRefHtml",
    "buildInlineImagePreviewHtml",
    "renderInlineMarkdown",
  ];
  const snippets = fnNames.map((n) => extractFunctionSource(indexHtml, n)).join("\n\n");
  const sandbox = {
    state: {
      touchedFiles: new Map(),
      fileIndex: {
        root: null,
        byRelPath: new Map(),
        byBasename: new Map(),
        extraResolved: new Map(),
      },
      activeCwd: null,
    },
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(snippets, sandbox);
  return sandbox as unknown as {
    renderInlineMarkdown: (text: string, opts?: { enableFileLinks?: boolean }) => string;
  };
}

function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, "");
}

test("extractCompletionPreview strips markdown/comments/code fences and truncates", () => {
  const raw = [
    "<!--pidev:speaker=gemini-->",
    "## 완료 보고",
    "파일 [index.html](file:///home/qownsdud/Pidev/public/index.html) 및 `electron/main.ts`를 **수정**했습니다.",
    "```ts",
    "const x = 1;",
    "```",
  ].join("\n");
  assert.equal(
    extractCompletionPreview(raw),
    "완료 보고 파일 index.html 및 electron/main.ts를 수정했습니다. [코드]"
  );

  const long = "가".repeat(150);
  const trunc = extractCompletionPreview(long, 40);
  assert.equal(trunc.length, 40);
  assert.ok(trunc.endsWith("…"));
});

test("markdown file/path rendering keeps full paths visible", () => {
  const { renderInlineMarkdown } = createMarkdownSandbox();

  // Inline code file path keeps directory + filename visible
  const codeFileHtml = renderInlineMarkdown("`/home/qownsdud/Pidev/public/index.html`");
  assert.match(codeFileHtml, /class="file-ref"/);
  assert.equal(stripTags(codeFileHtml), "/home/qownsdud/Pidev/public/index.html");

  // Inline code directory path stays plain <code> with full path visible
  const codeDirHtml = renderInlineMarkdown("`/home/qownsdud/.local/opt/pidev-desktop`");
  assert.equal(codeDirHtml, "<code>/home/qownsdud/.local/opt/pidev-desktop</code>");

  // Markdown file:// link with basename label shows full path
  const fileLinkBase = renderInlineMarkdown("[index.html](file:///home/qownsdud/Pidev/public/index.html)");
  assert.match(fileLinkBase, /class="file-ref"/);
  assert.equal(stripTags(fileLinkBase), "/home/qownsdud/Pidev/public/index.html");

  // Markdown file:// link with line range keeps directory, filename, and :10-20
  const fileLinkRange = renderInlineMarkdown("[notes.md](file:///home/qownsdud/Pidev/docs/notes.md#L10-L20)");
  assert.equal(stripTags(fileLinkRange), "/home/qownsdud/Pidev/docs/notes.md:10-20");

  // Markdown file:// link with descriptive label shows BOTH label and full path
  const fileLinkDesc = renderInlineMarkdown("[설정 파일](file:///home/qownsdud/.config/pidev/settings.json)");
  assert.equal(stripTags(fileLinkDesc), "설정 파일 (/home/qownsdud/.config/pidev/settings.json)");

  // Markdown link where label itself starts with '/' is NOT stripped to basename
  const slashLabel = renderInlineMarkdown("[/home/qownsdud/foo/bar.ts](/home/qownsdud/foo/bar.ts)");
  assert.equal(stripTags(slashLabel), "/home/qownsdud/foo/bar.ts");

  // Directory markdown link marks data-is-dir="1" and shows full path
  const dirLink = renderInlineMarkdown("[pidev 폴더](file:///home/qownsdud/Pidev)");
  assert.match(dirLink, /data-is-dir="1"/);
  assert.equal(stripTags(dirLink), "pidev 폴더 (/home/qownsdud/Pidev)");

  // Regular https link stays an <a> tag
  const httpLink = renderInlineMarkdown("[GitHub](https://github.com/qownsdud/pidev-app)");
  assert.equal(
    httpLink,
    '<a href="https://github.com/qownsdud/pidev-app" target="_blank" rel="noopener noreferrer">GitHub</a>'
  );
});

test("buildFallbackCompletionMarkdown returns clear Korean completion messages", () => {
  assert.equal(buildFallbackCompletionMarkdown(), "작업이 완료되었습니다.");
  assert.equal(
    buildFallbackCompletionMarkdown({ toolCount: 3 }),
    "작업이 완료되었습니다. (실행 단계 3개)"
  );
  const withPatches = buildFallbackCompletionMarkdown({
    patchedRelPaths: ["a.ts", "b.ts"],
  });
  assert.ok(withPatches.includes("작업이 완료되었습니다."));
  assert.ok(withPatches.includes("`a.ts`"));
  assert.ok(withPatches.includes("`b.ts`"));
});

test("completion banner, trace cleanup, and mid-turn invalidation guards are wired", () => {
  assert.ok(indexHtml.includes(".activity-bar.done"));
  assert.ok(indexHtml.includes("function finalizeRunningTraceCards("));
  assert.ok(indexHtml.includes("작업이 완료되었습니다."));
  assert.ok(indexHtml.includes("state.completionBanner"));

  const serverSrc = fs.readFileSync(
    path.join(__dirname, "..", "electron", "compat", "uiCompatServer.ts"),
    "utf8"
  );
  const modelIdx = serverSrc.indexOf('pathname === "/api/session/model"');
  const thinkingIdx = serverSrc.indexOf('pathname === "/api/session/thinking"');
  const abortIdx = serverSrc.indexOf('pathname === "/api/session/abort"');
  assert.ok(modelIdx > 0 && thinkingIdx > modelIdx && abortIdx > thinkingIdx);

  const modelBlock = serverSrc.slice(modelIdx, thinkingIdx);
  const thinkingBlock = serverSrc.slice(thinkingIdx, abortIdx);
  assert.ok(modelBlock.includes("if (sess.isStreaming)"));
  assert.ok(modelBlock.includes("sess.pendingInvalidate = true"));
  assert.ok(thinkingBlock.includes("if (sess.isStreaming)"));
  assert.ok(thinkingBlock.includes("sess.pendingInvalidate = true"));
});
