import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { applyBuiltinFuzzyPatch } from "../electron/patch/builtinFuzzyPatcher.ts";
import {
  PatchSecurityError,
  normalizePatches,
  restoreEol,
} from "../electron/patch/patchNormalizer.ts";

test("patchNormalizer & builtinFuzzyPatcher: preserves CRLF line endings cleanly", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pidev-patch-crlf-"));
  try {
    const crlfOriginal = [
      "export function greet(name: string) {",
      "  const prefix = 'Hello';",
      "  return `${prefix}, ${name}!`;",
      "}",
      "",
    ].join("\r\n");

    fs.writeFileSync(path.join(tmpDir, "greet.ts"), crlfOriginal, "utf8");

    const response = `
[PIDEV-PATCH-V1]
\`\`\`diff
--- a/greet.ts
+++ b/greet.ts
@@ -1,4 +1,4 @@
 export function greet(name: string) {
-  const prefix = 'Hello';
+  const prefix = 'Welcome';
   return \`\${prefix}, \${name}!\`;
 }
\`\`\`
[/PIDEV-PATCH-V1]
`;

    const patches = normalizePatches(tmpDir, response);
    assert.equal(patches.length, 1);
    assert.equal(patches[0].originalEol, "CRLF");

    const res = applyBuiltinFuzzyPatch(patches[0]);
    assert.equal(res.ok, true);

    const diskContent = restoreEol(res.contentLf, patches[0].originalEol);
    assert.ok(diskContent.includes("\r\n"), "Output must preserve CRLF");
    assert.ok(!diskContent.replace(/\r\n/g, "").includes("\n"), "No bare LF allowed in CRLF file");
    assert.ok(diskContent.includes("const prefix = 'Welcome';\r\n"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("builtinFuzzyPatcher: fuzzy indentation realignment (base offset shift + relative nested indent)", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pidev-patch-indent-"));
  try {
    // Real file has method indented 4 spaces inside a class, using 4-space indent steps
    const original = [
      "export class OrderService {",
      "    computeTotal(items: number[]) {",
      "        let sum = 0;",
      "        for (const x of items) {",
      "            sum += x;",
      "        }",
      "        return sum;",
      "    }",
      "}",
      "",
    ].join("\n");

    fs.writeFileSync(path.join(tmpDir, "service.ts"), original, "utf8");

    // Model emitted hunk starting at column 0 with 2-space indent steps inside markdown list!
    const response = `
1. Updated \`service.ts\`:
   \`\`\`diff
   --- a/service.ts
   +++ b/service.ts
   @@ -1,7 +1,10 @@
    computeTotal(items: number[]) {
      let sum = 0;
      for (const x of items) {
   -    sum += x;
   +    if (x > 0) {
   +      sum += x;
   +    }
      }
      return sum;
    }
   \`\`\`
`;

    const patches = normalizePatches(tmpDir, response);
    assert.equal(patches.length, 1);

    const res = applyBuiltinFuzzyPatch(patches[0]);
    assert.equal(res.ok, true);

    const expected = [
      "export class OrderService {",
      "    computeTotal(items: number[]) {",
      "        let sum = 0;",
      "        for (const x of items) {",
      "            if (x > 0) {",
      "                sum += x;",
      "            }",
      "        }",
      "        return sum;",
      "    }",
      "}",
      "",
    ].join("\n");

    assert.equal(res.contentLf, expected);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("builtinFuzzyPatcher: wildcard `...` ellipsis anchor matching preserves all skipped lines", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pidev-patch-ellipsis-"));
  try {
    const middleLines = Array.from({ length: 40 }, (_, i) => `  const step${i} = ${i};`);
    const original = [
      "export function pipeline() {",
      "  const version = 1;",
      "  const mode = 'legacy';",
      ...middleLines,
      "  const finished = false;",
      "  return { version, mode, finished };",
      "}",
      "",
    ].join("\n");

    fs.writeFileSync(path.join(tmpDir, "pipeline.ts"), original, "utf8");

    const response = `
[PIDEV-PATCH-V1]
\`\`\`diff
--- a/pipeline.ts
+++ b/pipeline.ts
@@ -1,45 +1,45 @@
 export function pipeline() {
-  const version = 1;
-  const mode = 'legacy';
+  const version = 2;
+  const mode = 'modern';
 ...
-  const finished = false;
+  const finished = true;
   return { version, mode, finished };
 }
\`\`\`
[/PIDEV-PATCH-V1]
`;

    const patches = normalizePatches(tmpDir, response);
    assert.equal(patches.length, 1);

    const res = applyBuiltinFuzzyPatch(patches[0]);
    assert.equal(res.ok, true);
    assert.ok(res.contentLf.includes("  const version = 2;\n  const mode = 'modern';"));
    assert.ok(res.contentLf.includes("  const step0 = 0;"));
    assert.ok(res.contentLf.includes("  const step39 = 39;"));
    assert.ok(res.contentLf.includes("  const finished = true;"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("patchNormalizer & builtinFuzzyPatcher: new file creation, file deletion, and `../` path traversal blocking", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pidev-patch-ops-"));
  try {
    fs.writeFileSync(path.join(tmpDir, "obsolete.ts"), "export const old = 1;\n", "utf8");

    const validResponse = `
[PIDEV-PATCH-V1]
\`\`\`diff
--- /dev/null
+++ b/src/created.ts
@@ -0,0 +1,3 @@
+export function created(): string {
+  return "ok";
+}
\`\`\`

\`\`\`diff
--- a/obsolete.ts
+++ /dev/null
@@ -1 +0,0 @@
-export const old = 1;
\`\`\`
[/PIDEV-PATCH-V1]
`;

    const patches = normalizePatches(tmpDir, validResponse);
    assert.equal(patches.length, 2);

    const createPatch = patches.find((p) => p.relPath === "src/created.ts")!;
    assert.equal(createPatch.operation, "create");
    const createRes = applyBuiltinFuzzyPatch(createPatch);
    assert.equal(createRes.ok, true);
    assert.equal(
      createRes.contentLf,
      'export function created(): string {\n  return "ok";\n}\n'
    );

    const deletePatch = patches.find((p) => p.relPath === "obsolete.ts")!;
    assert.equal(deletePatch.operation, "delete");
    const deleteRes = applyBuiltinFuzzyPatch(deletePatch);
    assert.equal(deleteRes.ok, true);

    // Path traversal attack (`../outside.ts`) MUST throw PatchSecurityError immediately
    const traversalResponse = `
[PIDEV-PATCH-V1]
\`\`\`diff
--- /dev/null
+++ b/../../outside_pwn.ts
@@ -0,0 +1 @@
+pwned
\`\`\`
[/PIDEV-PATCH-V1]
`;
    assert.throws(
      () => normalizePatches(tmpDir, traversalResponse),
      (err: unknown) => err instanceof PatchSecurityError
    );

    // Absolute path attack (`/etc/passwd`) MUST throw PatchSecurityError immediately
    const absPathResponse = `
[PIDEV-PATCH-V1]
\`\`\`diff
--- a//etc/passwd
+++ b//etc/passwd
@@ -1 +1 @@
-root
+hacked
\`\`\`
[/PIDEV-PATCH-V1]
`;
    assert.throws(
      () => normalizePatches(tmpDir, absPathResponse),
      (err: unknown) => err instanceof PatchSecurityError
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
