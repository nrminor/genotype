import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "vitest";

const run = promisify(execFile);
const loader = fileURLToPath(new URL("../../src/native/index.cjs", import.meta.url));

// Keep the worker's environment teardown in a child process. An addon abort
// becomes a test failure instead of taking the test runner down with it.
const worker = String.raw`
const { parentPort, workerData: { loader, dir, mode } } = require("node:worker_threads");
const assert = require("node:assert/strict");
const { readdirSync } = require("node:fs");
const { FastqSequenceSorter } = require(loader);
const sorter = FastqSequenceSorter.create({
  order: "asc", memory: false, fasta: false, memoryBudget: 1, tempDir: dir,
});

(async () => {
  const payload = Uint8Array.of(65);
  const offsets = Uint32Array.of(0, 1);
  for (let i = 0; i < 12; i++) {
    await sorter.pushBatch(payload, offsets, payload, offsets, payload, offsets, payload, offsets, 1);
  }
  assert.ok(readdirSync(dir).length > 0, "fixture must spill");
  if (mode === "idle") {
    parentPort.on("message", () => {});
    parentPort.postMessage("idle");
    return;
  }

  await sorter.finishInput();
  const track = new Int32Array(new SharedArrayBuffer(4));
  sorter.readBatch(1).catch(() => {});
  // Stay in this JS turn. An accepted second pull means the first has left
  // the native reply slot without giving JS a chance to receive its reply.
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      sorter.readBatch(1).catch(() => {});
      break;
    } catch (error) {
      if (!/already in flight/.test(error.message) || Date.now() >= deadline) throw error;
      Atomics.wait(track, 0, 0, 1);
    }
  }
  parentPort.postMessage("queued");
  Atomics.wait(track, 0, 0);
})().catch((error) => { throw error; });
`;

const child = String.raw`
const { Worker } = require("node:worker_threads");
const assert = require("node:assert/strict");
const [source, loader, dir, mode] = process.argv.slice(1);
const worker = new Worker(source, { eval: true, workerData: { loader, dir, mode } });
worker.once("error", (error) => { throw error; });
worker.once("exit", () => { process.exitCode = 1; });
worker.once("message", async (message) => {
  assert.equal(message, mode);
  worker.removeAllListeners("exit");
  await worker.terminate();
});
`;

const runtimes = [{ name: "Node", command: process.execPath }];
if (process.env.GENOTYPE_TEST_BUN_NATIVE === "1") {
  runtimes.push({ name: "Bun", command: "bun" });
}
const cases = runtimes.flatMap((runtime) =>
  ["idle", "queued"].map((mode) => ({ ...runtime, mode }))
);

test.each(cases)(
  "cleans up native sorter when its $name worker exits ($mode)",
  async ({ command, mode }) => {
    const dir = await mkdtemp(join(tmpdir(), "genotype-sort-shutdown-"));
    try {
      await run(command, ["-e", child, worker, loader, dir, mode], { timeout: 8000 });
      expect(await readdir(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  10000
);
