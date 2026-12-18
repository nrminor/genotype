/**
 * Tests for file writing with compression support
 */

import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync } from "fs";
import { join } from "path";
import { Cause, Effect, Exit, Fiber, Latch, Stream } from "effect";
import { readToStringPromise } from "@genotype-ts/core/io/file-reader";
import { writeBytes, writeChunks, writeString, writeText } from "@genotype-ts/core/io/file-writer";
import { IOLayer } from "@genotype-ts/core/io/layers";
import { batchUtf8 } from "../../src/internal/io/text";

// Test fixtures directory
const FIXTURES_DIR = join(process.cwd(), "test", "io", "fixtures", "write-test");
const TEST_FILES = {
  compressed: join(FIXTURES_DIR, "output.txt.gz"),
  plain: join(FIXTURES_DIR, "output.txt"),
  fasta: join(FIXTURES_DIR, "sequences.fasta.gz"),
  fastq: join(FIXTURES_DIR, "reads.fastq.gz"),
};

beforeEach(() => {
  // Create test fixtures directory
  mkdirSync(FIXTURES_DIR, { recursive: true });
});

afterEach(() => {
  // Clean up test files
  rmSync(FIXTURES_DIR, { recursive: true, force: true });
});

const writeRows = (path: string, rows: AsyncIterable<string>) =>
  Effect.runPromise(writeText(path, rows).pipe(Effect.provide(IOLayer)));

describe("Streaming text", () => {
  test("batches independent strings without splitting scalars or recycling emitted storage", async () => {
    const strings = ["", "a".repeat(65_535) + "🙂", "é尾🙂".repeat(50_000), "\ud800", "\udc00", ""];
    async function* rows() {
      yield* strings;
    }
    const chunks: Uint8Array[] = [];
    for await (const chunk of batchUtf8(rows(), new AbortController().signal)) {
      expect(chunk.byteLength).toBeGreaterThan(0);
      expect(chunk.byteLength).toBeLessThanOrEqual(65_536);
      chunks.push(chunk);
    }

    const decoder = new TextDecoder("utf8", { fatal: true });
    const decoded = chunks.map((chunk) => decoder.decode(chunk)).join("");
    expect(decoded).toBe(strings.map((s) => Buffer.from(s).toString()).join(""));
    expect(chunks.length).toBeGreaterThan(1);
  });

  test("interrupt waits for the pending next and iterator return, without a pull or flush afterward", async () => {
    const started = Latch.makeUnsafe();
    const resume = Latch.makeUnsafe();
    const releasing = Latch.makeUnsafe();
    const release = Latch.makeUnsafe();
    const events: string[] = [];
    async function* rows() {
      try {
        yield "partial";
        started.openUnsafe();
        await Effect.runPromise(resume.await);
        yield "small";
        events.push("extra pull");
        yield "x".repeat(65_536);
      } finally {
        events.push("return");
        releasing.openUnsafe();
        await Effect.runPromise(release.await);
        events.push("released");
      }
    }

    const writer = Effect.runFork(
      writeText(TEST_FILES.plain, rows()).pipe(Effect.provide(IOLayer))
    );
    try {
      await Effect.runPromise(started.await);
      writer.interruptUnsafe();
      await Effect.runPromise(Effect.yieldNow);
      expect(writer.pollUnsafe()).toBeUndefined();
      resume.openUnsafe();
      await Effect.runPromise(releasing.await);
      expect(writer.pollUnsafe()).toBeUndefined();
    } finally {
      resume.openUnsafe();
      release.openUnsafe();
      await Effect.runPromise(Fiber.interrupt(writer));
    }
    const exit = await Effect.runPromise(Fiber.await(writer));
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(events).toEqual(["return", "released"]);
    expect(readFileSync(TEST_FILES.plain)).toHaveLength(0);
  });

  test("wraps a non-Error formatter rejection without losing the original value", async () => {
    const reason = { row: 17 };
    async function* rows() {
      yield "partial";
      await Promise.reject(reason);
    }
    const exit = await Effect.runPromiseExit(
      writeText(TEST_FILES.plain, rows()).pipe(Effect.provide(IOLayer))
    );
    if (Exit.isSuccess(exit)) throw new Error("Expected formatter failure");
    const [failure] = exit.cause.reasons;
    if (!failure || !Cause.isFailReason(failure) || !Cause.isUnknownError(failure.error)) {
      throw new Error(Cause.pretty(exit.cause));
    }
    expect(failure.error.cause).toBe(reason);
    expect(readFileSync(TEST_FILES.plain)).toHaveLength(0);
  });

  test("leaves acknowledged batches, not a pending tail, on formatter failure", async () => {
    const failure = new Error("formatter failed");
    const prefix = "a".repeat(65_536);
    async function* rows() {
      yield prefix;
      yield "pending";
      throw failure;
    }

    await writeString(TEST_FILES.plain, "old".repeat(40_000));
    await expect(writeRows(TEST_FILES.plain, rows())).rejects.toBe(failure);
    expect(readFileSync(TEST_FILES.plain, "utf8")).toBe(prefix);
  });
});

describe("Compression on Write", () => {
  test.each(["gz", "zst"])(
    "no emitted chunks truncate .%s without writing a frame",
    async (ext) => {
      const path = join(FIXTURES_DIR, `empty.${ext}`);
      await writeString(path, "previous");
      await Effect.runPromise(writeChunks(path, Stream.empty).pipe(Effect.provide(IOLayer)));
      expect(readFileSync(path)).toHaveLength(0);
      async function* empty() {
        yield "";
      }
      await writeRows(path, empty());
      expect(readFileSync(path)).toHaveLength(0);
    }
  );

  test("whole empty gzip fails before overwrite; empty Zstd is a valid frame", async () => {
    const gzip = TEST_FILES.compressed;
    const zstd = join(FIXTURES_DIR, "empty.zst");
    await writeString(gzip, "previous");
    await expect(writeString(gzip, "")).rejects.toThrow(/empty/);
    expect(await readToStringPromise(gzip)).toBe("previous");
    await writeBytes(zstd, new Uint8Array());
    expect(readFileSync(zstd).byteLength).toBeGreaterThan(0);
    expect(await readToStringPromise(zstd)).toBe("");
  });

  describe("writeString", () => {
    test("auto-compresses .gz files", async () => {
      const content = "ATCGATCG\nGCTAGCTA\n";

      await writeString(TEST_FILES.compressed, content);

      // Verify file exists
      expect(existsSync(TEST_FILES.compressed)).toBe(true);

      // Verify magic bytes (gzip header)
      const bytes = readFileSync(TEST_FILES.compressed);
      expect(bytes[0]).toBe(0x1f);
      expect(bytes[1]).toBe(0x8b);

      // Small data may have gzip overhead, so just verify it's a valid gzip file
      expect(bytes.length).toBeGreaterThan(0);
    });

    test("roundtrip: write compressed, read decompressed", async () => {
      const content = "ATCGATCGATCG\n".repeat(1000);

      await writeString(TEST_FILES.compressed, content);
      const read = await readToStringPromise(TEST_FILES.compressed);

      expect(read).toBe(content);
    });

    test("respects autoCompress: false", async () => {
      const content = "plain text";

      await writeString(TEST_FILES.compressed, content, { autoCompress: false });

      // Verify NOT compressed
      const bytes = readFileSync(TEST_FILES.compressed);
      expect(bytes[0]).not.toBe(0x1f); // Not gzip magic
      expect(new TextDecoder().decode(bytes)).toBe(content);
    });
  });

  describe("writeBytes", () => {
    test("auto-compresses .gz files", async () => {
      const data = new TextEncoder().encode("Binary data sequence");

      await writeBytes(TEST_FILES.compressed, data);

      // Verify compressed
      const bytes = readFileSync(TEST_FILES.compressed);
      expect(bytes[0]).toBe(0x1f);
      expect(bytes[1]).toBe(0x8b);
    });

    test("roundtrip with binary data", async () => {
      const data = new Uint8Array([0x41, 0x54, 0x43, 0x47]); // "ATCG" in ASCII

      await writeBytes(TEST_FILES.compressed, data);

      // Read back and verify
      const content = await readToStringPromise(TEST_FILES.compressed);
      expect(content).toBe("ATCG");
    });
  });

  describe("compression levels", () => {
    test("compression level option affects output size", async () => {
      const content = "A".repeat(10000);

      // Level 1 (fast, less compression)
      await writeString(TEST_FILES.compressed, content, { compressionLevel: 1 });
      const size1 = readFileSync(TEST_FILES.compressed).length;

      // Clean up
      rmSync(TEST_FILES.compressed);

      // Level 9 (slow, best compression)
      await writeString(TEST_FILES.compressed, content, { compressionLevel: 9 });
      const size9 = readFileSync(TEST_FILES.compressed).length;

      // Level 9 should be smaller or equal (highly repetitive data compresses well at any level)
      expect(size9).toBeLessThanOrEqual(size1);
    });
  });

  describe("genomic file formats", () => {
    test("writes compressed FASTA", async () => {
      const fasta = ">seq1\nATCGATCG\n>seq2\nGCTAGCTA\n";

      await writeString(TEST_FILES.fasta, fasta);

      // Verify compressed
      const bytes = readFileSync(TEST_FILES.fasta);
      expect(bytes[0]).toBe(0x1f);
      expect(bytes[1]).toBe(0x8b);

      // Verify roundtrip
      const read = await readToStringPromise(TEST_FILES.fasta);
      expect(read).toBe(fasta);
    });

    test("writes compressed FASTQ", async () => {
      const fastq = "@seq1\nATCG\n+\nIIII\n";

      await writeString(TEST_FILES.fastq, fastq);

      // Verify compressed
      const bytes = readFileSync(TEST_FILES.fastq);
      expect(bytes[0]).toBe(0x1f);
      expect(bytes[1]).toBe(0x8b);

      // Verify roundtrip
      const read = await readToStringPromise(TEST_FILES.fastq);
      expect(read).toBe(fastq);
    });
  });
});
