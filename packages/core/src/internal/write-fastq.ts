import { Cause, Effect, Result, Schema, Stream } from "effect";
import type { PlatformError } from "effect/PlatformError";
import type { FileSystem } from "effect/FileSystem";
import type { CompressionError, CompressionService } from "../compression/service";
import type { AbstractSequence, QualityScoreBearing } from "../types";
import { BackendService, type BackendError } from "../backend/common";
import { DefaultQuality, outputRecord, formatFastqText } from "./fastq-record";
import { defaultBatchLimits, packFastqBatchStream } from "./fastq-packing";
import { utf8 } from "./io/text";
import { writeChunks } from "./io/files";

const compress = Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false)));
const Compression = Schema.Struct({ compress });
export type Compression = typeof Compression.Encoded;
export const decodeCompression = Schema.decodeResult(Compression, { onExcessProperty: "error" });

const FileOptions = Schema.Struct({
  defaultQuality: Schema.optionalKey(DefaultQuality),
  compress,
});
const Options = Schema.Struct({ defaultQuality: Schema.optionalKey(DefaultQuality) });
const decodeFile = Schema.decodeEffect(FileOptions, { onExcessProperty: "error" });
const decodeOptions = Schema.decodeEffect(Options, { onExcessProperty: "error" });
export type FileOptions = typeof FileOptions.Encoded;
export type Options = typeof Options.Encoded;
type Scored = AbstractSequence & QualityScoreBearing;
type WithDefault = Required<Options>;

type FileSink<A> = <E, R>(
  source: Stream.Stream<A, E, R>
) => Effect.Effect<void, E | BackendError | Schema.SchemaError, R | BackendService>;

const writeBatches = Effect.fn("Fastq.writeFile")(function* <E, R>(
  records: Stream.Stream<AbstractSequence, E, R>,
  path: string,
  options: FileOptions
) {
  const selected = yield* decodeFile(options);
  const backend = yield* BackendService;
  const batches = packFastqBatchStream(records, defaultBatchLimits, selected.defaultQuality);
  yield* backend.writeFastqBatches(batches, path, { compress: selected.compress });
});

/** Write engine batches to a file. Set compress for gzip, regardless of extension. */
export function writeFile(
  path: string,
  options: FileOptions & WithDefault
): FileSink<AbstractSequence>;
export function writeFile(path: string, options?: FileOptions): FileSink<Scored>;
export function writeFile(path: string, options: FileOptions = {}): FileSink<AbstractSequence> {
  return (records) => writeBatches(records, path, options);
}

type Encode<A> = <E, R>(
  source: Stream.Stream<A, E, R>
) => Effect.Effect<Uint8Array, E | BackendError | Schema.SchemaError, R | BackendService>;

const encodeBatches = Effect.fn("Fastq.toBytes")(function* <E, R>(
  records: Stream.Stream<AbstractSequence, E, R>,
  options: FileOptions
) {
  const selected = yield* decodeFile(options);
  const backend = yield* BackendService;
  const batches = packFastqBatchStream(records, defaultBatchLimits, selected.defaultQuality);
  return yield* backend.encodeFastqBatches(batches, { compress: selected.compress });
});

/** Collect all encoded output in memory. Gzip is opt-in. */
export function toBytes(options: FileOptions & WithDefault): Encode<AbstractSequence>;
export function toBytes(options?: FileOptions): Encode<Scored>;
export function toBytes(options: FileOptions = {}): Encode<AbstractSequence> {
  return (records) => encodeBatches(records, options);
}

type FsSink<A> = <E, R>(
  records: Stream.Stream<A, E, R>
) => Effect.Effect<
  void,
  E | Schema.SchemaError | PlatformError | Cause.UnknownError | CompressionError,
  R | FileSystem | CompressionService
>;

const writeText = Effect.fn("Fastq.writeToFileSystem")(function* <E, R>(
  records: Stream.Stream<AbstractSequence, E, R>,
  path: string,
  options: Options,
  defaultQuality: string | undefined
) {
  const selected = yield* decodeOptions(options);
  const pattern = selected.defaultQuality ?? defaultQuality;
  const bytes = utf8(records, (record) =>
    Result.map(outputRecord(record, pattern), formatFastqText)
  );
  yield* writeChunks(path, bytes);
});

/** Stream plain, gzip or Zstd output by extension. Only unscored inputs need a default. */
export function writeToFileSystem(
  path: string,
  options: Options & WithDefault
): FsSink<AbstractSequence>;
export function writeToFileSystem(path: string, options?: Options): FsSink<Scored>;
export function writeToFileSystem(path: string, options: Options = {}): FsSink<AbstractSequence> {
  return fileSystemSink(path, options, undefined);
}

export function fileSystemSink(
  path: string,
  options: Options,
  defaultQuality: string | undefined
): FsSink<AbstractSequence> {
  return (records) => writeText(records, path, options, defaultQuality);
}
