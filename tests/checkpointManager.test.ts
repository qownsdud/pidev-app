import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { executeCascadePatchWithCheckpoint } from "../electron/patch/cascadePatchEngine.ts";
import { CheckpointManager } from "../electron/patch/checkpointManager.ts";

test("CheckpointManager: multi-file modify + create + delete patch rolls back 100% byte-for-byte including CRLF and permissions", async () => {
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), "pidev-cp-ws-"));
  const cpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pidev-cp-store-"));

  try {
    fs.mkdirSync(path.join(wsDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(wsDir, "scripts"), { recursive: true });

    const origModifyPath = path.join(wsDir, "src", "config.ts");
    const origModifyBytes = Buffer.from(
      "export const PORT = 55155;\r\nexport const HOST = '127.0.0.1';\r\n",
      "utf8"
    );
    fs.writeFileSync(origModifyPath, origModifyBytes);

    const origDeletePath = path.join(wsDir, "scripts", "legacy.sh");
    const origDeleteBytes = Buffer.from("#!/usr/bin/env bash\necho legacy\n", "utf8");
    fs.writeFileSync(origDeletePath, origDeleteBytes, { mode: 0o755 });
    fs.chmodSync(origDeletePath, 0o755);
    const origDeleteMode = fs.statSync(origDeletePath).mode & 0o777;

    const newFilePath = path.join(wsDir, "src", "nested", "brandNew.ts");

    const cpManager = new CheckpointManager(cpRoot, 30);

    const patchPayload = `
[PIDEV-PATCH-V1]
\`\`\`diff
--- a/src/config.ts
+++ b/src/config.ts
@@ -1,2 +1,3 @@
-export const PORT = 55155;
+export const PORT = 55156;
 export const HOST = '127.0.0.1';
+export const STRICT = true;
\`\`\`

\`\`\`diff
--- /dev/null
+++ b/src/nested/brandNew.ts
@@ -0,0 +1,2 @@
+export const created = true;
+export const version = 1;
\`\`\`

\`\`\`diff
--- a/scripts/legacy.sh
+++ /dev/null
@@ -1,2 +0,0 @@
-#!/usr/bin/env bash
-echo legacy
\`\`\`
[/PIDEV-PATCH-V1]
`;

    const shotId = "shot-rollback-e2e-001";
    const applied = await executeCascadePatchWithCheckpoint(
      wsDir,
      shotId,
      patchPayload,
      {
        ollamaBaseUrl: "http://127.0.0.1:65530", // unused because fuzzy/mpatch succeeds
        neuralMergeModel: "Osmosis/Osmosis-Apply-1.7B",
      },
      cpManager
    );

    assert.equal(applied.allApplied, true);
    assert.equal(applied.checkpointCreated, true);

    // Confirm workspace was actually mutated
    assert.ok(fs.readFileSync(origModifyPath, "utf8").includes("PORT = 55156;\r\n"));
    assert.equal(fs.existsSync(newFilePath), true);
    assert.equal(fs.existsSync(origDeletePath), false);
    // Working tree must NOT be polluted by checkpoint metadata
    assert.equal(fs.existsSync(path.join(wsDir, ".checkpoints")), false);

    // Execute atomic rollback
    const rb = cpManager.rollback(wsDir, shotId);
    assert.deepEqual(rb.restored.sort(), ["scripts/legacy.sh", "src/config.ts"]);
    assert.deepEqual(rb.deleted, ["src/nested/brandNew.ts"]);

    // Verify 100% byte-for-byte identity & file mode & directory cleanup
    assert.equal(Buffer.compare(fs.readFileSync(origModifyPath), origModifyBytes), 0);
    assert.equal(fs.existsSync(origDeletePath), true);
    assert.equal(Buffer.compare(fs.readFileSync(origDeletePath), origDeleteBytes), 0);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(origDeletePath).mode & 0o777, origDeleteMode);
    }
    assert.equal(fs.existsSync(newFilePath), false);
    assert.equal(
      fs.existsSync(path.join(wsDir, "src", "nested")),
      false,
      "Empty newly-created parent directory should be cleaned up on rollback"
    );
  } finally {
    fs.rmSync(wsDir, { recursive: true, force: true });
    fs.rmSync(cpRoot, { recursive: true, force: true });
  }
});
