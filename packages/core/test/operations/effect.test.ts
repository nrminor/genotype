import { Effect, Schema, Stream } from "effect";
import { expect, test } from "vitest";
import { TransformOp } from "@genotype-ts/core/backend/kernel-types";
import * as Alignment from "@genotype-ts/core/alignment";
import type { Alignment as TypedAlignment } from "@genotype-ts/core/effect";
import {
  createAlignmentRecord,
  createFastaRecord,
  createFastqRecord,
} from "@genotype-ts/core/constructors";
import { Backend, Fastq, SeqOps as Operations } from "@genotype-ts/core/effect";
import { SeqOps, seqops } from "@genotype-ts/core/operations";

const read = createFastqRecord({
  id: "q",
  sequence: "AACG",
  quality: "!I#J",
  qualityEncoding: "phred33",
});

test("both APIs reverse the two columns together and discard stale measurements", async () => {
  const input = { ...read, checksum: "original", stats: { length: 4 } };
  const ordinary = await SeqOps.from([input]).transform({ reverseComplement: true }).collect();
  const typed = await Stream.make(input).pipe(
    Operations.transform({ reverseComplement: true }),
    Stream.runCollect,
    Effect.provide(Backend.layer),
    Effect.runPromise
  );
  for (const [changed] of [ordinary, typed]) {
    expect(changed?.sequence.toString()).toBe("CGTT");
    expect(changed?.quality.toString()).toBe("J#I!");
    expect(changed).not.toHaveProperty("checksum");
    expect(changed).not.toHaveProperty("stats");
  }
  expect(input.quality.toString()).toBe("!I#J");
});

test("a detached read keeps its history even when another field suggests FASTQ", async () => {
  const record = createAlignmentRecord({
    id: "q",
    format: "sam",
    flag: 0,
    referenceSequence: "ref",
    position: 4,
    mappingQuality: 20,
    cigar: "4M",
    sequence: "AACG",
    quality: "!I#J",
    qualityEncoding: "phred33",
  });
  const detached = Alignment.unmap(record);
  const input = { ...detached, format: "fastq" as const };
  const ordinary: TypedAlignment.UnmappedRead[] = await SeqOps.from([input])
    .transform({ reverse: true })
    .collect();
  const typed: TypedAlignment.UnmappedRead[] = await Stream.make(input).pipe(
    Operations.transform({ reverse: true }),
    Stream.runCollect,
    Effect.provide(Backend.layer),
    Effect.runPromise
  );
  for (const [changed] of [ordinary, typed]) {
    expect(changed?.sourceAlignment).toEqual(detached.sourceAlignment);
    expect(changed).not.toBe(input);
    expect(changed?.sequence.toString()).toBe("GCAA");
    expect(changed?.quality.toString()).toBe("J#I!");
    expect(changed).not.toHaveProperty("format");
  }
});

test("windows omit missing metadata but preserve zero and empty text", async () => {
  const absent = createFastaRecord({ id: "q", sequence: "AACG" });
  const present = createFastaRecord({ id: "r", sequence: "AACG", lineNumber: 0, description: "" });
  const [first, second] = await SeqOps.from([absent, present])
    .windows(4)
    .transform({ reverse: true })
    .collect();
  expect(first).not.toHaveProperty("description");
  expect(first).not.toHaveProperty("lineNumber");
  expect(second?.description).toBe("");
  expect(second?.lineNumber).toBe(0);
  expect(second?.sequence.toString()).toBe("GCAA");
});

test("a full batch of zero-width reads does not request the next chunk", async () => {
  const empty = createFastqRecord({
    id: "empty",
    sequence: "",
    quality: "",
    qualityEncoding: "phred33",
  });
  const full = Stream.fromArray(Array.from({ length: 4096 }, () => empty));
  const result = await full.pipe(
    Stream.concat(Stream.fail(new Error("unexpected pull"))),
    Operations.transform({ reverse: true }),
    Stream.take(1),
    Stream.runCollect,
    Effect.provide(Backend.layer),
    Effect.runPromise
  );
  expect(result).toHaveLength(1);
  expect(result[0]?.quality.toString()).toBe("");
});

test("a failed quality batch cannot expose the bases from that batch", async () => {
  const backend = await Effect.runPromise(
    Backend.BackendService.pipe(Effect.provide(Backend.layer))
  );
  const error = new Backend.BackendUnavailableError({ message: "quality failure" });
  const seen: number[] = [];
  let reversals = 0;
  const result = Stream.fromIterable(
    Array.from({ length: 4098 }, () => read),
    { chunkSize: 31 }
  ).pipe(
    Operations.transform({ reverseComplement: true }),
    Operations.enumerate,
    Stream.runForEachArray((records) =>
      Effect.sync(() => {
        seen.push(records.length);
      })
    ),
    Effect.provideService(Backend.BackendService, {
      ...backend,
      transformBatch: (bytes, offsets, operation) => {
        if (operation === TransformOp.Reverse && ++reversals === 2) return Effect.fail(error);
        return backend.transformBatch(bytes, offsets, operation);
      },
    }),
    Effect.runPromise
  );
  await expect(result).rejects.toBe(error);
  expect(seen).toEqual([4096]);
});

test("positions are local, but continued enumeration survives fresh records and replay", async () => {
  const pipeline = SeqOps.from([read, read, read])
    .enumerate()
    .filter((_, local) => local !== 1)
    .map((record, local) => ({ ...read, id: `${record.index}/${local}` }));
  const reentered = seqops(pipeline).map(() => read);
  for (const records of await Promise.all([pipeline.collect(), pipeline.collect()])) {
    expect(records.map(({ index, id }) => [index, id])).toEqual([
      [0, "0/0"],
      [2, "2/1"],
    ]);
  }
  expect((await reentered.collect())[0]).toBe(read);
  expect((await pipeline.enumerate().collect()).map((r) => r.index)).toEqual([0, 1]);
});

async function* failOnSecondPull(release: () => void) {
  try {
    yield read;
    throw new Error("extra pull");
  } finally {
    await Promise.resolve();
    release();
  }
}

test("a failed edit releases foreign input without requesting a second record", async () => {
  let released = false;
  const error = new Error("edit");
  const records = failOnSecondPull(() => {
    released = true;
  });
  const input = seqops(records).map(() => {
    throw error;
  });
  await expect(input.collect()).rejects.toBe(error);
  expect(released).toBe(true);
});

test("invalid writer options fail before requesting input, including for measured records", async () => {
  let pulled = false;
  const input = Stream.suspend(() => {
    pulled = true;
    return Stream.make(read);
  });
  await expect(
    input.pipe(
      Fastq.toBytes({ defaultQuality: " " }),
      Effect.provide(Backend.layer),
      Effect.runPromise
    )
  ).rejects.toSatisfy(Schema.isSchemaError);
  expect(pulled).toBe(false);
});

test("replayable pairing does not share a spent processor between traversals", async () => {
  const left = SeqOps.from([{ ...read, id: "q/1" }]);
  const right = SeqOps.from([{ ...read, id: "q/2" }]);
  const records = left.pairs(right).interleave();
  for (const result of await Promise.all([records.collect(), records.collect()])) {
    expect(result.map((r) => r.id)).toEqual(["q/1", "q/2"]);
  }
});
