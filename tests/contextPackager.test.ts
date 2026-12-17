import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ContextPackager,
  PATCH_OUTPUT_CONTRACT,
} from "../electron/context/contextPackager.ts";

test("ContextPackager: Shot 1 puts all files in Bucket B; Shot 2 orders Bucket A -> Bucket B -> Bucket C and computes exact cache ratio", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pidev-ctx-test-"));
  try {
    fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "node_modules", "pkg"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "secret"), { recursive: true });

    const alphaContent = "export const alpha = 1;\n".repeat(10); // 240 bytes
    const zebraContent = "export const zebra = 2;\n".repeat(10); // 240 bytes
    const midContentV1 = "export const mid = 'v1';\n".repeat(10); // 250 bytes

    fs.writeFileSync(path.join(tmpDir, "src", "zebra.ts"), zebraContent, "utf8");
    fs.writeFileSync(path.join(tmpDir, "src", "alpha.ts"), alphaContent, "utf8");
    fs.writeFileSync(path.join(tmpDir, "src", "mid.ts"), midContentV1, "utf8");

    // Ignored by .gitignore and non-text rules
    fs.writeFileSync(path.join(tmpDir, ".gitignore"), "secret/\n*.ignored.ts\n", "utf8");
    fs.writeFileSync(path.join(tmpDir, "secret", "keys.ts"), "TOP_SECRET", "utf8");
    fs.writeFileSync(path.join(tmpDir, "src", "skip.ignored.ts"), "IGNORED", "utf8");
    fs.writeFileSync(path.join(tmpDir, "src", "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]));
    fs.writeFileSync(path.join(tmpDir, "node_modules", "pkg", "index.js"), "module.exports = {}", "utf8");

    const packager = new ContextPackager();

    // Shot 1: First time sending -> Bucket A is empty, Bucket B sorted ascending (alpha -> mid -> zebra)
    const shot1 = packager.packageShot(
      tmpDir,
      [
        "src/zebra.ts",
        "src/alpha.ts",
        "src/mid.ts",
        "secret/keys.ts",
        "src/skip.ignored.ts",
        "src/logo.png",
        "node_modules/pkg/index.js",
      ],
      "Initial architecture review"
    );

    assert.deepEqual(shot1.bucketAFiles, []);
    assert.deepEqual(shot1.bucketBFiles, ["src/alpha.ts", "src/mid.ts", "src/zebra.ts"]);
    assert.equal(shot1.metrics.cacheRatio, 0);
    assert.equal(shot1.metrics.selectedCount, 3);
    assert.ok(shot1.metrics.excludedFiles.includes("secret/keys.ts"));
    assert.ok(shot1.metrics.excludedFiles.includes("src/skip.ignored.ts"));
    assert.ok(shot1.metrics.excludedFiles.includes("src/logo.png"));

    // Modify `src/mid.ts` and add a new file `src/beta.ts`, leaving `src/alpha.ts` and `src/zebra.ts` untouched
    const midContentV2 = "export const mid = 'v2-updated';\n".repeat(10); // 330 bytes
    const betaContent = "export const beta = true;\n".repeat(5); // 130 bytes
    fs.writeFileSync(path.join(tmpDir, "src", "mid.ts"), midContentV2, "utf8");
    fs.writeFileSync(path.join(tmpDir, "src", "beta.ts"), betaContent, "utf8");

    // Preview metrics MUST NOT mutate lastShotFileHashes
    const preview = packager.previewMetrics(tmpDir, [
      "src/zebra.ts",
      "src/beta.ts",
      "src/mid.ts",
      "src/alpha.ts",
    ]);
    const expectedABytes = Buffer.byteLength(alphaContent) + Buffer.byteLength(zebraContent); // 480
    const expectedBBytes = Buffer.byteLength(betaContent) + Buffer.byteLength(midContentV2); // 460
    const expectedRatio = Math.round((expectedABytes / (expectedABytes + expectedBBytes)) * 1000) / 10;

    assert.equal(preview.bucketACount, 2);
    assert.equal(preview.bucketBCount, 2);
    assert.equal(preview.bucketABytes, expectedABytes);
    assert.equal(preview.bucketBBytes, expectedBBytes);
    assert.equal(preview.cacheRatio, expectedRatio);

    // Shot 2: Verify deterministic Bucket A -> Bucket B -> Bucket C ordering
    const shot2 = packager.packageShot(
      tmpDir,
      ["src/zebra.ts", "src/beta.ts", "src/mid.ts", "src/alpha.ts"],
      "Implement feature X"
    );

    assert.deepEqual(shot2.bucketAFiles, ["src/alpha.ts", "src/zebra.ts"]);
    assert.deepEqual(shot2.bucketBFiles, ["src/beta.ts", "src/mid.ts"]);
    assert.equal(shot2.metrics.cacheRatio, expectedRatio);

    // Check strict positional ordering in final payload string:
    // Frozen Prefix (alpha < zebra) -> Active Delta (beta < mid) -> Patch Contract -> Task Prompt
    const idxFrozen = shot2.payload.indexOf("# Workspace Files (Frozen Prefix)");
    const idxAlpha = shot2.payload.indexOf("### File: `src/alpha.ts`");
    const idxZebra = shot2.payload.indexOf("### File: `src/zebra.ts`");
    const idxDelta = shot2.payload.indexOf("# Workspace Files (Active Delta)");
    const idxBeta = shot2.payload.indexOf("### File: `src/beta.ts`");
    const idxMid = shot2.payload.indexOf("### File: `src/mid.ts`");
    const idxContract = shot2.payload.indexOf(PATCH_OUTPUT_CONTRACT);
    const idxTask = shot2.payload.indexOf("# Task\nImplement feature X");

    assert.equal(idxFrozen, 0, "Frozen Prefix must begin at byte index 0 for LLM prefix caching");
    assert.ok(idxFrozen < idxAlpha);
    assert.ok(idxAlpha < idxZebra);
    assert.ok(idxZebra < idxDelta);
    assert.ok(idxDelta < idxBeta);
    assert.ok(idxBeta < idxMid);
    assert.ok(idxMid < idxContract);
    assert.ok(idxContract < idxTask);

    // Shot 3: When only `src/mid.ts` changes again while alpha, beta, zebra stay untouched,
    // verify Bucket A grows to [alpha, beta, zebra] in ascending order
    fs.writeFileSync(path.join(tmpDir, "src", "mid.ts"), "export const mid = 'v3';\n", "utf8");
    const shot3 = packager.packageShot(
      tmpDir,
      ["src/zebra.ts", "src/beta.ts", "src/mid.ts", "src/alpha.ts"],
      "Follow-up tweak"
    );
    assert.deepEqual(shot3.bucketAFiles, ["src/alpha.ts", "src/beta.ts", "src/zebra.ts"]);
    assert.deepEqual(shot3.bucketBFiles, ["src/mid.ts"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
