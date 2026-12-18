import { Cause, Context, Effect, FileSystem, Schema, Scope, Stream } from "effect";
import type { PlatformError } from "effect/PlatformError";
import type { CompressionError, CompressionService } from "@genotype-ts/core/compression/service";
import { writeChunks, writeText } from "@genotype-ts/core/io/file-writer";
import { createStream } from "@genotype-ts/core/io/file-reader";
import { IOLayer } from "@genotype-ts/core/io/layers";
import {
  FileReaderOptionsSchema,
  DecompressorOptionsSchema,
  type FileReaderOptions,
  type DecompressorOptions,
} from "@genotype-ts/core/types";
// @ts-expect-error The queued handle is retired.
import type { FileWriteHandle } from "@genotype-ts/core/io/file-writer";
// @ts-expect-error Opening a writable handle is no longer public.
import { openForWriting } from "@genotype-ts/core/io/file-writer";
// @ts-expect-error Raw transport is private.
import { readBytes } from "@genotype-ts/core/internal/io/bytes";
// @ts-expect-error Resolved settings are private.
import type { ReaderSettings } from "@genotype-ts/core/types";
// @ts-expect-error Encoding belongs to the terminal.
import { batchUtf8 } from "@genotype-ts/core/io/file-writer";

class Dependency extends Context.Service<Dependency, { readonly id: string }>()("Dependency") {}
type Failure = { readonly upstream: string };
type IO = FileSystem.FileSystem | CompressionService;
type WriteFailure = PlatformError | CompressionError | Cause.UnknownError;

export function writeContract(
  input: Stream.Stream<Uint8Array, Failure, Dependency | Scope.Scope>,
  rows: AsyncIterable<string>
) {
  const program = writeChunks("rows.gz", input);
  const typed: Effect.Effect<void, WriteFailure | Failure, IO | Dependency | Scope.Scope> = program;
  // @ts-expect-error A source failure must survive.
  const lostError: Effect.Effect<void, WriteFailure, IO | Dependency | Scope.Scope> = program;
  // @ts-expect-error The caller's service must survive.
  const lostDependency: Effect.Effect<void, Failure | WriteFailure, IO | Scope.Scope> = program;
  // @ts-expect-error The terminal cannot own the caller's scope.
  const lostScope: Effect.Effect<void, Failure | WriteFailure, IO | Dependency> = program;

  const text = writeText("rows", rows);
  // @ts-expect-error A filesystem alone is not enough.
  const noCodec: Effect.Effect<void, Error | WriteFailure, FileSystem.FileSystem> = text;
  // @ts-expect-error Compression alone is not enough.
  const noFiles: Effect.Effect<void, Error | WriteFailure, CompressionService> = text;
  return Effect.runPromise(text.pipe(Effect.provide(IOLayer)));
}

export function readContract(input: FileReaderOptions) {
  const value = Schema.decodeUnknownSync(FileReaderOptionsSchema)(input);
  const encoding: "ascii" | "utf8" | "binary" = value.encoding;
  const limit: number = value.maxFileSize;
  const enabled: boolean = value.autoDecompress;
  const nested: DecompressorOptions = value.decompressionOptions;
  const valid = Schema.decodeUnknownSync(DecompressorOptionsSchema)(nested);
  // @ts-expect-error Settings have not been decoded.
  const unresolved: number = input.maxFileSize;
  // @ts-expect-error No retired field even via indexed access.
  type Retired = FileReaderOptions["bufferSize"];
  // @ts-expect-error Only the nested decompressor accepts a buffer size.
  createStream("input", { bufferSize: 1024 });
  createStream("input", { decompressionOptions: { bufferSize: 1024 } });
  // @ts-expect-error Effect schemas do not have the ArkType .assert method.
  FileReaderOptionsSchema.assert({});
  // @ts-expect-error The codec schema isn't callable either.
  DecompressorOptionsSchema({});
  return { encoding, limit, enabled, valid };
}
