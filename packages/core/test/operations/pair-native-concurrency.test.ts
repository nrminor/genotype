import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "vitest";

const run = promisify(execFile);
const loader = fileURLToPath(new URL("../../src/native/index.cjs", import.meta.url));
const script = String.raw`
const assert = require("node:assert/strict");
const { PairedFastqSequenceSorter } = require(process.argv[1]);
const sorter = PairedFastqSequenceSorter.create(false, true);
const empty = Buffer.alloc(0), zero = [0, 0];
const mate = { count: 1, nameData: empty, nameOffsets: zero, descriptionData: empty, descriptionOffsets: zero, sequenceData: empty, sequenceOffsets: zero, qualityData: empty, qualityOffsets: zero };
const batch = { pairIdData: empty, pairIdOffsets: zero, r1Present: Buffer.from([1]), r2Present: Buffer.from([0]), r1DescriptionPresent: Buffer.from([0]), r2DescriptionPresent: Buffer.from([0]), r1Encoding: Buffer.from([0]), r2Encoding: Buffer.from([0]), r1: mate, r2: mate };
let checked = false;
Object.defineProperty(batch, "pairIdData", { get() {
  checked = true;
  assert.throws(() => sorter.finishInput(), /in flight/);
  const forbidden = { get pairIdData() { throw new Error("overlap accessed batch"); } };
  assert.throws(() => sorter.pushBatch(forbidden), /in flight/);
  return empty;
} });
(async () => {
  const pushed = sorter.pushBatch(batch);
  assert.ok(checked);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  assert.throws(() => sorter.finishInput(), /in flight/);
  const closed = sorter.close();
  assert.throws(() => sorter.finishInput(), /closed/);
  await Promise.all([pushed, closed]);
  const failing = PairedFastqSequenceSorter.create(false, true);
  const bad = { pairIdData: empty, pairIdOffsets: zero, r1Present: Buffer.from([1]), r2Present: Buffer.from([0]), r1DescriptionPresent: Buffer.from([0]), r2DescriptionPresent: Buffer.from([0]), r1Encoding: Buffer.from([0]), r2Encoding: Buffer.from([0]), r1: mate, r2: { ...mate, count: 0 } };
  const failedPush = failing.pushBatch(bad);
  const closedAfterFailure = failing.close();
  const settled = await Promise.allSettled([failedPush, closedAfterFailure]);
  assert.equal(settled[0].status, "rejected");
  assert.equal(settled[1].status, "fulfilled");
})().catch(e => { console.error(e); process.exitCode = 1; });
`;

test("native sorter rejects overlapping submissions before reading batch fields and after close", async () => {
  await run(process.execPath, ["-e", script, loader], { timeout: 8000 });
});

const failedPreparation = String.raw`
const assert = require("node:assert/strict");
const { PairedFastqSequenceSorter } = require(process.argv[1]);
const sorter = PairedFastqSequenceSorter.create(false, true);
let close;
const batch = { get pairIdData() { close = sorter.close(); throw new Error("conversion failed"); } };
(async () => {
  assert.throws(() => sorter.pushBatch(batch), /conversion failed/);
  assert.throws(() => sorter.finishInput(), /closed/);
  await close;
})().catch(e => { console.error(e); process.exitCode = 1; });
`;

test("native close settles if input conversion fails after reentrant close", async () => {
  await run(process.execPath, ["-e", failedPreparation, loader], { timeout: 8000 });
});

test("Promise backend rejects overlapping work before reading batch columns", async () => {
  const { createPairedSequenceSorter } = await import("@genotype-ts/core/backend/service");
  const sorter = await createPairedSequenceSorter({ mode: "memory" });
  let concurrent: Promise<void> | undefined;
  const empty = new Uint8Array();
  const offsets = new Uint32Array([0, 0]);
  const mate = {
    count: 1,
    nameData: empty,
    nameOffsets: offsets,
    descriptionData: empty,
    descriptionOffsets: offsets,
    sequenceData: empty,
    sequenceOffsets: offsets,
    qualityData: empty,
    qualityOffsets: offsets,
  };
  const batch = {
    get pairIdData() {
      concurrent = sorter.finishInput();
      return empty;
    },
    pairIdOffsets: offsets,
    r1Present: Uint8Array.of(1),
    r2Present: Uint8Array.of(0),
    r1DescriptionPresent: Uint8Array.of(0),
    r2DescriptionPresent: Uint8Array.of(0),
    r1Encoding: Uint8Array.of(0),
    r2Encoding: Uint8Array.of(0),
    r1: mate,
    r2: mate,
  };
  const pushed = sorter.pushBatch(batch);
  await expect(concurrent).rejects.toThrow(/in flight/);
  const closed = sorter.close();
  await expect(sorter.readBatch(1)).rejects.toThrow(/closed/);
  await pushed;
  await closed;
});

const spillCleanup = String.raw`
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { PairedFastqSequenceSorter } = require(process.argv[1]);
const [dir, mode] = process.argv.slice(2);
const sorter = PairedFastqSequenceSorter.create(false, false, 1, dir);
const empty = Buffer.alloc(0), zero = [0, 0], one = [0, 1], base = Buffer.from("A"), quality = Buffer.from("!");
const r1 = { count: 1, nameData: base, nameOffsets: one, descriptionData: empty, descriptionOffsets: zero, sequenceData: base, sequenceOffsets: one, qualityData: quality, qualityOffsets: one };
const r2 = { count: 1, nameData: empty, nameOffsets: zero, descriptionData: empty, descriptionOffsets: zero, sequenceData: empty, sequenceOffsets: zero, qualityData: empty, qualityOffsets: zero };
const batch = { pairIdData: base, pairIdOffsets: one, r1Present: Buffer.from([1]), r2Present: Buffer.from([0]), r1DescriptionPresent: Buffer.from([0]), r2DescriptionPresent: Buffer.from([0]), r1Encoding: Buffer.from([0]), r2Encoding: Buffer.from([0]), r1, r2 };
(async () => {
  await sorter.pushBatch(batch);
  assert.ok(fs.readdirSync(dir).length, "fixture must create a run");
  if (mode === "early") {
    const pending = sorter.pushBatch(batch);
    const close = sorter.close();
    assert.throws(() => sorter.readBatch(1), /closed/);
    await Promise.all([pending, close]);
  } else {
    const open = [];
    try {
      for (;;) open.push(fs.openSync("/dev/null", "r"));
    } catch (error) {
      assert.equal(error.code, "EMFILE");
    }
    try { await assert.rejects(sorter.pushBatch(batch)); }
    finally { for (const fd of open) fs.closeSync(fd); }
    await sorter.close();
  }
  assert.deepEqual(fs.readdirSync(dir), []);
})().catch(e => { console.error(e); process.exitCode = 1; });
`;

test.each(["early", "failure"])("native %s close removes spill files", async (mode) => {
  const { mkdtemp, rmdir } = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = await mkdtemp(path.join(os.tmpdir(), "genotype-pair-runs-"));
  try {
    await run(
      "/bin/sh",
      [
        "-c",
        'ulimit -n 128; exec "$@"',
        "pair-test",
        process.execPath,
        "-e",
        spillCleanup,
        loader,
        dir,
        mode,
      ],
      { timeout: 8000 }
    );
  } finally {
    await rmdir(dir);
  }
});
