/**
 * Stream processing utilities for efficient text and binary data handling
 *
 * Provides memory-efficient streaming capabilities for processing large
 * genomic files with proper line buffering, backpressure handling, and
 * cross-platform compatibility.
 */

import { Array as Arr, Cause, Effect, Predicate, Schema, Stream } from "effect";
import { BufferError, MemoryError, StreamError } from "@genotype-ts/core/errors";
import type { LineProcessingResult } from "@genotype-ts/core/types";
import { detectRuntime } from "./runtime";

// Constants for stream processing
// String lengths are measured in UTF-16 code units, not input bytes.
const MAX_LINE_LENGTH = 1_000_000;
const MAX_BUFFER_SIZE = 10_485_760;
const MEMORY_CHECK_INTERVAL = 1000; // Check memory every 1000 lines

type Encoding = "utf8" | "ascii" | "binary";
type LineBatch = Arr.NonEmptyReadonlyArray<string>;

const isLineLimitError = Schema.is(
  Schema.Union([Schema.instanceOf(BufferError), Schema.instanceOf(MemoryError)])
);

function lineError(cause: unknown, bytesProcessed: number) {
  if (isLineLimitError(cause)) return cause;
  return new StreamError(
    `Line reading failed: ${Predicate.isError(cause) ? cause.message : String(cause)}`,
    "read",
    bytesProcessed
  );
}

/** Source acquisition is lazy; the byte offset callback is for ordinary error translation. */
function readLinesStream<E, R>(
  source: (bytesProcessed: () => number) => Stream.Stream<Uint8Array, E, R>,
  encoding: Encoding
) {
  return Stream.suspend(() => {
    let totalBytesProcessed = 0;
    let buffer = "";
    let untilCheck = MEMORY_CHECK_INTERVAL;

    function* decodeChunk(decoder: TextDecoder, bytes: Uint8Array): Generator<LineBatch, void> {
      buffer += decoder.decode(bytes, { stream: true });
      totalBytesProcessed += bytes.length;

      const { lines, remainder } = processBuffer(buffer);
      buffer = remainder;

      for (let start = 0; start < lines.length; ) {
        const count = Math.min(lines.length - start, untilCheck);
        const end = start + count;
        const batch = start === 0 && end === lines.length ? lines : lines.slice(start, end);
        if (Arr.isArrayNonEmpty(batch)) yield batch;

        // The old check happened *after* the caller resumed from line 1000.
        untilCheck -= count;
        if (untilCheck === 0) {
          checkMemoryUsage(buffer.length, totalBytesProcessed);
          untilCheck = MEMORY_CHECK_INTERVAL;
        }
        start = end;
      }

      if (buffer.length > MAX_BUFFER_SIZE) {
        throw new BufferError(
          `Buffer overflow: ${buffer.length} bytes exceeds maximum ${MAX_BUFFER_SIZE}`,
          buffer.length,
          "overflow"
        );
      }
    }

    function* finish(decoder: TextDecoder): Generator<LineBatch, void> {
      // Preserve the old two-stage EOF, including the possible repeated prefix.
      if (buffer.trim()) yield [buffer];
      const finalChunk = decoder.decode();
      if (finalChunk) {
        buffer += finalChunk;
        if (buffer.trim()) yield [buffer];
      }
    }

    const decoder = new TextDecoder(encoding === "binary" ? "iso-8859-1" : "utf-8");

    const emit = (batches: Generator<LineBatch, void>) => {
      const pull = Effect.try({
        try: () => batches.next(),
        catch: (cause) => lineError(cause, totalBytesProcessed),
      }).pipe(Effect.flatMap((item) => (item.done ? Cause.done() : Effect.succeed(item.value))));
      return Stream.fromPull(Effect.succeed(pull));
    };

    return source(() => totalBytesProcessed).pipe(
      Stream.flatMap((bytes) => emit(decodeChunk(decoder, bytes))),
      Stream.concat(emit(finish(decoder)))
    );
  });
}

/**
 * Convert ReadableStream<Uint8Array> to async iterable of lines
 *
 * Handles line buffering properly to ensure complete lines are yielded
 * even when chunks don't align with line boundaries.
 *
 * @param stream Stream of binary data to process
 * @param encoding Text encoding to use (default: 'utf8')
 * @returns A single-use iterable. Breaking iteration awaits cancellation of the reader.
 * @throws {StreamError} If stream processing fails
 * @throws {BufferError} If line is too long or buffer overflow occurs
 * @example Line-by-line processing
 * ```typescript
 * const stream = await createStreamPromise('/path/to/genome.fasta');
 * for await (const line of readLines(stream)) {
 *   if (line.startsWith('>')) {
 *     console.log('Found header:', line);
 *   }
 * }
 * ```
 */
export function readLines(
  stream: ReadableStream<Uint8Array>,
  encoding: Encoding = "utf8"
): AsyncIterable<string> {
  const lines = readLinesStream(
    (bytesProcessed) =>
      Stream.fromReadableStream({
        evaluate: () => stream,
        releaseLockOnEnd: false,
        onError: (cause) => lineError(cause, bytesProcessed()),
      }),
    encoding
  );
  // Share one iterator so repeated iteration cannot reacquire the Web stream.
  const iterator = Stream.toAsyncIterable(lines)[Symbol.asyncIterator]();
  return { [Symbol.asyncIterator]: () => iterator };
}

/**
 * Process text buffer to extract complete lines
 *
 * Handles different line ending styles (\n, \r\n, \r) and preserves
 * incomplete lines for the next processing cycle.
 *
 * @param buffer Text buffer to process
 * @returns Object with complete lines and remainder
 * @throws {BufferError} If a single line exceeds maximum length
 */
export function processBuffer(buffer: string): LineProcessingResult {
  // TypeScript guarantees buffer is string - no defensive checking needed

  const lines: string[] = [];
  let remainder = "";
  let currentPosition = 0;
  let lineStart = 0;

  // Process buffer character by character to handle mixed line endings
  while (currentPosition < buffer.length) {
    const char = buffer[currentPosition];

    if (char === "\n") {
      // Unix line ending or end of Windows line ending
      let lineEnd = currentPosition;

      // Check for Windows line ending (\r\n)
      if (currentPosition > 0 && buffer[currentPosition - 1] === "\r") {
        lineEnd = currentPosition - 1;
      }

      const line = buffer.slice(lineStart, lineEnd);

      // Check line length
      if (line.length > MAX_LINE_LENGTH) {
        throw new BufferError(
          `Line too long: ${line.length} characters exceeds maximum ${MAX_LINE_LENGTH}`,
          line.length,
          "overflow",
          `Line starts with: ${line.slice(0, 100)}...`
        );
      }

      lines.push(line);
      lineStart = currentPosition + 1;
    } else if (
      char === "\r" &&
      currentPosition + 1 < buffer.length &&
      buffer[currentPosition + 1] !== "\n"
    ) {
      // Mac classic line ending (\r not followed by \n)
      const line = buffer.slice(lineStart, currentPosition);

      if (line.length > MAX_LINE_LENGTH) {
        throw new BufferError(
          `Line too long: ${line.length} characters exceeds maximum ${MAX_LINE_LENGTH}`,
          line.length,
          "overflow"
        );
      }

      lines.push(line);
      lineStart = currentPosition + 1;
    }

    currentPosition++;
  }

  // Remaining data becomes the remainder for next processing
  if (lineStart < buffer.length) {
    remainder = buffer.slice(lineStart);

    // Check if remainder is getting too long (potential infinite line)
    if (remainder.length > MAX_LINE_LENGTH) {
      throw new BufferError(
        `Incomplete line too long: ${remainder.length} characters exceeds maximum ${MAX_LINE_LENGTH}`,
        remainder.length,
        "overflow",
        "This might indicate a file without proper line endings"
      );
    }
  }

  const result: LineProcessingResult = {
    lines,
    remainder,
    totalLines: lines.length,
    isComplete: remainder.length === 0,
  };

  return result;
}

function checkMemoryUsage(bufferSize: number, totalProcessed: number): void {
  const estimatedMemory = estimateMemoryUsage();
  const runtime = detectRuntime();

  const limit = runtime === "bun" ? 8_589_934_592 : 1_073_741_824;

  if (estimatedMemory > limit) {
    throw new MemoryError(
      `Memory usage ${estimatedMemory} bytes exceeds ${runtime} limit of ${limit} bytes` +
        `after processing ${totalProcessed} records.`,
      `Consider using smaller buffer sizes than ${bufferSize} or processing files in chunks`
    );
  }
}

/**
 * Estimate current memory usage
 */
function estimateMemoryUsage(): number {
  const runtime = detectRuntime();

  try {
    switch (runtime) {
      case "node": {
        const process = globalThis.process;
        return process?.memoryUsage?.()?.heapUsed || 0;
      }

      case "bun": {
        // Bun has access to process.memoryUsage() and it's highly optimized
        const process = globalThis.process;
        const memoryUsage = process?.memoryUsage?.();

        // Bun's memory reporting is more accurate, include RSS for better estimates
        return memoryUsage !== null && memoryUsage !== undefined
          ? memoryUsage.heapUsed + (memoryUsage.rss ?? 0) * 0.1
          : 0;
      }

      case "deno": {
        // Deno also has process.memoryUsage() via Node.js compatibility
        const process = globalThis.process;
        return process?.memoryUsage?.()?.heapUsed || 0;
      }

      default:
        return 0;
    }
  } catch {
    return 0;
  }
}
