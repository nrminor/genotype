import assert from "node:assert/strict";
import { fstatSync, readdirSync, statSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BackendService,
  backendRuntime,
  FastqParser,
  FastqWriter,
  seqops,
} from "@genotype-ts/core";
import { BackendIOError } from "@genotype-ts/core/backend/common";
import { createFastqRecord } from "@genotype-ts/core/constructors";
import { FastqSequenceSchema } from "@genotype-ts/core/types";
import { Effect, Predicate, Result, Schema, Stream } from "effect";

// A finalizer count cannot establish that the engine dropped its file.
function fileDescriptors(path: string) {
  const { dev, ino } = statSync(path, { bigint: true });
  return readdirSync("/dev/fd")
    .map(Number)
    .filter((fd) => {
      const status = Result.try(() => fstatSync(fd, { bigint: true }));
      if (Result.isSuccess(status)) return status.success.dev === dev && status.success.ino === ino;
      // The directory handle used by readdir has already closed.
      const error = status.failure;
      if (Predicate.hasProperty(error, "code") && error.code === "EBADF") return false;
      throw error;
    });
}

async function checkOwnership(path: string) {
  const backend = await backendRuntime.runPromise(BackendService);
  assert.equal(backend.kind, "node-native");
  const limits = { maxRecords: 1, targetBytes: 1024 };
  const source = backend.readFastqBatches(path, limits);
  const first = await Effect.runPromise(Stream.runCollect(Stream.take(source, 1)));
  assert.deepEqual(fileDescriptors(path), [], "early take");
  const exact = await Effect.runPromise(Stream.runCollect(Stream.take(source, 3)));
  assert.deepEqual(fileDescriptors(path), [], "exact take");
  assert.equal(exact.length, 3);
  assert.deepEqual(first[0], exact[0]);
  assert.notEqual(first[0]?.nameData, exact[0]?.nameData);
  assert.equal(new TextDecoder().decode(first[0]?.nameData), "b");

  const broken = `${path}.broken`;
  await writeFile(broken, "@truncated\nAC\n");
  const read = Stream.runDrain(backend.readFastqBatches(broken, limits));
  const failure = await Effect.runPromise(Effect.flip(read));
  assert(Schema.is(BackendIOError)(failure));
  assert.equal(failure.method, "readBatch");
  assert(Predicate.isError(failure.cause));
  assert(BackendIOError.fields.diagnostics.guards.Reported(failure.diagnostics));
  assert.equal(failure.diagnostics.kind, "UnexpectedEof");
  assert.equal(failure.diagnostics.rawOsCode, null);
  assert.deepEqual(fileDescriptors(broken), [], "failed read");

  const output = `${path}.out`;
  const producer = new Error("producer");
  async function* fail() {
    assert.equal(fileDescriptors(output).length, 1);
    throw producer;
  }
  await assert.rejects(new FastqWriter().writeFile(output, fail()), (error) => error === producer);
  assert.deepEqual(fileDescriptors(output), [], "failed input");
}

const dir = await mkdtemp(join(tmpdir(), "genotype-native-smoke-"));
try {
  const path = join(dir, "reads.fastq");
  await writeFile(
    path,
    "@b\nTTTTCCCC\n+\nIIIIIIII\n@a\nAACCGGTA\n+\nIIIIIIII\n@dup\nAACCGGTA\n+\nIIIIIIII\n"
  );
  await checkOwnership(path);
  const reads = new FastqParser().parseFile(path);
  for await (const record of reads) {
    assert.equal(record.id, "b");
    assert.equal(fileDescriptors(path).length, 1);
    break;
  }
  assert.deepEqual(fileDescriptors(path), [], "iterator return must release the reader");
  const rows = await seqops(new FastqParser().parseFile(path))
    .sort({ mode: "external", dedup: "sequence", tempDir: dir })
    .collect();
  assert.deepEqual(
    rows.map((row) => row.sequence.toString()),
    ["AACCGGTA", "TTTTCCCC"]
  );
  console.log("Installed native FASTQ read, sort, and dedup passed");
  assert.deepEqual(fileDescriptors(path), [], "EOF must release the reader");
  async function* namedReads() {
    yield createFastqRecord({
      id: "first",
      sequence: "A",
      quality: "I",
      qualityEncoding: "phred33",
    });
    yield createFastqRecord({
      id: "second",
      sequence: "C",
      quality: "I",
      qualityEncoding: "phred33",
    });
  }
  const omitted = await seqops(namedReads())
    .sort({ by: "sequence", memoryBudget: 1, codec: { name: "omitted" }, dedup: "id" })
    .collect();
  assert.deepEqual(
    omitted.map((row) => [row.id, row.sequence.toString()]),
    [["", "A"]]
  );
  assert.throws(() => Schema.decodeUnknownSync(FastqSequenceSchema)(omitted[0]));
  const parser = new FastqParser();
  const left = seqops(parser.parseString("@z\nT\n+\n!\n@p/1\nC\n+\n!\n"));
  const right = seqops(parser.parseString("@a\nA\n+\n!\n@p/2\nG\n+\n!\n"));
  const pairs = [];
  for await (const pair of left
    .pairs(right, { onUnpaired: "keep" })
    .sort({ mode: "external", memoryBudget: 1, tempDir: dir }))
    pairs.push([pair.id, pair.r1?.id, pair.r2?.id]);
  assert.deepEqual(pairs, [
    ["a", undefined, "a"],
    ["p", "p/1", "p/2"],
    ["z", "z", undefined],
  ]);
  console.log("Installed native paired sorter passed");

  const matches = await seqops(new FastqParser().parseFile(path))
    .grep({ pattern: "AACCGGTT", target: "sequence", allowMismatches: 1 })
    .collect();
  assert.deepEqual(
    matches.map((row) => row.id),
    ["a", "dup"]
  );
  console.log("Installed native approximate sequence matching passed");
} finally {
  await rm(dir, { recursive: true, force: true });
}
