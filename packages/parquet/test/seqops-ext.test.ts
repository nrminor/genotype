/**
 * Tests for SeqOps parquet extension methods.
 *
 * Verifies that importing @genotype-ts/parquet augments SeqOps with
 * fromParquet() and writeParquet(), enabling full round-trip:
 *
 *   sequences → seqops().writeParquet() → SeqOps.fromParquet() → sequences
 */

import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { existsSync, mkdirSync, rmSync } from "fs";
import { Effect, Schema, SchemaIssue } from "effect";
import { writeFile } from "node:fs/promises";
import { fx2tab } from "@genotype-ts/tabular/fx2tab";
import { writeParquet } from "../src/writer";
import { arrowTableToIPC, buildArrowTable } from "../src/arrow";
import { initParquetWasm } from "../src/wasm-init";
import { readParquet } from "../src/reader";
import "../../core/test/matchers";
import { createFastaRecord, createFastqRecord } from "@genotype-ts/core/constructors";
import { SeqOps, seqops } from "@genotype-ts/core/seqops";
import type { FastaSequence, FastqSequence } from "@genotype-ts/core/types";
import "@genotype-ts/tabular";
import "@genotype-ts/parquet";

const tempDir = "/tmp/genotype-parquet-seqops-test";
const SeqOpsWithParquet = SeqOps as typeof SeqOps & {
  fromParquet: (path: string, options?: unknown) => SeqOps<any>;
};

beforeEach(() => {
  mkdirSync(tempDir, { recursive: true });
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

async function* toAsync<T>(items: T[]): AsyncIterable<T> {
  for (const item of items) yield item;
}

describe("SeqOps parquet extension methods", () => {
  describe("writeParquet()", () => {
    test("writes sequences to parquet via SeqOps chain", async () => {
      const sequences = [
        createFastaRecord({ id: "seq1", sequence: "ATCGATCG" }),
        createFastaRecord({ id: "seq2", sequence: "GCTAGCTA" }),
      ];

      const path = `${tempDir}/seqops-write.parquet`;
      await seqops(toAsync(sequences)).writeParquet(path);

      expect(existsSync(path)).toBe(true);
    });

    test("chains after filter", async () => {
      const sequences = [
        createFastaRecord({ id: "short", sequence: "AT" }),
        createFastaRecord({ id: "long", sequence: "ATCGATCGATCG" }),
      ];

      const path = `${tempDir}/filtered.parquet`;
      await seqops(toAsync(sequences)).filter({ minLength: 5 }).writeParquet(path);

      const recovered = [];
      for await (const seq of SeqOpsWithParquet.fromParquet(path)) {
        recovered.push(seq);
      }

      expect(recovered).toHaveLength(1);
      expect(recovered[0]!.id).toBe("long");
    });
  });

  describe("fromParquet()", () => {
    test.each([null, 42])(
      "rejects present %s quality with a structured quality issue",
      async (quality) => {
        const path = `${tempDir}/invalid-quality.parquet`;
        const data = new Map<string, (string | number | null)[]>([
          ["id", ["r", "s"]],
          ["sequence", ["A", "A"]],
          ["quality", [quality, quality === null ? "!" : 43]],
        ]);
        const table = await Effect.runPromise(buildArrowTable(["id", "sequence", "quality"], data));
        const ipc = await Effect.runPromise(arrowTableToIPC(table));
        const wasm = await Effect.runPromise(initParquetWasm);
        await writeFile(path, wasm.writeParquet(wasm.Table.fromIPCStream(ipc)));
        const raw = [];
        for await (const row of readParquet(path)) raw.push(row);
        expect(raw[0]?.quality).toBe(quality);
        try {
          await SeqOpsWithParquet.fromParquet(path).collect();
          expect.fail("Expected a quality admission failure");
        } catch (error) {
          expect(error).toBeInstanceOf(Schema.SchemaError);
          if (!Schema.isSchemaError(error)) throw error;
          expect(SchemaIssue.makeFormatterStandardSchemaV1()(error.issue).issues[0]?.path).toEqual([
            "quality",
          ]);
        }
        const forcedFasta = await SeqOpsWithParquet.fromParquet(path, {
          format: "fasta",
        }).collect();
        expect(forcedFasta[0]).toMatchObject({ format: "fasta" });
      }
    );

    test("distinguishes absent quality from present empty quality", async () => {
      const path = `${tempDir}/quality-presence.parquet`;
      const empty = createFastqRecord({
        id: "empty",
        sequence: "",
        quality: "",
        qualityEncoding: "phred33",
      });
      const filled = createFastqRecord({
        id: "filled",
        sequence: "A",
        quality: "!",
        qualityEncoding: "phred33",
      });
      await writeParquet(
        fx2tab(toAsync([empty, filled]), {
          columns: ["id", "sequence", "quality"] as const,
          header: false,
        }),
        path
      );
      const fastq = await SeqOpsWithParquet.fromParquet(path).collect();
      expect(fastq[0]).toMatchObject({ format: "fastq", length: 0 });
      await writeParquet(
        fx2tab(toAsync([filled]), { columns: ["id", "sequence"] as const, header: false }),
        path
      );
      const fasta = await SeqOpsWithParquet.fromParquet(path).collect();
      expect(fasta[0]).toMatchObject({ format: "fasta" });
      try {
        await SeqOpsWithParquet.fromParquet(path, { format: "fastq" }).collect();
        expect.fail("Expected missing quality to fail");
      } catch (error) {
        expect(error).toBeInstanceOf(Schema.SchemaError);
        if (!Schema.isSchemaError(error)) throw error;
        expect(SchemaIssue.makeFormatterStandardSchemaV1()(error.issue).issues[0]?.path).toEqual([
          "quality",
        ]);
      }
    });
    test("admits FASTQ and preserves structured invalid-quality errors", async () => {
      const path = `${tempDir}/fastq-admission.parquet`;
      const record = createFastqRecord({
        id: "r",
        sequence: "A",
        quality: "!",
        qualityEncoding: "phred33",
      });
      await writeParquet(
        fx2tab(toAsync([record]), {
          columns: ["id", "sequence", "quality"] as const,
          header: false,
        }),
        path
      );
      const recovered = await SeqOpsWithParquet.fromParquet(path).collect();
      expect(recovered[0]).toMatchObject({ format: "fastq", length: 1 });

      async function* invalid() {
        for await (const row of fx2tab(toAsync([record]), {
          columns: ["id", "sequence", "quality"] as const,
          header: false,
        })) {
          yield { ...row, sequence: "A", quality: "!!" };
        }
      }
      await writeParquet(invalid(), path);
      await expect(SeqOpsWithParquet.fromParquet(path).collect()).rejects.toBeInstanceOf(
        Schema.SchemaError
      );
    });
    test("reads FASTA sequences from parquet", async () => {
      const sequences = [
        createFastaRecord({ id: "seq1", sequence: "ATCGATCG" }),
        createFastaRecord({ id: "seq2", sequence: "GCTAGCTA" }),
        createFastaRecord({ id: "seq3", sequence: "TTTTAAAA" }),
      ];

      const path = `${tempDir}/fasta.parquet`;
      await seqops(toAsync(sequences)).writeParquet(path);

      const recovered = await SeqOpsWithParquet.fromParquet(path).collect();

      expect(recovered).toHaveLength(3);
      expect((recovered[0] as FastaSequence).format).toBe("fasta");
      expect(recovered[0]!.id).toBe("seq1");
      expect(recovered[0]!.sequence).toEqualSequence("ATCGATCG");
    });

    test("reads FASTQ sequences when quality column present", async () => {
      const sequences = [
        createFastqRecord({
          id: "read1",
          sequence: "ATCG",
          quality: "IIII",
          qualityEncoding: "phred33",
        }),
        createFastqRecord({
          id: "read2",
          sequence: "GCTA",
          quality: "HHHH",
          qualityEncoding: "phred33",
        }),
      ];

      const path = `${tempDir}/fastq.parquet`;
      await seqops(toAsync(sequences))
        .toTabular({
          columns: ["id", "sequence", "quality"] as const,
          header: false,
        })
        .writeParquet(path);

      const recovered = await SeqOpsWithParquet.fromParquet(path).collect();

      expect(recovered).toHaveLength(2);
      expect((recovered[0] as FastqSequence).format).toBe("fastq");
      expect((recovered[0] as FastqSequence).quality).toEqualSequence("IIII");
    });

    test("chains into SeqOps operations", async () => {
      const sequences = [
        createFastaRecord({ id: "seq1", sequence: "ATCG" }),
        createFastaRecord({ id: "seq2", sequence: "ATCGATCGATCG" }),
        createFastaRecord({ id: "seq3", sequence: "GC" }),
      ];

      const path = `${tempDir}/chain.parquet`;
      await seqops(toAsync(sequences)).writeParquet(path);

      const filtered = await SeqOpsWithParquet.fromParquet(path).filter({ minLength: 4 }).collect();

      expect(filtered).toHaveLength(2);
      expect(filtered[0]!.id).toBe("seq1");
      expect(filtered[1]!.id).toBe("seq2");
    });

    test("supports column projection for efficiency", async () => {
      const sequences = [createFastaRecord({ id: "seq1", sequence: "ATCGATCG" })];

      const path = `${tempDir}/projection.parquet`;
      await seqops(toAsync(sequences)).writeParquet(path);

      const recovered = await SeqOpsWithParquet.fromParquet(path, {
        columns: ["id", "sequence"],
      }).collect();

      expect(recovered).toHaveLength(1);
      expect(recovered[0]!.id).toBe("seq1");
      expect(recovered[0]!.sequence).toEqualSequence("ATCGATCG");
    });
  });

  describe("full round-trip", () => {
    test("sequences → writeParquet → fromParquet → identical sequences", async () => {
      const original = [
        createFastaRecord({ id: "alpha", sequence: "ATCGATCGATCG" }),
        createFastaRecord({ id: "beta", sequence: "GCTAGCTAGCTA" }),
        createFastaRecord({ id: "gamma", sequence: "TTTTAAAACCCC" }),
      ];

      const path = `${tempDir}/roundtrip.parquet`;
      await seqops(toAsync(original)).writeParquet(path);
      const recovered = await SeqOpsWithParquet.fromParquet(path).collect();

      expect(recovered).toHaveLength(3);
      for (let i = 0; i < original.length; i++) {
        expect(recovered[i]!.id).toBe(original[i]!.id);
        expect(recovered[i]!.sequence).toEqualSequence(original[i]!.sequence.toString());
      }
    });
  });
});
