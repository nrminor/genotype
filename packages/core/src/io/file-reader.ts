/**
 * Cross-platform file reading utilities for Node.js, Deno, and Bun.
 *
 * Provides a unified interface for file I/O operations across different
 * JavaScript runtimes using Effect Platform for runtime abstraction.
 *
 * The primary exports are Effect-returning functions (createStream, exists,
 * getSize, etc.) that compose into Effect pipelines without spawning
 * additional runtimes. Promise-suffixed wrappers (createStreamPromise, etc.)
 * are provided for non-Effect callers.
 */

import { Effect, FileSystem, Predicate, Schema, Stream, type Types } from "effect";
import { CompressionDetector, CompressionService } from "@genotype-ts/core/compression";
import type { FileMetadata, FileReaderOptions } from "@genotype-ts/core/types";
import { FilePathSchema, FileReaderOptionsSchema } from "@genotype-ts/core/types";
import { fileContents, ReadMode, selectMode } from "../internal/io/files";
import type { ReaderSettings } from "../internal/io/options";
import { IOLayer, PlatformLayer } from "./layers";

/** Typed error for file I/O failures within Effect pipelines. */
export class FileIOError extends Schema.TaggedError<FileIOError>()("FileIOError", {
  message: Schema.String,
  filePath: Schema.String,
  operation: Schema.Literals(["read", "write", "stat", "open", "close", "seek"] as const),
  cause: Schema.optional(Schema.Defect()),
}) {}

const validatePath = Effect.fnUntraced(function* (path: string) {
  // The path schema returns validation issues, but its normalization can throw.
  const result = yield* Effect.try({
    try: () => FilePathSchema(path),
    catch: (cause) => {
      const detail = Predicate.isError(cause) ? cause.message : String(cause);
      return new FileIOError({
        message: `Invalid file path: ${detail}`,
        filePath: path,
        operation: "stat",
        cause,
      });
    },
  });
  if (Predicate.isString(result)) return result;

  return yield* new FileIOError({
    message: `Invalid file path: ${result.summary}`,
    filePath: path,
    operation: "stat",
    cause: undefined,
  });
});

const decodeSettings = Schema.decodeUnknownEffect(FileReaderOptionsSchema);

const readSettings = (
  path: string,
  input: FileReaderOptions
): Effect.Effect<ReaderSettings, FileIOError> =>
  decodeSettings(input).pipe(
    Effect.mapError(
      (cause) =>
        new FileIOError({
          message: `Invalid options: ${cause.message}`,
          filePath: path,
          operation: "read",
          cause,
        })
    )
  );

const decompressText = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: string,
  mode: Types.ExtractTag<ReadMode, "Decompress">
) {
  const codec = yield* CompressionService;
  const bytes = yield* fs.readFile(path);
  const decoded = yield* codec.decompress(bytes, mode.format);
  return new TextDecoder().decode(decoded);
});

const asWebStream = Effect.fnUntraced(function* (path: string, mode: ReadMode) {
  const bytes = yield* fileContents(path, mode).pipe(
    Effect.mapError(
      (cause) =>
        new FileIOError({
          message: cause.message,
          filePath: path,
          operation: "read",
          cause,
        })
    )
  );
  return yield* Stream.toReadableStreamEffect(bytes);
});

const mapPlatformError = (filePath: string, operation: "read" | "stat") =>
  Effect.mapError(
    (e: unknown) =>
      new FileIOError({
        message: Predicate.isError(e) ? e.message : String(e),
        filePath,
        operation,
        cause: e,
      })
  );

const exists = Effect.fn("FileReader.exists")(function* (path: string) {
  const validatedPath = yield* validatePath(path);
  const fs = yield* FileSystem.FileSystem;
  const pathExists = yield* fs.exists(validatedPath);
  if (!pathExists) return false;
  const info = yield* fs.stat(validatedPath);
  return info.type === "File";
});

const getSize = Effect.fn("FileReader.getSize")(function* (path: string) {
  const validatedPath = yield* validatePath(path);
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.stat(validatedPath);
  return Number(info.size);
});

const getMetadata = Effect.fn("FileReader.getMetadata")(function* (path: string) {
  const validatedPath = yield* validatePath(path);
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.stat(validatedPath);
  return {
    path: validatedPath,
    size: Number(info.size),
    lastModified: new Date(Number(info.mtime)),
    readable: true,
    writable: false,
    extension: validatedPath.substring(validatedPath.lastIndexOf(".")),
  } satisfies FileMetadata;
});

const readToString = Effect.fn("FileReader.readToString")(function* (
  path: string,
  options: FileReaderOptions
) {
  const validatedPath = yield* validatePath(path);
  const settings = yield* readSettings(validatedPath, options);

  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.stat(validatedPath);
  if (Number(info.size) > settings.maxFileSize) {
    return yield* new FileIOError({
      message: `File too large: ${info.size} bytes exceeds limit of ${settings.maxFileSize} bytes`,
      filePath: validatedPath,
      operation: "read",
    });
  }

  const mode = selectMode(validatedPath, settings);
  return yield* ReadMode.match(mode, {
    Raw: () => fs.readFileString(validatedPath),
    Decompress: (compressed) => decompressText(fs, validatedPath, compressed),
  });
});

const readByteRange = Effect.fn("FileReader.readByteRange")(function* (
  path: string,
  start: number,
  end: number
) {
  const validatedPath = yield* validatePath(path);

  if (start < 0 || end < 0) {
    return yield* new FileIOError({
      message: "Byte range must be non-negative",
      filePath: validatedPath,
      operation: "read",
    });
  }
  if (start >= end) {
    return yield* new FileIOError({
      message: "Start byte must be less than end byte",
      filePath: validatedPath,
      operation: "read",
    });
  }

  const compressionFormat = CompressionDetector.fromExtension(validatedPath);
  const fs = yield* FileSystem.FileSystem;

  let data: Uint8Array;
  if (compressionFormat === "none") {
    data = yield* fs.readFile(validatedPath);
  } else {
    const compressionService = yield* CompressionService;
    const compressedBytes = yield* fs.readFile(validatedPath);
    data = yield* compressionService.decompress(compressedBytes, compressionFormat);
  }

  if (start >= data.length || end > data.length) {
    return yield* new FileIOError({
      message: `Byte range [${start}, ${end}) exceeds file size ${data.length}`,
      filePath: validatedPath,
      operation: "read",
    });
  }

  return data.slice(start, end);
});

const createStream = Effect.fn("FileReader.createStream")(function* (
  path: string,
  options: FileReaderOptions
) {
  const validatedPath = yield* validatePath(path);
  const settings = yield* readSettings(validatedPath, options);
  const fs = yield* FileSystem.FileSystem;

  const pathExists = yield* fs.exists(validatedPath);
  if (!pathExists) {
    return yield* new FileIOError({
      message: `File not found: ${validatedPath}`,
      filePath: validatedPath,
      operation: "read",
    });
  }

  const info = yield* fs.stat(validatedPath);
  if (Number(info.size) > settings.maxFileSize) {
    return yield* new FileIOError({
      message: `File size ${info.size} exceeds maximum ${settings.maxFileSize}`,
      filePath: validatedPath,
      operation: "read",
    });
  }

  const mode = selectMode(validatedPath, settings);
  return yield* asWebStream(validatedPath, mode);
});

// ---------------------------------------------------------------------------
// Effect API (primary) — compose into pipelines without spawning runtimes
// ---------------------------------------------------------------------------

export { exists, getSize, getMetadata, readToString, readByteRange, createStream };
export { mapPlatformError, validatePath };

// ---------------------------------------------------------------------------
// Promise API — for non-Effect callers. The unsuffixed aliases preserve
// backwards compatibility with existing consumers; the suffixed variants
// make the async nature explicit at the call site.
// ---------------------------------------------------------------------------

/** Check if a file exists and is accessible. */
const existsPromise = (path: string, runOptions?: Effect.RunOptions): Promise<boolean> =>
  Effect.runPromise(
    exists(path).pipe(mapPlatformError(path, "stat"), Effect.provide(PlatformLayer)),
    runOptions
  );

/** Get file size in bytes. */
const getSizePromise = (path: string, runOptions?: Effect.RunOptions): Promise<number> =>
  Effect.runPromise(
    getSize(path).pipe(mapPlatformError(path, "stat"), Effect.provide(PlatformLayer)),
    runOptions
  );

/** Get comprehensive file metadata. */
const getMetadataPromise = (path: string, runOptions?: Effect.RunOptions): Promise<FileMetadata> =>
  Effect.runPromise(
    getMetadata(path).pipe(mapPlatformError(path, "stat"), Effect.provide(PlatformLayer)),
    runOptions
  );

/**
 * Read entire file to string. Automatically decompresses gzip/zstd
 * files based on extension. Pass { signal } in runOptions for cancellation.
 */
const readToStringPromise = (
  path: string,
  options: FileReaderOptions = {},
  runOptions?: Effect.RunOptions
): Promise<string> =>
  Effect.runPromise(
    readToString(path, options).pipe(mapPlatformError(path, "read"), Effect.provide(IOLayer)),
    runOptions
  );

/** Read a specific byte range from a file. */
const readByteRangePromise = (
  path: string,
  start: number,
  end: number,
  runOptions?: Effect.RunOptions
): Promise<Uint8Array> =>
  Effect.runPromise(
    readByteRange(path, start, end).pipe(mapPlatformError(path, "read"), Effect.provide(IOLayer)),
    runOptions
  );

/**
 * Read in 64 KiB raw chunks with optional decompression. Consume or cancel the
 * returned stream; the run signal only governs its construction.
 */
const createStreamPromise = (
  path: string,
  options: FileReaderOptions = {},
  runOptions?: Effect.RunOptions
): Promise<ReadableStream<Uint8Array>> =>
  Effect.runPromise(
    createStream(path, options).pipe(mapPlatformError(path, "read"), Effect.provide(PlatformLayer)),
    runOptions
  );

export {
  existsPromise,
  getSizePromise,
  getMetadataPromise,
  readToStringPromise,
  readByteRangePromise,
  createStreamPromise,
};
