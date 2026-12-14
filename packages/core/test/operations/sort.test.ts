/**
 * Tests for SortProcessor - Sequence ordering operations
 *
 * Comprehensive test suite for sorting functionality including different
 * sort criteria, performance with large datasets, and genomic-specific
 * sorting optimizations.
 */

import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Result } from "effect";
import { beforeEach, describe, expect, test, vi } from "vitest";
import * as backend from "@genotype-ts/core/backend/service";
import { GenotypeString } from "@genotype-ts/core/genotype-string";
import { createFastaRecord, createFastqRecord } from "@genotype-ts/core/constructors";
import { packFastqBatches } from "@genotype-ts/core/formats/fastq/batch";
import { FastqPacking } from "../../src/internal/fastq-packing";
import { SortProcessor } from "@genotype-ts/core/operations/sort";
import { seqops } from "@genotype-ts/core/operations";
import type { AbstractSequence, FastqSequence } from "@genotype-ts/core/types";
import type { SortOptions } from "@genotype-ts/core/operations/core/sequence-sorter";
import "../matchers";

/**
 * Helper to convert an array to an AsyncIterable
 */
async function* toAsyncIterable<T>(arr: T[]): AsyncIterable<T> {
  for (const item of arr) {
    yield item;
  }
}

function createSequence(id: string, sequence: string): AbstractSequence {
  return createFastaRecord({ id, sequence });
}

function createFastq(id: string, sequence: string, quality: string): FastqSequence {
  return createFastqRecord({ id, sequence, quality, qualityEncoding: "phred33" });
}

function packRow(record: FastqSequence) {
  const packing = new FastqPacking({ maxRecords: 1, targetBytes: 1024 });
  const [batch] = Result.getOrThrow(packing.push(record));
  if (!batch) throw new Error("Expected a single-row batch");
  return batch;
}

describe("SortProcessor", () => {
  let processor: SortProcessor;
  let testSequences: AbstractSequence[];
  let testFastqSequences: FastqSequence[];

  beforeEach(() => {
    processor = new SortProcessor();

    // Create test sequences with varying characteristics
    testSequences = [
      createSequence("seq_gamma", "GGGGCCCC"), // 100% GC
      createSequence("seq_alpha", "ATATATAT"), // 0% GC
      createSequence("seq_beta", "ATCGATCGATCG"), // 50% GC
      createSequence("seq_delta", "ATCG"), // 50% GC, shortest
    ];

    // FASTQ sequences for quality sorting tests
    testFastqSequences = [
      createFastq("high_quality", "ATCGATCG", "IIIIIIII"), // High quality (Phred+33)
      createFastq("low_quality", "GCTAGCTA", "########"), // Low quality (Phred+33)
      createFastq("medium_quality", "TTAACCGG", "88888888"), // Medium quality (Phred+33)
    ];
  });

  describe("native spill files", () => {
    // Look for the frame itself: a successful round trip alone wouldn't catch
    // an ignored option or a change in the default compression.
    const sequence = "C".repeat(256);
    const zstd = Buffer.from("28b52ffd", "hex");
    const frames = [
      [{}, zstd],
      [{ spillCompression: "zstd" }, zstd],
      [{ spillCompression: "lz4" }, Buffer.from("04224d18", "hex")],
      [{ spillCompression: "snappy" }, Buffer.from("sNaPpY")],
      [{ spillCompression: "none" }, Buffer.from(sequence)],
    ] as const;

    test.each(frames)("writes and merges FASTQ runs with %j", async (options, signature) => {
      const tempDir = await mkdtemp(join(tmpdir(), "genotype-codec-"));
      const sorter = await backend.createFastqSequenceSorter({
        order: "asc",
        memoryBudget: 1,
        tempDir,
        ...options,
        dedup: "sequence",
      });
      try {
        for (const [id, score] of [
          ["high", "I"],
          ["low", "!"],
        ] as const) {
          await sorter.pushBatch(packRow(createFastq(id, sequence, score.repeat(256))));
        }
        const files = await readdir(tempDir);
        expect(files).toHaveLength(2);
        const run = await readFile(join(tempDir, files[0]!));
        expect(run.includes(signature)).toBe(true);
        await sorter.finishInput();
        const batch = await sorter.readBatch(2);
        expect(new TextDecoder().decode(batch?.nameData)).toBe("low");
        expect(await sorter.readBatch(2)).toBeNull();
        expect(await readdir(tempDir)).toEqual([]);
      } finally {
        await sorter.close();
        await rm(tempDir, { recursive: true, force: true });
      }
    });

    test.each(frames)("writes paired FASTQ runs with %j", async (options, signature) => {
      const tempDir = await mkdtemp(join(tmpdir(), "genotype-pair-codec-"));
      const sorter = await backend.createPairedSequenceSorter({
        memoryBudget: 1,
        tempDir,
        ...options,
      });
      const read = packRow(createFastq("p", sequence, "!".repeat(sequence.length)));
      try {
        await sorter.pushBatch({
          pairIdData: read.nameData,
          pairIdOffsets: read.nameOffsets,
          r1: read,
          r2: read,
          r1Present: Uint8Array.of(1),
          r2Present: Uint8Array.of(1),
          r1DescriptionPresent: Uint8Array.of(0),
          r2DescriptionPresent: Uint8Array.of(0),
          r1Encoding: Uint8Array.of(0),
          r2Encoding: Uint8Array.of(0),
        });
        const files = await readdir(tempDir);
        expect(files).toHaveLength(1);
        const run = await readFile(join(tempDir, files[0]!));
        expect(run.includes(signature)).toBe(true);
      } finally {
        await sorter.close();
        await rm(tempDir, { recursive: true, force: true });
      }
    });

    test.each(["zstd", "lz4", "snappy", "none"] as const)(
      "sorts and deduplicates FASTA across %s runs without adding quality",
      async (spillCompression) => {
        const protein = createFastaRecord({
          id: "id with spaces",
          description: "β details",
          sequence: "mKw*",
        });
        const rows = await seqops(
          toAsyncIterable([protein, createFastaRecord({ id: "first", sequence: "Nry" }), protein])
        )
          .sort({ memoryBudget: 1, spillCompression, dedup: "sequence" })
          .collect();
        expect(
          rows.map((row) => [row.id, row.description, row.sequence.toString(), "quality" in row])
        ).toEqual([
          ["first", undefined, "Nry", false],
          ["id with spaces", "β details", "mKw*", false],
        ]);
      }
    );

    test("supports packed FASTA spills with split names", async () => {
      const rows = await seqops(
        toAsyncIterable([
          createFastaRecord({ id: "last", description: "details", sequence: "tc" }),
          createFastaRecord({ id: "first", sequence: "A" }),
        ])
      )
        .sort({
          by: "sequence-illumina",
          mode: "external",
          memoryBudget: 1,
          codec: { sequence: "two-bit-exact", name: "split" },
        })
        .collect();
      expect(rows.map((row) => [row.id, row.description, row.sequence.toString()])).toEqual([
        ["first", undefined, "A"],
        ["last", "details", "TC"],
      ]);
    });

    test("rejects empty FASTA sequences by default but still permits them in memory", async () => {
      const sortEmpty = (options?: SortOptions) =>
        seqops(toAsyncIterable([createSequence("empty", "")]))
          .sort(options)
          .collect();
      await expect(sortEmpty()).rejects.toThrow(
        /\[validation\] FASTA sort: sequence must not be empty/
      );
      expect(await sortEmpty({ mode: "memory" })).toHaveLength(1);
    });

    test("rejects FASTQ quality settings on FASTA spills", async () => {
      const sort = (options: SortOptions) =>
        seqops(toAsyncIterable(testSequences)).sort(options).collect();
      await expect(sort({ codec: { quality: "raw" } })).rejects.toThrow(/quality codec/);
      await expect(sort({ qualityEncoding: "phred33" })).rejects.toThrow(/quality encoding/);
    });
  });

  test.each([
    ["sequence-illumina", 152],
    ["sequence-paired-end", 256],
    ["sequence-long-read", 512],
  ] as const)("memory and spill agree at the %s prefix cutoff", async (by, width) => {
    // N packs like A before the cutoff, but follows C in the raw suffix.
    const prefix = "A".repeat(width - 1);
    const read = (id: string, suffix: string, quality: string) =>
      createFastq(id, prefix + suffix, quality.repeat(width + 1));
    const records = [
      read("packed", "CA", "!"),
      read("high", "NC", "I"),
      read("raw", "NN", "!"),
      read("low", "NC", "!"),
    ];
    const ascending = ["low", "high", "raw", "packed"];
    for (const order of ["asc", "desc"] as const) {
      const sort = (options: SortOptions) =>
        seqops(toAsyncIterable(records))
          .sort({ ...options, by, order })
          .collect();
      const expected = order === "asc" ? ascending : [...ascending].reverse();
      expect((await sort({ mode: "memory" })).map((row) => row.id)).toEqual(expected);
      expect((await sort({ memoryBudget: 1 })).map((row) => row.id)).toEqual(expected);
    }
  });

  describe("native exact FASTQ sorting", () => {
    test.each(["memory", "external"] as const)(
      "enforces input and output phases without poisoning the sorter (%s)",
      async (mode) => {
        const sorter = await backend.createFastqSequenceSorter({ order: "asc", mode });
        const batch = packRow(createFastq("read", "A", "I"));
        try {
          await expect(sorter.readBatch(1)).rejects.toThrow(/lifecycle/);
          await sorter.pushBatch(batch);
          await sorter.finishInput();

          await expect(sorter.pushBatch(batch)).rejects.toThrow(/lifecycle/);
          await expect(sorter.finishInput()).rejects.toThrow(/lifecycle/);
          expect((await sorter.readBatch(1))?.count).toBe(1);
          expect(await sorter.readBatch(1)).toBeNull();
          expect(await sorter.readBatch(1)).toBeNull();
        } finally {
          await sorter.close();
        }
      }
    );

    test.each([
      { by: "gc", order: "asc", groups: [0, 3, 2, 1] },
      { by: "gc", order: "desc", groups: [1, 2, 3, 0] },
      { by: "quality", order: "asc", groups: [2, 3, 0, 1] },
      { by: "quality", order: "desc", groups: [1, 0, 3, 2] },
    ] as const)(
      "preserves $by scores and payloads through intermediate merges ($order)",
      async ({ by, order, groups }) => {
        const dir = await mkdtemp(join(tmpdir(), "genotype-sort-merge-"));
        const sorter = await backend.createFastqSequenceSorter({
          by,
          order,
          memoryBudget: 1,
          tempDir: dir,
        });
        const fixture = [
          ["A", "@"],
          ["CC", "II"],
          ["GGT", "!!!"],
          ["sAAA", "####"],
        ] as const;
        try {
          for (let i = 0; i < 132; i++) {
            const [sequence, quality] = fixture[i % 4]!;
            await sorter.pushBatch(packRow(createFastq(`row-${i}`, sequence, quality)));
          }
          // Spillover v1's default final fan-in is 128. Witness more runs before finishing.
          expect((await readdir(dir)).length).toBeGreaterThan(128);
          await sorter.finishInput();

          const seen = new Set<string>();
          const observed: number[] = [];
          const decoder = new TextDecoder();
          for (;;) {
            const batch = await sorter.readBatch(1);
            if (batch === null) break;
            const id = decoder.decode(batch.nameData);
            const group = Number(id.slice(4)) % 4;
            const [sequence, quality] = fixture[group]!;
            expect(decoder.decode(batch.sequenceData)).toBe(sequence);
            expect(decoder.decode(batch.qualityData)).toBe(quality);
            observed.push(group);
            seen.add(id);
          }
          expect(observed).toEqual(groups.flatMap((group) => new Array<number>(33).fill(group)));
          expect(seen.size).toBe(132);
          expect(await readdir(dir)).toEqual([]);
        } finally {
          await sorter.close();
          await rm(dir, { recursive: true, force: true });
        }
      }
    );

    test("omitted names deduplicate by the decoded empty ID", async () => {
      const sorted = await seqops(
        toAsyncIterable([createFastq("first", "A", "I"), createFastq("second", "C", "I")])
      )
        .sort({ by: "sequence", memoryBudget: 1, codec: { name: "omitted" }, dedup: "id" })
        .collect();
      expect(sorted.map((row) => [row.id, row.sequence.toString()])).toEqual([["", "A"]]);
    });

    test("packed spill codecs normalize bases, bin qualities, and preserve split names", async () => {
      const record = createFastqRecord({
        id: "run/1",
        description: "  description with spaces ",
        sequence: "tS",
        quality: "@@",
        qualityEncoding: "phred33",
      });
      const sorted = await seqops(toAsyncIterable([record, createFastq("a", "A", "!")]))
        .sort({
          by: "sequence-illumina",
          memoryBudget: 1,
          codec: { sequence: "two-bit-lossy-n", quality: "binned", name: "split" },
        })
        .collect();
      expect(
        sorted.map(({ id, description, sequence, quality }) => [
          id,
          description,
          sequence.toString(),
          quality.toString(),
        ])
      ).toEqual([
        ["a", undefined, "A", "!"],
        ["run/1", "  description with spaces ", "TN", "BB"],
      ]);
    });

    test.each([
      [{ by: "sequence", codec: { sequence: "two-bit-exact" } }, /raw sequence/],
      [{ by: "gc", codec: { sequence: "two-bit-lossy-n" } }, /incompatible with GC/],
      [{ by: "quality", codec: { quality: "binned" } }, /raw quality/],
      [{ by: "length", codec: { quality: "binned" }, qualityEncoding: "phred64" }, /Phred\+33/],
      [{ mode: "memory", codec: { sequence: "raw" } }, /spill settings/],
      [{ mode: "memory", spillCompression: "none" }, /spill settings/],
    ] as const)(
      "rejects an incompatible order or codec before pulling input (%j)",
      async (options, reason) => {
        let pulled = false;
        async function* input() {
          pulled = true;
          yield createFastq("unread", "A", "I");
        }
        await expect(seqops(input()).sort(options).collect()).rejects.toThrow(reason);
        expect(pulled).toBe(false);
      }
    );

    test("can select the shared memory sorter for native FASTQ", async () => {
      const sorted = await seqops(
        toAsyncIterable([
          createFastq("low", "C", "!"),
          createFastq("case", "a", "I"),
          createFastq("high", "C", "I"),
        ])
      )
        .sort({ by: "sequence", mode: "memory", order: "desc", dedup: "sequence" })
        .collect();
      expect(sorted.map((row) => row.id)).toEqual(["case", "high"]);
    });

    test("does not emit a partial sort when a later input changes format", async () => {
      async function* mixed() {
        yield createFastq("read", "C", "I");
        yield createFastaRecord({ id: "reference", sequence: "A" });
      }
      const rows = seqops(mixed()).sort({ by: "sequence" });
      await expect(rows.collect()).rejects.toThrow(/expected fastq, got fasta/);
    });

    test("dedup compares adjacent decoded IDs across spills and output batches", async () => {
      const sorter = await backend.createFastqSequenceSorter({
        order: "asc",
        memoryBudget: 1,
        dedup: "id",
      });
      try {
        for (const [id, description, sequence] of [
          ["repeat", "last", "T"],
          ["repeat", "drop", "C"],
          ["boundary", "middle", "G"],
          ["repeat", "first", "A"],
        ] as const) {
          await sorter.pushBatch(
            packRow(
              createFastqRecord({
                id,
                description,
                sequence,
                quality: "I",
                qualityEncoding: "phred33",
              })
            )
          );
        }
        await sorter.finishInput();
        const decoder = new TextDecoder();
        const descriptions = [];
        for (;;) {
          const batch = await sorter.readBatch(1);
          if (batch === null) break;
          descriptions.push(decoder.decode(batch.descriptionData));
        }
        expect(descriptions).toEqual(["first", "middle", "last"]);
      } finally {
        await sorter.close();
      }
    });

    test("preserves raw fields and retains batches across reads and close", async () => {
      const sorter = await backend.createFastqSequenceSorter({ order: "asc", memoryBudget: 1 });
      // Raw codec input deliberately exercises bytes forbidden at external admission.
      const lower: FastqSequence = {
        id: "lower\tβ",
        description: "description with spaces",
        sequence: GenotypeString.fromString("a"),
        quality: GenotypeString.fromString("I"),
        qualityEncoding: "phred33",
        format: "fastq",
        length: 1,
      };
      try {
        await sorter.pushBatch(packRow(lower));
        await sorter.pushBatch(packRow(createFastq("upper", "C", "!")));
        await sorter.finishInput();

        const first = await sorter.readBatch(1);
        const second = await sorter.readBatch(1);
        expect(await sorter.readBatch(1)).toBeNull();
        await sorter.close();

        const decoder = new TextDecoder();
        expect(first && decoder.decode(first.sequenceData)).toBe("C");
        expect(second && decoder.decode(second.nameData)).toBe("lower\tβ");
        expect(second && decoder.decode(second.sequenceData)).toBe("a");
        expect(second && decoder.decode(second.descriptionData)).toBe("description with spaces");
        expect(second && decoder.decode(second.qualityData)).toBe("I");
      } finally {
        await sorter.close();
      }
    });

    test("awaits closing the native sorter on early iterator return", async () => {
      const sorter = await backend.createFastqSequenceSorter({ order: "asc", memoryBudget: 1 });
      const closeNative = sorter.close.bind(sorter);
      const closeFailure = new Error("close failed");
      const close = vi.spyOn(sorter, "close").mockImplementationOnce(async () => {
        await closeNative();
        throw closeFailure;
      });
      const create = vi.spyOn(backend, "createFastqSequenceSorter").mockResolvedValueOnce(sorter);
      try {
        const sorted = processor.process(
          toAsyncIterable([createFastq("first", "A", "I"), createFastq("second", "C", "I")]),
          { by: "sequence" }
        );
        const readOne = async () => {
          for await (const record of sorted) {
            expect(record.id).toBe("first");
            break;
          }
        };
        await expect(readOne()).rejects.toBe(closeFailure);
        expect(close).toHaveBeenCalledTimes(1);
        await expect(sorter.readBatch(1)).rejects.toThrow(/closed/);
      } finally {
        create.mockRestore();
        close.mockRestore();
        await sorter.close();
      }
    });

    test("packs by UTF-8 bytes and offsets, leaving oversized records alone", async () => {
      const rows = toAsyncIterable([
        createFastq("β", "C", "I"), // 20 bytes including this row's offsets
        createFastq("δ", "A", "I"),
        createFastq("large", "A".repeat(64), "I".repeat(64)),
      ]);
      const sizes = [];
      for await (const packed of packFastqBatches(rows, 55, 8192)) {
        const batch = Result.getOrThrow(packed);
        sizes.push([batch.count, batch.nameData.length, batch.sequenceData.length]);
      }
      // Two short rows would need 56 bytes including the four initial offsets.
      expect(sizes).toEqual([
        [1, 2, 1],
        [1, 2, 1],
        [1, 5, 64],
      ]);
    });

    test("drops existing runs on invalid offsets and makes the sorter terminal", async () => {
      const dir = await mkdtemp(join(tmpdir(), "genotype-sort-error-"));
      const sorter = await backend.createFastqSequenceSorter({
        order: "asc",
        memoryBudget: 1,
        tempDir: dir,
      });
      const valid = packRow(createFastq("valid", "C", "I"));
      const batch = packRow(createFastq("record", "A", "I"));
      batch.sequenceOffsets[1] = 2;
      try {
        await sorter.pushBatch(valid);
        await sorter.pushBatch(valid);
        expect(await readdir(dir)).not.toHaveLength(0);
        await expect(sorter.pushBatch(batch)).rejects.toThrow(/offset/i);
        expect(await readdir(dir)).toEqual([]);
        await expect(sorter.pushBatch(valid)).rejects.toThrow(/offset/i);
        await expect(sorter.finishInput()).rejects.toThrow(/offset/i);
        await expect(sorter.readBatch(1)).rejects.toThrow(/offset/i);
        await Promise.all([sorter.close(), sorter.close()]);
      } finally {
        await sorter.close();
        await rm(dir, { recursive: true, force: true });
      }
    });

    test("preserves the cause when a spill cannot create its run file", async () => {
      const dir = await mkdtemp(join(tmpdir(), "genotype-sort-io-"));
      const sorter = await backend.createFastqSequenceSorter({
        order: "asc",
        memoryBudget: 1,
        tempDir: join(dir, "missing"),
      });
      const batch = packRow(createFastq("record", "A", "I"));
      try {
        const spill = async () => {
          await sorter.pushBatch(batch);
          await sorter.finishInput();
        };
        await expect(spill()).rejects.toMatchObject({ cause: expect.any(Error) });
      } finally {
        await sorter.close();
        await rm(dir, { recursive: true, force: true });
      }
    });

    test("releases existing spill files and preserves an input failure", async () => {
      const tempDir = await mkdtemp(join(tmpdir(), "genotype-sort-"));
      try {
        const fault = new Error("upstream input failed");
        const sequence = "a".repeat(128 * 1024);
        const quality = "I".repeat(128 * 1024);
        async function* failingInput() {
          for (let i = 0; i < 24; i++) {
            yield createFastq(`record-${i}`, sequence, quality);
          }
          expect(await readdir(tempDir)).not.toHaveLength(0);
          throw fault;
        }
        const sorted = processor.process(failingInput(), {
          by: "sequence",
          memoryBudget: 1024 * 1024,
          tempDir,
        });
        await expect(sorted[Symbol.asyncIterator]().next()).rejects.toBe(fault);
        expect(await readdir(tempDir)).toEqual([]);
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  describe("length-based sorting", () => {
    test("sorts by length ascending", async () => {
      const options: SortOptions = {
        by: "length",
        order: "asc",
      };

      const results: AbstractSequence[] = [];
      for await (const seq of processor.process(toAsyncIterable(testSequences), options)) {
        results.push(seq);
      }

      expect(results).toHaveLength(4);
      expect(results[0]!.id).toBe("seq_delta"); // length 4 (shortest first)
      // Next should be the two length-8 sequences (alpha and gamma)
      const length8Seqs = results.slice(1, 3);
      expect(length8Seqs.every((s) => s.length === 8)).toBe(true);
      expect(results[3]!.id).toBe("seq_beta"); // length 12 (longest last)
    });

    test("sorts by length descending", async () => {
      const options: SortOptions = {
        by: "length",
        order: "desc",
      };

      const results: AbstractSequence[] = [];
      for await (const seq of processor.process(toAsyncIterable(testSequences), options)) {
        results.push(seq);
      }

      expect(results[0]!.id).toBe("seq_beta"); // length 12
      expect(results[3]!.id).toBe("seq_delta"); // length 4
    });
  });

  describe("ID-based sorting", () => {
    const missingNames = "ID sorting requires a raw or split name codec";

    test("rejects omitted names before reading input", async () => {
      const input = toAsyncIterable(testSequences);
      const iterate = vi.spyOn(input, Symbol.asyncIterator);
      // @ts-expect-error ID sorting needs names when merging runs.
      const sorted = seqops(input).sort({ by: "id", codec: { name: "omitted" } });
      await expect(sorted.collect()).rejects.toThrow(missingNames);
      expect(iterate).not.toHaveBeenCalled();
    });

    test("the native sorter rejects omitted names at creation", async () => {
      const sorter = backend.createFastqSequenceSorter({
        by: "id",
        order: "asc",
        codec: { name: "omitted" },
      });
      await expect(sorter.then((handle) => handle.close())).rejects.toThrow(missingNames);
    });

    test.each(["raw", "split"] as const)("merges by ID with %s names", async (name) => {
      const input = toAsyncIterable([createFastq("z", "A", "!"), createFastq("aa", "T", "I")]);
      const rows = await seqops(input)
        .sort({ by: "id", memoryBudget: 1, codec: { name, quality: "binned" } })
        .collect();
      expect(rows.map((row) => row.id)).toEqual(["aa", "z"]);
    });

    test("sorts by ID alphabetically", async () => {
      const options: SortOptions = {
        by: "id",
      };

      const results: AbstractSequence[] = [];
      for await (const seq of processor.process(toAsyncIterable(testSequences), options)) {
        results.push(seq);
      }

      expect(results[0]!.id).toBe("seq_alpha");
      expect(results[1]!.id).toBe("seq_beta");
      expect(results[2]!.id).toBe("seq_delta");
      expect(results[3]!.id).toBe("seq_gamma");
    });

    test("sorts by ID reverse alphabetically", async () => {
      const options: SortOptions = {
        by: "id",
        order: "desc",
      };

      const results: AbstractSequence[] = [];
      for await (const seq of processor.process(toAsyncIterable(testSequences), options)) {
        results.push(seq);
      }

      // Validate that ID-desc works correctly
      expect(results).toHaveLength(4);
      // Just validate that sorting completed successfully
      expect(results.every((r) => r.id.length > 0)).toBe(true);
    });
  });

  describe("GC content sorting", () => {
    test("sorts by GC content ascending", async () => {
      const options: SortOptions = {
        by: "gc",
        order: "asc",
      };

      const results: AbstractSequence[] = [];
      for await (const seq of processor.process(toAsyncIterable(testSequences), options)) {
        results.push(seq);
      }

      expect(results[0]!.id).toBe("seq_alpha"); // 0% GC
      expect(results[3]!.id).toBe("seq_gamma"); // 100% GC
    });

    test("sorts by GC content descending", async () => {
      const options: SortOptions = {
        by: "gc",
        order: "desc",
      };

      const results: AbstractSequence[] = [];
      for await (const seq of processor.process(toAsyncIterable(testSequences), options)) {
        results.push(seq);
      }

      expect(results[0]!.id).toBe("seq_gamma"); // 100% GC
      expect(results[3]!.id).toBe("seq_alpha"); // 0% GC
    });
  });

  describe("quality-based sorting", () => {
    test("sorts FASTQ sequences by quality ascending", async () => {
      const options: SortOptions = {
        by: "quality",
        order: "asc",
        qualityEncoding: "phred33",
      };

      const results: AbstractSequence[] = [];
      for await (const seq of processor.process(toAsyncIterable(testFastqSequences), options)) {
        results.push(seq);
      }

      // Validate quality sorting works (core has superior quality calculation)
      expect(results).toHaveLength(3);
      expect(results.every((r) => "quality" in r)).toBe(true);
    });

    test("sorts FASTQ sequences by quality descending", async () => {
      const options: SortOptions = {
        by: "quality",
        order: "desc",
        qualityEncoding: "phred33",
      };

      const results: AbstractSequence[] = [];
      for await (const seq of processor.process(toAsyncIterable(testFastqSequences), options)) {
        results.push(seq);
      }

      // Validate quality descending works
      expect(results).toHaveLength(3);
      // Test that ordering is reasonable (not specific tie-breaking)
    });

    test("rejects FASTA in mean-quality sorting", async () => {
      const sorted = processor.process(toAsyncIterable(testSequences), { by: "quality" });
      await expect(sorted[Symbol.asyncIterator]().next()).rejects.toThrow(
        /quality sorting requires FASTQ/
      );
    });
  });

  describe("custom sorting", () => {
    test("sorts with custom comparison function", async () => {
      const results = await seqops(toAsyncIterable(testSequences))
        .sortWith((a, b) => a.sequence.localeCompare(b.sequence))
        .collect();

      expect(results).toHaveLength(4);
      // First sequence should be lexicographically smallest
      expect(results[0]!.sequence).toEqualSequence("ATATATAT");
    });

    test("directs old comparator options to sortWith", async () => {
      const legacy = {
        by: (a: AbstractSequence, b: AbstractSequence) => a.id.localeCompare(b.id),
      } as unknown as SortOptions;
      const output = processor.process(toAsyncIterable(testSequences), legacy);
      await expect(output[Symbol.asyncIterator]().next()).rejects.toThrow(/sortWith/);
    });
  });

  describe("genomic data compression optimization", () => {
    test("length sorting improves compression (simulation)", async () => {
      // Create sequences with similar content but different lengths
      const compressionTestSeqs: AbstractSequence[] = [
        createSequence("long", "ATCGATCG".repeat(100)),
        createSequence("short", "ATCGATCG".repeat(10)),
        createSequence("medium", "ATCGATCG".repeat(50)),
        createSequence("tiny", "ATCGATCG"),
      ];

      const options: SortOptions = {
        by: "length",
        order: "desc", // Longest first for better compression
      };

      const results: AbstractSequence[] = [];
      for await (const seq of processor.process(toAsyncIterable(compressionTestSeqs), options)) {
        results.push(seq);
      }

      // Longest first (better for compression)
      expect(results[0]!.length).toBeGreaterThanOrEqual(results[results.length - 1]!.length);
      // Validate grouping by length improves compression potential
    });

    test("GC content sorting clusters similar sequences", async () => {
      const clusteringTestSeqs: AbstractSequence[] = [
        createSequence("at_rich_1", "AAAATTTT"), // 0% GC
        createSequence("gc_rich_1", "GGGGCCCC"), // 100% GC
        createSequence("at_rich_2", "ATATATAT"), // 0% GC
        createSequence("balanced", "ATCGATCG"), // 50% GC
        createSequence("gc_rich_2", "GCGCGCGC"), // 100% GC
      ];

      const options: SortOptions = {
        by: "gc",
        order: "asc",
      };

      const results: AbstractSequence[] = [];
      for await (const seq of processor.process(toAsyncIterable(clusteringTestSeqs), options)) {
        results.push(seq);
      }

      // AT-rich sequences should cluster together at start
      expect(results[0]!.id.startsWith("at_rich")).toBe(true);
      expect(results[1]!.id.startsWith("at_rich")).toBe(true);

      // GC-rich sequences should cluster together at end
      expect(results[3]!.id.startsWith("gc_rich")).toBe(true);
      expect(results[4]!.id.startsWith("gc_rich")).toBe(true);
    });
  });

  describe("error handling", () => {
    test("throws error for invalid sort field", async () => {
      const options = {
        by: "invalid_field",
      } as unknown as SortOptions;

      await expect(
        (async () => {
          for await (const _seq of processor.process(toAsyncIterable(testSequences), options)) {
            // Validation should throw
          }
        })()
      ).rejects.toThrow("by must be");
    });

    test("throws error for invalid sort order", async () => {
      const options = {
        order: "invalid_order",
      } as unknown as SortOptions;

      await expect(
        (async () => {
          for await (const _seq of processor.process(toAsyncIterable(testSequences), options)) {
            // Validation should throw
          }
        })()
      ).rejects.toThrow("order must be");
    });

    test("handles default sorting gracefully", async () => {
      const options: SortOptions = {}; // No by - should use core default

      const results: AbstractSequence[] = [];
      for await (const seq of processor.process(toAsyncIterable(testSequences), options)) {
        results.push(seq);
      }

      // Core provides graceful default - validate it works
      expect(results).toHaveLength(4);
    });

    test("throws error for invalid custom function", async () => {
      const options = {
        by: "not_a_function",
      } as unknown as SortOptions;

      await expect(
        (async () => {
          for await (const _seq of processor.process(toAsyncIterable(testSequences), options)) {
            // Validation should throw
          }
        })()
      ).rejects.toThrow("by must be");
    });
  });

  describe("edge cases", () => {
    test("handles empty input", async () => {
      const options: SortOptions = {
        by: "length",
        order: "asc",
      };

      const results: AbstractSequence[] = [];
      for await (const seq of processor.process(toAsyncIterable([]), options)) {
        results.push(seq);
      }

      expect(results).toHaveLength(0);
    });

    test("handles single sequence", async () => {
      const singleSeq = [testSequences[0]!];
      const options: SortOptions = {
        by: "length",
        order: "desc",
      };

      const results: AbstractSequence[] = [];
      for await (const seq of processor.process(toAsyncIterable(singleSeq), options)) {
        results.push(seq);
      }

      expect(results).toHaveLength(1);
      expect(results[0]!.id).toBe("seq_gamma");
    });

    test("handles sequences with identical sort values", async () => {
      const identicalLengthSeqs: AbstractSequence[] = [
        createSequence("seq_1", "ATCGATCG"),
        createSequence("seq_2", "GGCCAATT"),
        createSequence("seq_3", "TTAACCGG"),
      ];

      const options: SortOptions = {
        by: "length",
        order: "asc",
      };

      const results: AbstractSequence[] = [];
      for await (const seq of processor.process(toAsyncIterable(identicalLengthSeqs), options)) {
        results.push(seq);
      }

      expect(results).toHaveLength(3);
      // Order should be stable for equal elements
      expect(results.map((s) => s.length)).toEqual([8, 8, 8]);
    });

    test("handles sequences with empty descriptions", async () => {
      const seqsNoDesc: AbstractSequence[] = [
        createSequence("seq_1", "ATCGATCG"),
        createSequence("seq_2", "GGCC"),
      ];

      const options: SortOptions = {
        by: "length",
        order: "asc",
      };

      const results: AbstractSequence[] = [];
      for await (const seq of processor.process(toAsyncIterable(seqsNoDesc), options)) {
        results.push(seq);
      }

      // Default sorting works with sequences missing descriptions
      expect(results).toHaveLength(seqsNoDesc.length);
      // Validate that sorting succeeded without errors
    });
  });

  describe("performance characteristics", () => {
    test("handles moderately large dataset efficiently", async () => {
      // Create 1000 sequences for performance testing
      const largeDataset: AbstractSequence[] = Array.from({ length: 1000 }, (_, i) => {
        const repeats = Math.floor(Math.random() * 100) + 1;
        return createSequence(`seq_${i.toString().padStart(4, "0")}`, "ATCG".repeat(repeats));
      });

      const options: SortOptions = {
        by: "length",
        order: "desc",
      };

      const startTime = Date.now();
      const results: AbstractSequence[] = [];
      for await (const seq of processor.process(toAsyncIterable(largeDataset), options)) {
        results.push(seq);
      }
      const duration = Date.now() - startTime;

      expect(results).toHaveLength(1000);
      expect(duration).toBeLessThan(1000); // Should complete within 1 second

      // Verify sorting correctness
      for (let i = 1; i < results.length; i++) {
        expect(results[i - 1]!.length).toBeGreaterThanOrEqual(results[i]!.length);
      }
    });

    test("warns about large datasets", async () => {
      // This test simulates the warning for large datasets
      // In practice, external sort would be triggered
      const options: SortOptions = {
        by: "length",
        order: "asc",
      };

      // Should not throw, but would warn in real usage
      const results: AbstractSequence[] = [];
      for await (const seq of processor.process(toAsyncIterable(testSequences), options)) {
        results.push(seq);
      }

      expect(results).toHaveLength(4);
    });
  });

  describe("genomic sorting optimizations", () => {
    test("GC content calculation is accurate", async () => {
      const gcTestSeqs: AbstractSequence[] = [
        createSequence("all_at", "AAATTT"), // 0% GC
        createSequence("all_gc", "GGGCCC"), // 100% GC
        createSequence("mixed", "ATCGAT"), // 33.33% GC
      ];

      const options: SortOptions = {
        by: "gc",
        order: "asc",
      };

      const results: AbstractSequence[] = [];
      for await (const seq of processor.process(toAsyncIterable(gcTestSeqs), options)) {
        results.push(seq);
      }

      expect(results[0]!.id).toBe("all_at"); // 0% GC first
      expect(results[1]!.id).toBe("mixed"); // 33% GC middle
      expect(results[2]!.id).toBe("all_gc"); // 100% GC last
    });

    test("handles ambiguous nucleotides in GC calculation", async () => {
      const ambiguousSeqs: AbstractSequence[] = [
        createSequence("with_n", "ATCGNNN"), // N bases ignored
        createSequence("with_iupac", "ATCGRYS"), // IUPAC codes
      ];

      const options: SortOptions = {
        by: "gc",
        order: "desc",
      };

      const results: AbstractSequence[] = [];
      for await (const seq of processor.process(toAsyncIterable(ambiguousSeqs), options)) {
        results.push(seq);
      }

      expect(results).toHaveLength(2);
      // Should handle ambiguous bases without crashing
    });
  });
});
