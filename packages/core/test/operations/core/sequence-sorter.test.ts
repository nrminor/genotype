/**
 * Integration tests for SequenceSorter
 *
 * Tests sorting strategies, memory efficiency, and deduplication
 */

import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import {
  getTopSequences,
  SequenceSorter,
  sortSequences,
} from "@genotype-ts/core/operations/core/sequence-sorter";
import { createFastaRecord, createFastqRecord } from "@genotype-ts/core/constructors";
import type { AbstractSequence, FastqSequence } from "@genotype-ts/core/types";
import "../../matchers";

/** Helper to create test sequences with required length field */
function seq(id: string, sequence: string, description?: string): AbstractSequence {
  return createFastaRecord({ id, sequence, ...(description !== undefined && { description }) });
}

/** Helper to create FASTQ test sequences */
function fastq(
  id: string,
  sequence: string,
  quality: string,
  qualityEncoding: "phred33" | "phred64" | "solexa" = "phred33"
): FastqSequence {
  return createFastqRecord({ id, sequence, quality, qualityEncoding });
}

describe("SequenceSorter", () => {
  // Test data
  const sequences: AbstractSequence[] = [
    seq("seq1", "ATCGATCG", "Short sequence"),
    seq("seq2", "GCGCGCGCGCGCGCGC", "High GC"),
    seq("seq3", "AAAA", "Very short"),
    seq("seq4", "TTTTTTTTTTTT", "Low GC"),
    seq("seq5", "ATCGATCG", "Duplicate of seq1"),
  ];

  const fastqSequences: FastqSequence[] = [
    fastq("read1", "ATCGATCG", "IIIIIIII"),
    fastq("read2", "GCGCGCGC", "########"),
    fastq("read3", "AAAAAAAA", "AAAAAAAA"),
  ];

  async function* createAsyncSequences(): AsyncGenerator<AbstractSequence> {
    for (const s of sequences) {
      yield s;
    }
  }

  async function* createAsyncFastq(): AsyncGenerator<FastqSequence> {
    for (const s of fastqSequences) {
      yield s;
    }
  }

  describe("Basic Sorting", () => {
    test("sorts by length descending", async () => {
      const sorter = new SequenceSorter({ by: "length", order: "desc" });
      const sorted: AbstractSequence[] = [];

      for await (const record of sorter.sort(createAsyncSequences())) {
        sorted.push(record);
      }

      expect(sorted[0]!.id).toBe("seq2"); // Longest
      expect(sorted[sorted.length - 1]!.id).toBe("seq3"); // Shortest

      // Verify descending order
      for (let i = 1; i < sorted.length; i++) {
        expect(sorted[i - 1]!.sequence.length).toBeGreaterThanOrEqual(sorted[i]!.sequence.length);
      }
    });

    test("sorts by length ascending", async () => {
      const sorter = new SequenceSorter({ by: "length", order: "asc" });
      const sorted: AbstractSequence[] = [];

      for await (const record of sorter.sort(createAsyncSequences())) {
        sorted.push(record);
      }

      expect(sorted[0]!.id).toBe("seq3"); // Shortest
      expect(sorted[sorted.length - 1]!.id).toBe("seq2"); // Longest
    });

    test("sorts by GC content", async () => {
      const sorter = new SequenceSorter({ by: "gc", order: "desc" });
      const sorted: AbstractSequence[] = [];

      for await (const record of sorter.sort(createAsyncSequences())) {
        sorted.push(record);
      }

      expect(sorted[0]!.id).toBe("seq2"); // 100% GC
      expect(sorted[sorted.length - 1]!.id).toBe("seq4"); // 0% GC
    });

    test("sorts by ID alphabetically", async () => {
      const sorter = new SequenceSorter({ by: "id" });
      const sorted: AbstractSequence[] = [];

      for await (const record of sorter.sort(createAsyncSequences())) {
        sorted.push(record);
      }

      expect(sorted.map((s) => s.id)).toEqual(["seq1", "seq2", "seq3", "seq4", "seq5"]);
    });

    test("sorts by ID reverse alphabetically", async () => {
      const sorter = new SequenceSorter({ by: "id", order: "desc" });
      const sorted: AbstractSequence[] = [];

      for await (const record of sorter.sort(createAsyncSequences())) {
        sorted.push(record);
      }

      expect(sorted.map((s) => s.id)).toEqual(["seq5", "seq4", "seq3", "seq2", "seq1"]);
    });
  });

  describe("FASTQ Quality Sorting", () => {
    test("sorts by average quality score", async () => {
      const sorter = new SequenceSorter({
        by: "quality",
        order: "desc",
        qualityEncoding: "phred33",
      });

      const sorted: FastqSequence[] = [];
      for await (const record of sorter.sort(createAsyncFastq())) {
        sorted.push(record as FastqSequence);
      }

      // 'I' (ASCII 73) > 'A' (ASCII 65) > '#' (ASCII 35)
      expect(sorted[0]!.id).toBe("read1"); // Highest quality
      expect(sorted[sorted.length - 1]!.id).toBe("read2"); // Lowest quality
    });

    test("rejects mixed formats in mean-quality sorting", async () => {
      async function* mixedSequences(): AsyncGenerator<AbstractSequence> {
        yield fastqSequences[0]!;
        yield sequences[0]!;
      }
      const sorter = new SequenceSorter({ by: "quality", order: "desc" });
      await expect(sorter.sort(mixedSequences()).next()).rejects.toThrow(
        /expected fastq, got fasta/
      );
    });
  });

  describe("Deduplication", () => {
    test("rejects the old global unique option rather than treating it as adjacent dedup", async () => {
      const legacy = { by: "length", order: "desc", unique: true } as const;
      expect(() => new SequenceSorter(legacy)).toThrow(/unique.*adjacent dedup/);
    });

    test("keeps duplicate records unless dedup is explicitly requested", async () => {
      const testSeqs: AbstractSequence[] = [seq("a", "ATCG"), seq("a", "ATCG"), seq("b", "GCTA")];

      async function* testStream(): AsyncGenerator<AbstractSequence> {
        for (const s of testSeqs) yield s;
      }

      const sorter = new SequenceSorter();
      const sorted: AbstractSequence[] = [];

      for await (const record of sorter.sort(testStream())) {
        sorted.push(record);
      }

      expect(sorted.map((s) => s.id)).toEqual(["a", "a", "b"]);
    });
  });

  describe("In-Memory Sorting", () => {
    test("sortInMemory returns array directly", async () => {
      const sorter = new SequenceSorter({ by: "gc", order: "desc" });
      const sorted = await sorter.sortInMemory(createAsyncSequences());

      expect(Array.isArray(sorted)).toBe(true);
      expect(sorted[0]!.id).toBe("seq2");
      expect(sorted).toHaveLength(5);
    });

    test("sortInMemory with deduplication", async () => {
      const sorter = new SequenceSorter({
        by: "sequence",
        dedup: "sequence",
      });

      const sorted = await sorter.sortInMemory(createAsyncSequences());
      expect(sorted).toHaveLength(4);
    });
  });

  describe("Top-N Selection", () => {
    test("bounded selection keeps its longest-first default", async () => {
      const direct = new SequenceSorter({ by: "length" });
      const iterator = direct.getTopN(createAsyncSequences(), 1);
      expect((await iterator.next()).value?.id).toBe("seq2");
      expect((await getTopSequences(createAsyncSequences(), 1))[0]?.id).toBe("seq2");
    });

    test("getTopN returns only N sequences", async () => {
      const sorter = new SequenceSorter({ by: "length", order: "desc" });
      const top3: AbstractSequence[] = [];

      for await (const s of sorter.getTopN(createAsyncSequences(), 3)) {
        top3.push(s);
      }

      expect(top3).toHaveLength(3);
      expect(top3[0]!.id).toBe("seq2"); // Longest
      expect(top3[1]!.sequence.length).toBe(12); // seq4
      expect(top3[2]!.sequence.length).toBe(8); // seq1 or seq5
    });

    test("getTopN is memory efficient for large streams", async () => {
      // Create a large stream
      async function* largeStream(): AsyncGenerator<AbstractSequence> {
        for (let i = 0; i < 10000; i++) {
          const sequence = "A".repeat(Math.floor(Math.random() * 100));
          yield seq(`seq${i}`, sequence);
        }
      }

      const sorter = new SequenceSorter({ by: "length", order: "desc" });
      const top10: AbstractSequence[] = [];

      for await (const s of sorter.getTopN(largeStream(), 10)) {
        top10.push(s);
      }

      expect(top10).toHaveLength(10);

      // Verify they're sorted
      for (let i = 1; i < top10.length; i++) {
        expect(top10[i - 1]!.sequence.length).toBeGreaterThanOrEqual(top10[i]!.sequence.length);
      }
    });
  });

  describe("External Sorting", () => {
    let tempDir: string;

    beforeEach(async () => {
      tempDir = await mkdtemp(join(tmpdir(), "seqsort-test-"));
    });

    afterEach(async () => {
      await rm(tempDir, { recursive: true });
    });

    test("handles large datasets with external sorting", async () => {
      // Create sequences that would trigger external sorting
      async function* largeDataset(): AsyncGenerator<AbstractSequence> {
        for (let i = 0; i < 100; i++) {
          const sequence = "ATCG".repeat(25); // 100 chars each
          yield fastq(`seq${i.toString().padStart(3, "0")}`, sequence, "I".repeat(sequence.length));
        }
      }

      const sorter = new SequenceSorter({
        by: "id",
        mode: "external",
        tempDir,
        memoryBudget: 1000, // Small budget to force external sorting
      });

      const sorted: AbstractSequence[] = [];
      for await (const s of sorter.sort(largeDataset())) {
        sorted.push(s);
      }

      expect(sorted).toHaveLength(100);

      // Verify correct sorting
      for (let i = 0; i < sorted.length; i++) {
        expect(sorted[i]!.id).toBe(`seq${i.toString().padStart(3, "0")}`);
      }
    });
  });

  describe("Preserves record fields", () => {
    test("preserves FASTA sequences", async () => {
      const sorter = new SequenceSorter();
      const sorted: AbstractSequence[] = [];

      // The internal serialization should preserve all fields
      for await (const record of sorter.sort(createAsyncSequences())) {
        sorted.push(record);
      }

      // Check that descriptions are preserved
      const seq1 = sorted.find((s) => s.id === "seq1");
      expect(seq1?.description).toBe("Short sequence");
    });

    test("preserves FASTQ sequences", async () => {
      const sorter = new SequenceSorter({ by: "quality", order: "desc" });
      const sorted: FastqSequence[] = [];

      for await (const record of sorter.sort(createAsyncFastq())) {
        sorted.push(record as FastqSequence);
      }

      // Check that quality scores are preserved
      expect(sorted[0]!.quality).toEqualSequence("IIIIIIII");
      expect(sorted[0]!.qualityEncoding).toBe("phred33");
    });
  });

  describe("Convenience Functions", () => {
    test("sortSequences returns sorted array", async () => {
      const sorted = await sortSequences(createAsyncSequences(), {
        by: "gc",
        order: "desc",
      });

      expect(Array.isArray(sorted)).toBe(true);
      expect(sorted[0]!.id).toBe("seq2");
      expect(sorted).toHaveLength(5);
    });

    test("getTopSequences returns top N", async () => {
      const top3 = await getTopSequences(createAsyncSequences(), 3, "length");

      expect(top3).toHaveLength(3);
      expect(top3[0]!.id).toBe("seq2");
    });

    test("convenience functions accept all options", async () => {
      const sorted = await sortSequences(createAsyncSequences(), {
        by: "id",
        dedup: "id",
      });

      expect(sorted).toHaveLength(5); // All kept - different IDs
      expect(sorted[0]!.id).toBe("seq1");
    });
  });

  describe("Edge Cases", () => {
    test("validates named options even when the source is empty", async () => {
      async function* empty() {}
      const typo = { by: "length", mdoe: "memory" } as const;
      await expect(sortSequences(empty(), typo)).rejects.toThrow(/mdoe/);
    });

    test("handles empty stream", async () => {
      async function* emptyStream(): AsyncGenerator<AbstractSequence> {
        // Yield nothing
      }

      const sorter = new SequenceSorter();
      const sorted: AbstractSequence[] = [];

      for await (const s of sorter.sort(emptyStream())) {
        sorted.push(s);
      }

      expect(sorted).toHaveLength(0);
    });

    test("handles single sequence", async () => {
      async function* singleSeq(): AsyncGenerator<AbstractSequence> {
        yield sequences[0]!;
      }

      const sorter = new SequenceSorter({ by: "length", order: "desc" });
      const sorted: AbstractSequence[] = [];

      for await (const s of sorter.sort(singleSeq())) {
        sorted.push(s);
      }

      expect(sorted).toHaveLength(1);
      expect(sorted[0]!.id).toBe("seq1");
    });

    test("handles sequences with equal sort values", async () => {
      const testSeqs: AbstractSequence[] = [seq("a", "ATCG"), seq("b", "GCTA"), seq("c", "CGAT")];

      async function* testStream(): AsyncGenerator<AbstractSequence> {
        for (const s of testSeqs) yield s;
      }

      const sorter = new SequenceSorter({ by: "length", order: "desc" });
      const sorted: AbstractSequence[] = [];

      for await (const s of sorter.sort(testStream())) {
        sorted.push(s);
      }

      // All have same length, order should be stable
      expect(sorted).toHaveLength(3);
      expect(sorted.every((s) => s.sequence.length === 4)).toBe(true);
    });
  });
});
