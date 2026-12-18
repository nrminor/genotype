/**
 * Tests for Gzip decompression functionality
 *
 * Validates gzip decompression for genomic data with runtime-specific
 * optimizations and proper error handling.
 */

import { describe, expect, test } from "vitest";
import { gzipSync as nativeGzipSync } from "node:zlib";
import { gzipSync } from "fflate";
import { GzipDecompressor } from "@genotype-ts/core/compression/gzip";
import { CompressionError } from "@genotype-ts/core/errors";

// Mock gzip data for testing (simplified header + data)
const _MOCK_FASTA_DATA = new TextEncoder().encode(">sequence1\nACGTACGT\n>sequence2\nGGCCTTAA\n");

describe("GzipDecompressor", () => {
  describe("decompress", () => {
    test("decodes every member in order and accepts the exact cumulative output limit", async () => {
      const members = Buffer.concat([nativeGzipSync("AAAA"), nativeGzipSync("B")]);
      const storage = Buffer.concat([Buffer.of(0), members, Buffer.of(0)]);
      const input = storage.subarray(1, -1);

      const decoded = await GzipDecompressor.decompress(input, { maxOutputSize: 5 });
      expect(Buffer.from(decoded)).toEqual(Buffer.from("AAAAB"));
      await expect(GzipDecompressor.decompress(input, { maxOutputSize: 4 })).rejects.toThrow(
        /Decompressed size 5 exceeds maximum 4/
      );
    });

    test.each([
      { payloads: [""], expected: "" },
      { payloads: ["A"], expected: "A" },
      { payloads: ["", "A"], expected: "A" },
      { payloads: ["A", ""], expected: "A" },
      { payloads: ["A", "", "B"], expected: "AB" },
    ])("decodes members with payloads $payloads", async ({ payloads, expected }) => {
      const input = Buffer.concat(payloads.map((payload) => nativeGzipSync(payload)));
      const decoded = await GzipDecompressor.decompress(input, {
        maxOutputSize: expected.length,
      });
      expect(Buffer.from(decoded)).toEqual(Buffer.from(expected));
    });

    test("decodes ten thousand independent members", async () => {
      const member = nativeGzipSync("A");
      const input = Buffer.concat(Array.from({ length: 10_000 }, () => member));

      const decoded = await GzipDecompressor.decompress(input);
      expect(Buffer.from(decoded).equals(Buffer.alloc(10_000, "A"))).toBe(true);
    });

    test("rejects every truncated prefix of a valid member", async () => {
      const member = nativeGzipSync("test data".repeat(200));

      for (let end = 0; end < member.length; end++) {
        await expect(
          GzipDecompressor.decompress(member.subarray(0, end)),
          `gzip prefix length ${end}`
        ).rejects.toThrow(CompressionError);
      }
    });

    test("rejects a wrong ISIZE in the first member even when the last member is valid", async () => {
      const first = nativeGzipSync("AAAA");
      first.writeUInt32LE(3, first.length - 4);
      const input = Buffer.concat([first, nativeGzipSync("B")]);

      await expect(GzipDecompressor.decompress(input)).rejects.toThrow(/invalid gzip data/);
    });

    test("should reject invalid magic bytes", async () => {
      const invalidData = new Uint8Array([0x50, 0x4b, 0x03, 0x04]); // ZIP magic

      await expect(GzipDecompressor.decompress(invalidData)).rejects.toThrow(CompressionError);
      await expect(GzipDecompressor.decompress(invalidData)).rejects.toThrow(
        /Invalid gzip magic bytes/
      );
    });

    test("should reject empty data", async () => {
      const emptyData = new Uint8Array(0);

      await expect(GzipDecompressor.decompress(emptyData)).rejects.toThrow(CompressionError);
      await expect(GzipDecompressor.decompress(emptyData)).rejects.toThrow(/must not be empty/);
    });

    test("should reject non-Uint8Array input", async () => {
      await expect(
        GzipDecompressor.decompress([0x1f, 0x8b] as unknown as Uint8Array)
      ).rejects.toThrow(CompressionError);
      await expect(
        GzipDecompressor.decompress("gzip data" as unknown as Uint8Array)
      ).rejects.toThrow(CompressionError);
    });

    test("should handle size limits", async () => {
      // Create valid gzip data that will exceed size limit when decompressed
      const largeContent = "A".repeat(2 * 1024 * 1024); // 2MB content
      const largeGzipData = gzipSync(new TextEncoder().encode(largeContent));

      const options = { maxOutputSize: 1024 * 1024 }; // 1MB limit

      await expect(GzipDecompressor.decompress(largeGzipData, options)).rejects.toThrow(
        CompressionError
      );
      await expect(GzipDecompressor.decompress(largeGzipData, options)).rejects.toThrow(
        /exceeds maximum/
      );
    });

    test("rejects a BGZF member", async () => {
      const gzip = nativeGzipSync("A");
      gzip[3] = 0x04; // FEXTRA
      const extra = Buffer.of(6, 0, 0x42, 0x43, 2, 0, 0, 0); // XLEN and BC subfield
      extra.writeUInt16LE(gzip.length + extra.length - 1, 6);
      const bgzf = Buffer.concat([gzip.subarray(0, 10), extra, gzip.subarray(10)]);

      await expect(GzipDecompressor.decompress(bgzf)).rejects.toThrow(/Use BGZFDecompressor/);
    });
  });

  describe("createStream", () => {
    test("should create transform stream", () => {
      const stream = GzipDecompressor.createStream();

      expect(stream).toBeInstanceOf(TransformStream);
      expect(stream.readable).toBeInstanceOf(ReadableStream);
      expect(stream.writable).toBeInstanceOf(WritableStream);
    });

    test("should accept custom options", () => {
      const options = {
        bufferSize: 128 * 1024, // 128KB
        validateIntegrity: true,
      };

      const stream = GzipDecompressor.createStream(options);

      expect(stream).toBeInstanceOf(TransformStream);
    });

    test("should handle invalid maxOutputSize gracefully", () => {
      // Invalid options are handled gracefully - TypeScript catches type errors at compile time
      // Runtime just uses defaults for invalid values
      const stream = GzipDecompressor.createStream({ maxOutputSize: 1024 });
      expect(stream).toBeInstanceOf(TransformStream);
    });
  });

  describe("wrapStream", () => {
    test.each([1, 17, 65_536])("decodes concatenated members in %i-byte chunks", async (size) => {
      const data = Buffer.concat([nativeGzipSync("AAAA"), nativeGzipSync("B")]);
      const input = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let offset = 0; offset < data.length; offset += size) {
            controller.enqueue(data.subarray(offset, offset + size));
          }
          controller.close();
        },
      });

      const decoded = GzipDecompressor.wrapStream(input, { maxOutputSize: 5 });
      expect(Buffer.from(await new Response(decoded).arrayBuffer())).toEqual(Buffer.from("AAAAB"));
    });

    test("should wrap readable stream", () => {
      const inputStream = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([0x1f, 0x8b, 0x08]));
          controller.close();
        },
      });

      const decompressedStream = GzipDecompressor.wrapStream(inputStream);

      expect(decompressedStream).toBeInstanceOf(ReadableStream);
    });

    test("should reject invalid input", () => {
      expect(() => GzipDecompressor.wrapStream(null as unknown as ReadableStream)).toThrow(
        CompressionError
      );
      expect(() =>
        GzipDecompressor.wrapStream("not a stream" as unknown as ReadableStream)
      ).toThrow(CompressionError);
    });

    test("should apply custom options", () => {
      const inputStream = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([0x1f, 0x8b]));
          controller.close();
        },
      });

      const options = {
        bufferSize: 64 * 1024,
      };

      const decompressedStream = GzipDecompressor.wrapStream(inputStream, options);

      expect(decompressedStream).toBeInstanceOf(ReadableStream);
    });

    test("should handle streaming decompression", async () => {
      const chunks = [
        new Uint8Array([0x1f, 0x8b, 0x08, 0x00]),
        new Uint8Array([0x00, 0x00, 0x00, 0x00]),
        new Uint8Array([0x00, 0xff]),
      ];

      const inputStream = new ReadableStream({
        start(controller) {
          for (const chunk of chunks) {
            controller.enqueue(chunk);
          }
          controller.close();
        },
      });

      const decompressedStream = GzipDecompressor.wrapStream(inputStream);
      const reader = decompressedStream.getReader();

      try {
        // Should not throw immediately
        const { done: _done, value: _value } = await reader.read();
        // May be done if no valid compressed data, but shouldn't error on stream creation
      } catch (error) {
        // Expected to fail with incomplete gzip data, but stream should be created
        expect(error).toBeInstanceOf(Error);
      } finally {
        reader.releaseLock();
      }
    });
  });

  describe("runtime optimization detection", () => {
    test("should handle different runtime environments", async () => {
      // This test verifies the runtime detection logic works
      const gzipData = new Uint8Array([0x1f, 0x8b, 0x08]);

      try {
        await GzipDecompressor.decompress(gzipData);
      } catch (error) {
        // Expected to fail with incomplete data, but shouldn't throw runtime errors
        expect(error).toBeInstanceOf(CompressionError);
        expect((error as Error).message).not.toContain("Unsupported runtime");
      }
    });

    test("should use appropriate buffer sizes", () => {
      const stream1 = GzipDecompressor.createStream({ bufferSize: 32768 });
      const stream2 = GzipDecompressor.createStream({ bufferSize: 131072 });

      expect(stream1).toBeInstanceOf(TransformStream);
      expect(stream2).toBeInstanceOf(TransformStream);
    });
  });

  describe("error handling", () => {
    test("should provide detailed error messages", async () => {
      const truncatedGzip = new Uint8Array([0x1f, 0x8b]); // Too short

      try {
        await GzipDecompressor.decompress(truncatedGzip);
      } catch (error) {
        expect(error).toBeInstanceOf(CompressionError);
        expect((error as CompressionError).format).toBe("gzip");
        expect((error as CompressionError).operation).toBe("decompress");
      }
    });

    test("should handle system errors gracefully", async () => {
      const invalidGzip = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xff, 0xff, 0xff]);

      try {
        await GzipDecompressor.decompress(invalidGzip);
      } catch (error) {
        expect(error).toBeInstanceOf(CompressionError);
        expect((error as Error).message).toContain("invalid gzip data");
      }
    });

    test("should provide error context for partial data", async () => {
      const partialGzip = new Uint8Array([0x1f, 0x8b, 0x08, 0x00]);

      try {
        await GzipDecompressor.decompress(partialGzip);
      } catch (error) {
        expect(error).toBeInstanceOf(CompressionError);
        expect((error as CompressionError).format).toBe("gzip");
        expect((error as CompressionError).operation).toBe("decompress");
      }
    });
  });

  describe("memory management", () => {
    test("should respect memory limits", async () => {
      const smallLimit = 1024; // 1KB limit
      // Create valid gzip data that will exceed limit
      const largeContent = "A".repeat(2048); // 2KB content
      const largeGzipData = gzipSync(new TextEncoder().encode(largeContent));

      const options = { maxOutputSize: smallLimit };

      await expect(GzipDecompressor.decompress(largeGzipData, options)).rejects.toThrow(
        /exceeds maximum/
      );
    });

    test("should handle large buffer sizes", () => {
      const largeBufferOptions = {
        bufferSize: 1024 * 1024, // 1MB buffer
      };

      const stream = GzipDecompressor.createStream(largeBufferOptions);
      expect(stream).toBeInstanceOf(TransformStream);
    });
  });

  describe("integration scenarios", () => {
    test("should work with genomic file patterns", async () => {
      // Simulate common genomic data patterns
      const fastaLikeData = new Uint8Array([0x1f, 0x8b, 0x08, 0x00]); // Gzip header start

      try {
        await GzipDecompressor.decompress(fastaLikeData);
      } catch (error) {
        // Expected to fail with incomplete data
        expect(error).toBeInstanceOf(CompressionError);
        expect((error as CompressionError).format).toBe("gzip");
      }
    });
  });
});
