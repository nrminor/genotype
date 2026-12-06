import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPairedSequenceSorter } from "@genotype-ts/core/backend/service";
import type { PairBatch } from "@genotype-ts/core/backend/types";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "vitest";

const run = promisify(execFile);
const loader = fileURLToPath(new URL("../../src/native/index.cjs", import.meta.url));
const script = String.raw`
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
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
  await run(process.execPath, ["--input-type=module", "-e", script, loader], { timeout: 8000 });
}, 10000);

const failedPreparation = String.raw`
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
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
  await run(process.execPath, ["--input-type=module", "-e", failedPreparation, loader], {
    timeout: 8000,
  });
}, 10000);

test("Promise backend rejects overlapping work before reading batch columns", async () => {
  const sorter = await createPairedSequenceSorter({ mode: "memory" });
  let concurrent: Promise<void> | undefined;
  let overlap: Promise<void> | undefined;
  let overlapRead = false;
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
      overlap = sorter.pushBatch({
        ...orphanBatch(),
        get pairIdData(): Uint8Array {
          overlapRead = true;
          throw new Error("overlap accessed batch");
        },
      });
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
  await expect(overlap).rejects.toThrow(/in flight/);
  expect(overlapRead).toBe(false);
  const closed = sorter.close();
  await expect(sorter.readBatch(1)).rejects.toThrow(/closed/);
  await pushed;
  await closed;
});

const spillCleanup = String.raw`
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
const require = createRequire(import.meta.url);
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

test.each(["early", "failure"])(
  "native %s close removes spill files",
  async (mode) => {
    const dir = await mkdtemp(join(tmpdir(), "genotype-pair-runs-"));
    try {
      await run(
        "/bin/sh",
        [
          "-c",
          'ulimit -n 128; exec "$@"',
          "pair-test",
          process.execPath,
          "--input-type=module",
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
  },
  10000
);

const nativeInput = String.raw`
const empty = Buffer.alloc(0);
const zero = [0, 0], one = [0, 1];
const base = Buffer.from("A"), quality = Buffer.from("!");
const r1 = {
  count: 1,
  nameData: base, nameOffsets: one,
  descriptionData: empty, descriptionOffsets: zero,
  sequenceData: base, sequenceOffsets: one,
  qualityData: quality, qualityOffsets: one,
};
const r2 = {
  count: 1,
  nameData: empty, nameOffsets: zero,
  descriptionData: empty, descriptionOffsets: zero,
  sequenceData: empty, sequenceOffsets: zero,
  qualityData: empty, qualityOffsets: zero,
};
const batch = {
  pairIdData: base, pairIdOffsets: one,
  r1Present: Buffer.from([1]), r2Present: Buffer.from([0]),
  r1DescriptionPresent: Buffer.from([0]), r2DescriptionPresent: Buffer.from([0]),
  r1Encoding: Buffer.from([0]), r2Encoding: Buffer.from([0]),
  r1, r2,
};
`;

test("native conversion failure releases the reservation without requiring close", async () => {
  const source = String.raw`
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const { PairedFastqSequenceSorter } = createRequire(import.meta.url)(process.argv[1]);
const sorter = PairedFastqSequenceSorter.create(false, true);
${nativeInput}
assert.throws(() => sorter.pushBatch({
  get pairIdData() { throw new Error("conversion failed"); },
}), /conversion failed/);
await sorter.pushBatch(batch);
await sorter.finishInput();
assert.equal((await sorter.readBatch(1)).r1.count, 1);
assert.equal(await sorter.readBatch(1), null);
await sorter.close();
`;
  await run(process.execPath, ["--input-type=module", "-e", source, loader], { timeout: 8000 });
}, 10000);

test("native close creation permits promise-hook finishInput reentry without deadlock", async () => {
  const source = String.raw`
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { promiseHooks } from "node:v8";
const { PairedFastqSequenceSorter } = createRequire(import.meta.url)(process.argv[1]);
const sorter = PairedFastqSequenceSorter.create(false, true);
let entered = false;
let finished;
const stop = promiseHooks.onInit(() => {
  if (entered) return;
  entered = true;
  finished = sorter.finishInput();
});
const close = sorter.close();
stop();
assert.equal(entered, true, "close must create a promise while the hook is installed");
await Promise.all([finished, close]);
assert.throws(() => sorter.close(), /closed/);
`;
  await run(process.execPath, ["--input-type=module", "-e", source, loader], { timeout: 3000 });
}, 5000);

test("reentrant native close wins while the outer close is creating its promise", async () => {
  const source = String.raw`
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { promiseHooks } from "node:v8";
const { PairedFastqSequenceSorter } = createRequire(import.meta.url)(process.argv[1]);
const sorter = PairedFastqSequenceSorter.create(false, true);
let entered = false;
let innerClose;
const stop = promiseHooks.onInit(() => {
  if (entered) return;
  entered = true;
  innerClose = sorter.close();
});
const outerClose = sorter.close();
stop();
assert.equal(entered, true, "close must create a promise while the hook is installed");
const [inner, outer] = await Promise.allSettled([innerClose, outerClose]);
assert.equal(inner.status, "fulfilled");
assert.equal(outer.status, "rejected");
assert.match(outer.reason.message, /closed/);
assert.throws(() => sorter.close(), /closed/);
`;
  await run(process.execPath, ["--input-type=module", "-e", source, loader], { timeout: 3000 });
}, 5000);

test.each(["idle", "pending", "getter-exit"])(
  "worker teardown removes live spill resources (%s)",
  async (mode) => {
    const dir = await mkdtemp(join(tmpdir(), "genotype-pair-worker-"));
    const workerSource = String.raw`
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import { parentPort, workerData } from "node:worker_threads";
const { PairedFastqSequenceSorter } = createRequire(workerData.loader)(workerData.loader);
const sorter = PairedFastqSequenceSorter.create(false, false, 1, workerData.dir);
${nativeInput}
await sorter.pushBatch(batch);
assert.ok(fs.readdirSync(workerData.dir).length, "fixture must create spill resources");
if (workerData.mode === "getter-exit") {
  sorter.pushBatch({ get pairIdData() { process.exit(0); } });
} else {
  if (workerData.mode === "pending") sorter.pushBatch(batch);
  parentPort.postMessage("ready");
  setInterval(() => {}, 1000);
}
`;
    const source = String.raw`
import assert from "node:assert/strict";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
const worker = new Worker(new URL("data:text/javascript," + encodeURIComponent(process.argv[4])), {
  workerData: { loader: process.argv[1], dir: process.argv[2], mode: process.argv[3] },
});
if (process.argv[3] === "getter-exit") {
  const [code] = await once(worker, "exit");
  assert.equal(code, 0);
} else {
  const [message] = await once(worker, "message");
  assert.equal(message, "ready");
  await worker.terminate();
}
`;
    try {
      await run(
        process.execPath,
        ["--input-type=module", "-e", source, loader, dir, mode, workerSource],
        {
          timeout: 8000,
        }
      );
      expect(await readdir(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  10000
);

function orphanBatch(): PairBatch {
  const bytes = (...values: number[]) => Uint8Array.of(255, ...values, 254).subarray(1, -1);
  const offsets = (end: number) => Uint32Array.of(999, 0, end, 999).subarray(1, 3);
  const mate = (present: boolean) => ({
    count: 1,
    nameData: present ? bytes(114, 49) : bytes(),
    nameOffsets: offsets(present ? 2 : 0),
    descriptionData: present ? bytes(100) : bytes(),
    descriptionOffsets: offsets(present ? 1 : 0),
    sequenceData: present ? bytes(65, 67) : bytes(),
    sequenceOffsets: offsets(present ? 2 : 0),
    qualityData: present ? bytes(33, 35) : bytes(),
    qualityOffsets: offsets(present ? 2 : 0),
  });
  return {
    pairIdData: bytes(112),
    pairIdOffsets: offsets(1),
    r1Present: bytes(1),
    r2Present: bytes(0),
    r1DescriptionPresent: bytes(1),
    r2DescriptionPresent: bytes(0),
    r1Encoding: bytes(0),
    r2Encoding: bytes(0),
    r1: mate(true),
    r2: mate(false),
  };
}

test.each([false, true])(
  "Promise backend snapshots subarray columns before returning (mutate=%s)",
  async (mutate) => {
    const sorter = await createPairedSequenceSorter({ mode: "memory" });
    const batch = orphanBatch();
    const expected = structuredClone(batch);
    try {
      const pushed = sorter.pushBatch(batch);
      if (mutate) {
        // Mutate before the first await: ownership transfers at the synchronous call boundary.
        for (const value of [
          ...Object.values(batch),
          ...Object.values(batch.r1),
          ...Object.values(batch.r2),
        ]) {
          if (value instanceof Uint8Array || value instanceof Uint32Array) value.fill(0);
        }
      }
      await pushed;
      await sorter.finishInput();
      expect(structuredClone(await sorter.readBatch(1))).toEqual(expected);
      expect(await sorter.readBatch(1)).toBeNull();
    } finally {
      await sorter.close();
    }
  }
);
