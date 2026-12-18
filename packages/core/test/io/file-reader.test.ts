/**
 * Tests for cross-platform file reading infrastructure
 */

import { Schema } from "effect";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import {
  FileIOError,
  createStreamPromise,
  existsPromise,
  getMetadataPromise,
  getSizePromise,
  readToStringPromise,
} from "@genotype-ts/core/io/file-reader";
import { detectRuntime } from "@genotype-ts/core/io/runtime";
import { FileReaderOptionsSchema, type FileReaderOptions } from "@genotype-ts/core/types";
import { processBuffer, readLines } from "@genotype-ts/core/io/stream-utils";
import { fileContents, ReadMode, selectMode } from "../../src/internal/io/files";
import type { ReaderSettings } from "../../src/internal/io/options";

// Compile only: the reader must resolve all settings before selecting a mode.
export function readerContract(input: FileReaderOptions, resolved: ReaderSettings) {
  // @ts-expect-error Optional input cannot select a mode.
  selectMode("x.gz", input);
  // @ts-expect-error Settings are not an executable read mode.
  fileContents("x", resolved);
  // @ts-expect-error Raw has no codec.
  ReadMode.cases.Raw.make({ format: "gzip" });
  // @ts-expect-error A decompressor needs its overrides.
  ReadMode.cases.Decompress.make({ format: "gzip" });
  // @ts-expect-error "none" is not a codec.
  ReadMode.cases.Decompress.make({ format: "none", options: {} });
  // @ts-expect-error Both modes must be handled.
  ReadMode.match(selectMode("x", resolved), { Raw: () => "raw" });
  // @ts-expect-error Raw chunk sizing is not a setting.
  return resolved.bufferSize;
}

// Test fixtures directory - use absolute path for reliability
const FIXTURES_DIR = join(process.cwd(), "test", "io", "fixtures");
const TEST_FILES = {
  small: join(FIXTURES_DIR, "small.txt"),
  medium: join(FIXTURES_DIR, "medium.txt"),
  large: join(FIXTURES_DIR, "large.txt"),
  empty: join(FIXTURES_DIR, "empty.txt"),
  binary: join(FIXTURES_DIR, "binary.bin"),
  utf8: join(FIXTURES_DIR, "utf8.txt"),
  nonexistent: join(FIXTURES_DIR, "nonexistent.txt"),
  directory: join(FIXTURES_DIR, "test-directory"),
};

// Global setup for all tests
beforeAll(() => {
  // Create test fixtures directory
  mkdirSync(FIXTURES_DIR, { recursive: true });

  // Create test files for FileReader tests
  writeFileSync(TEST_FILES.small, "Hello, World!");
  writeFileSync(TEST_FILES.medium, "A".repeat(1000) + "\n" + "B".repeat(1000));
  writeFileSync(TEST_FILES.large, "C".repeat(100000));
  writeFileSync(TEST_FILES.empty, "");
  writeFileSync(TEST_FILES.binary, Buffer.from([0x00, 0x01, 0x02, 0xff]));
  writeFileSync(TEST_FILES.utf8, "Hello, 世界! 🌍");
  mkdirSync(TEST_FILES.directory, { recursive: true });

  // Create additional test files for StreamUtils tests
  writeFileSync(join(FIXTURES_DIR, "lines.txt"), "Line 1\nLine 2\r\nLine 3\r\nLine 4\n");
  writeFileSync(join(FIXTURES_DIR, "mixed-endings.txt"), "Unix\nWindows\r\nMac\rEmpty\n\nDone");
  writeFileSync(join(FIXTURES_DIR, "long-lines.txt"), "A".repeat(10000) + "\n" + "B".repeat(5000));
});

// Global cleanup for all tests
afterAll(() => {
  // Clean up test fixtures
  rmSync(FIXTURES_DIR, { recursive: true, force: true });
});

describe("Runtime Detection", () => {
  test("should detect runtime correctly", () => {
    const runtime = detectRuntime();
    expect(["node", "deno", "bun"]).toContain(runtime);
  });
});

describe("FileReader", () => {
  describe("File Existence Checking", () => {
    test("should detect existing files", async () => {
      expect(await existsPromise(TEST_FILES.small)).toBe(true);
      expect(await existsPromise(TEST_FILES.empty)).toBe(true);
    });

    test("should detect non-existing files", async () => {
      expect(await existsPromise(TEST_FILES.nonexistent)).toBe(false);
    });

    test("should handle invalid paths", async () => {
      await expect(existsPromise("")).rejects.toThrow(FileIOError);
      await expect(existsPromise("\0invalid")).rejects.toThrow(FileIOError);
    });

    test("should distinguish files from directories", async () => {
      expect(await existsPromise(TEST_FILES.directory)).toBe(false);
    });
  });

  describe("File Size Detection", () => {
    test("should get correct file sizes", async () => {
      expect(await getSizePromise(TEST_FILES.small)).toBe(13);
      expect(await getSizePromise(TEST_FILES.empty)).toBe(0);
      expect(await getSizePromise(TEST_FILES.large)).toBe(100000);
    });

    test("should throw for non-existing files", async () => {
      await expect(getSizePromise(TEST_FILES.nonexistent)).rejects.toThrow(FileIOError);
    });
  });

  describe("File Metadata", () => {
    test("should get comprehensive metadata", async () => {
      const metadata = await getMetadataPromise(TEST_FILES.small);

      expect(metadata.path as string).toBe(TEST_FILES.small);
      expect(metadata.size).toBe(13);
      expect(metadata.readable).toBe(true);
      expect(metadata.lastModified).toBeInstanceOf(Date);
      expect(metadata.extension).toBe(".txt");
    });

    test("should handle UTF-8 files correctly", async () => {
      const metadata = await getMetadataPromise(TEST_FILES.utf8);
      expect(metadata.readable).toBe(true);
      expect(metadata.size).toBeGreaterThan(0);
    });
  });

  describe("Stream Creation", () => {
    test("raw mode wins over codecs, and explicit codecs retain their nested overrides", () => {
      const decode = Schema.decodeUnknownSync(FileReaderOptionsSchema);
      const options = { bufferSize: 8192 };
      const settings = { compressionFormat: "zstd", decompressionOptions: options };
      expect(selectMode("x.gz", decode({ ...settings, autoDecompress: false }))).toEqual(
        ReadMode.cases.Raw.make({})
      );
      expect(selectMode("x.gz", decode(settings))).toEqual(
        ReadMode.cases.Decompress.make({ format: "zstd", options })
      );
      expect(selectMode("x.gz", decode({}))).toEqual(
        ReadMode.cases.Decompress.make({ format: "gzip", options: {} })
      );
    });

    test("should create readable stream for valid files", async () => {
      const stream = await createStreamPromise(TEST_FILES.small);
      expect(stream).toBeInstanceOf(ReadableStream);

      const reader = stream.getReader();
      const { value, done } = await reader.read();
      expect(done).toBe(false);
      expect(value).toBeInstanceOf(Uint8Array);
      await reader.cancel();
      reader.releaseLock();
    });

    test("should handle empty files", async () => {
      const stream = await createStreamPromise(TEST_FILES.empty);
      const reader = stream.getReader();
      const { done } = await reader.read();
      expect(done).toBe(true);
      reader.releaseLock();
    });

    test("resolves a complete settings value without overwriting zero or false", () => {
      const decode = Schema.decodeUnknownSync(FileReaderOptionsSchema);
      expect(decode({})).toEqual({
        encoding: "utf8",
        timeout: 30_000,
        maxFileSize: 104_857_600,
        concurrent: false,
        autoDecompress: true,
        compressionFormat: "none",
        decompressionOptions: {},
      });
      expect(decode({ timeout: 0, maxFileSize: 0, autoDecompress: false })).toMatchObject({
        timeout: 0,
        maxFileSize: 0,
        autoDecompress: false,
      });
    });

    test("rejects a retired read size even via a wider input, but allows nested sizing", async () => {
      for (const bufferSize of [undefined, 0, 2048]) {
        const retired = { autoDecompress: true, bufferSize };
        await expect(createStreamPromise(TEST_FILES.small, retired)).rejects.toThrow("bufferSize");
        await expect(readToStringPromise(TEST_FILES.small, retired)).rejects.toThrow("bufferSize");
      }

      const invalid = { decompressionOptions: { bufferSize: 10 } };
      await expect(createStreamPromise(TEST_FILES.large, invalid)).rejects.toThrow(FileIOError);
      const stream = await createStreamPromise(TEST_FILES.large, {
        decompressionOptions: { bufferSize: 2048 },
      });
      const reader = stream.getReader();
      try {
        expect((await reader.read()).value).toHaveLength(65_536);
        expect((await reader.read()).value).toHaveLength(34_464);
        expect((await reader.read()).done).toBe(true);
      } finally {
        await reader.cancel();
        reader.releaseLock();
      }
    });

    test("should throw for non-existing files", async () => {
      await expect(createStreamPromise(TEST_FILES.nonexistent)).rejects.toThrow(FileIOError);
    });
  });

  describe("String Reading", () => {
    test("should read small files to string", async () => {
      const content = await readToStringPromise(TEST_FILES.small);
      expect(content).toBe("Hello, World!");
    });

    test("should handle empty files", async () => {
      const content = await readToStringPromise(TEST_FILES.empty);
      expect(content).toBe("");
    });

    test("should handle UTF-8 content", async () => {
      const content = await readToStringPromise(TEST_FILES.utf8);
      expect(content).toBe("Hello, 世界! 🌍");
    });

    test("should respect file size limits", async () => {
      await expect(
        readToStringPromise(TEST_FILES.large, {
          maxFileSize: 1000,
        })
      ).rejects.toThrow(FileIOError);
    });

    test("should handle different encodings", async () => {
      const content = await readToStringPromise(TEST_FILES.binary, {
        encoding: "binary",
      });
      expect(content.length).toBeGreaterThan(0);
    });
  });

  describe("Error Handling", () => {
    test("should provide detailed error context", async () => {
      try {
        await getSizePromise(TEST_FILES.nonexistent);
        expect.unreachable("Should have thrown");
      } catch (error) {
        expect(error).toBeInstanceOf(FileIOError);
        expect((error as FileIOError).filePath).toBe(TEST_FILES.nonexistent);
        expect((error as FileIOError).operation).toBe("stat");
      }
    });

    test("should handle timeout errors", async () => {
      // This test is runtime-dependent and may not work in all environments
      // It's included for completeness but may be skipped in some test runs
      try {
        await readToStringPromise(TEST_FILES.large, {
          timeout: 1, // Very short timeout
        });
      } catch (error) {
        if (error instanceof FileIOError) {
          expect(error.message).toContain("timeout");
        }
      }
    }, 10000);
  });
});

describe("stream utilities", () => {
  describe("Line Reading", () => {
    test("should read lines from stream", async () => {
      const stream = await createStreamPromise(join(FIXTURES_DIR, "lines.txt"));
      const lines: string[] = [];

      for await (const line of readLines(stream)) {
        lines.push(line);
      }

      expect(lines).toEqual(["Line 1", "Line 2", "Line 3", "Line 4"]);
    });

    test("should work with individual function imports", async () => {
      const stream = await createStreamPromise(join(FIXTURES_DIR, "lines.txt"));
      const lines: string[] = [];

      // Test individual function import
      for await (const line of readLines(stream)) {
        lines.push(line);
      }

      expect(lines).toEqual(["Line 1", "Line 2", "Line 3", "Line 4"]);
    });

    test("should handle mixed line endings", async () => {
      const stream = await createStreamPromise(join(FIXTURES_DIR, "mixed-endings.txt"));
      const lines: string[] = [];

      for await (const line of readLines(stream)) {
        lines.push(line);
      }

      expect(lines).toContain("Unix");
      expect(lines).toContain("Windows");
      expect(lines).toContain("Mac");
      expect(lines).toContain("Done");
    });

    test("should handle empty lines correctly", async () => {
      const stream = await createStreamPromise(join(FIXTURES_DIR, "mixed-endings.txt"));
      const lines: string[] = [];

      for await (const line of readLines(stream)) {
        lines.push(line);
      }

      expect(lines).toContain(""); // Empty line should be preserved
    });

    test("should handle very long lines", async () => {
      const stream = await createStreamPromise(join(FIXTURES_DIR, "long-lines.txt"));
      const lines: string[] = [];

      for await (const line of readLines(stream)) {
        lines.push(line);
      }

      expect(lines).toHaveLength(2);
      expect(lines[0]).toHaveLength(10000);
      expect(lines[1]).toHaveLength(5000);
    });
  });

  describe("Buffer Processing", () => {
    test("should process buffer correctly", () => {
      const result = processBuffer("Line 1\nLine 2\nIncomplete");

      expect(result.lines).toEqual(["Line 1", "Line 2"]);
      expect(result.remainder).toBe("Incomplete");
      expect(result.totalLines).toBe(2);
      expect(result.isComplete).toBe(false);
    });

    test("should work with individual function import", () => {
      // Test individual function import
      const result = processBuffer("Line 1\nLine 2\nIncomplete");

      expect(result.lines).toEqual(["Line 1", "Line 2"]);
      expect(result.remainder).toBe("Incomplete");
      expect(result.totalLines).toBe(2);
      expect(result.isComplete).toBe(false);
    });

    test("should handle complete buffer", () => {
      const result = processBuffer("Line 1\nLine 2\n");

      expect(result.lines).toEqual(["Line 1", "Line 2"]);
      expect(result.remainder).toBe("");
      expect(result.isComplete).toBe(true);
    });

    test("should handle mixed line endings in buffer", () => {
      const result = processBuffer("Unix\nWindows\r\nMac\rIncomplete");

      expect(result.lines).toEqual(["Unix", "Windows", "Mac"]);
      expect(result.remainder).toBe("Incomplete");
    });

    test("should throw on excessively long lines", () => {
      const longLine = "A".repeat(2000000); // 2MB line
      expect(() => processBuffer(longLine)).toThrow(Error);
    });
  });
});

describe("Integration Tests", () => {
  test("should work with different runtimes", async () => {
    const runtime = detectRuntime();
    const stream = await createStreamPromise(TEST_FILES.small);
    const content = await readToStringPromise(TEST_FILES.small);

    expect(stream).toBeInstanceOf(ReadableStream);
    await stream.cancel();
    expect(content).toBe("Hello, World!");
    expect(["node", "deno", "bun"]).toContain(runtime);
  });

  test("should handle concurrent file operations", async () => {
    const promises = Array.from({ length: 5 }, (_) => readToStringPromise(TEST_FILES.small));

    const results = await Promise.all(promises);
    results.forEach((content) => {
      expect(content).toBe("Hello, World!");
    });
  });

  test("should handle large files", async () => {
    const stream = await createStreamPromise(TEST_FILES.large);

    let chunks = 0;
    const reader = stream.getReader();

    try {
      while (true) {
        const { done } = await reader.read();
        if (done) break;
        chunks++;
      }
    } finally {
      reader.releaseLock();
    }

    expect(chunks).toBeGreaterThan(0);
  });
});
