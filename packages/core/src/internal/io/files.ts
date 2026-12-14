import { Cause, Channel, Effect, Option, Predicate, Schema, Stream, type Types } from "effect";
import type { PlatformError } from "effect/PlatformError";
import { CompressionError } from "@genotype-ts/core/errors";
import {
  CompressionDetector,
  CompressionService,
  createDecompressor,
} from "@genotype-ts/core/compression";
import type { WriteOptions } from "@genotype-ts/core/types";
import * as Bytes from "./bytes";
import { DecompressorOptionsSchema, type ReaderSettings } from "./options";
import { batchUtf8 } from "./text";

export const ReadMode = Schema.TaggedUnion({
  Raw: {},
  Decompress: {
    format: Schema.Literals(["gzip", "zstd"]),
    options: DecompressorOptionsSchema,
  },
});
export type ReadMode = typeof ReadMode.Type;

export function selectMode(path: string, settings: ReaderSettings): ReadMode {
  if (!settings.autoDecompress) return ReadMode.cases.Raw.make({});
  const selected = settings.compressionFormat;
  const format = selected === "none" ? CompressionDetector.fromExtension(path) : selected;
  if (format === "none") return ReadMode.cases.Raw.make({});

  return ReadMode.cases.Decompress.make({
    format,
    options: settings.decompressionOptions,
  });
}

const decompress = Effect.fnUntraced(function* (
  path: string,
  { format, options }: Types.ExtractTag<ReadMode, "Decompress">
) {
  const transform = yield* Effect.try({
    try: () => createDecompressor(format).createStream(options),
    catch: (cause) => CompressionError.fromSystemError(format, "stream", cause),
  });
  const decode = Channel.fromTransformStream<
    PlatformError,
    Uint8Array,
    Uint8Array,
    CompressionError
  >({
    evaluate: () => transform,
    onError: (cause) => CompressionError.fromSystemError(format, "stream", cause),
  });

  return Bytes.readBytes(path).pipe(Stream.pipeThroughChannel(decode));
});

export function fileContents(path: string, mode: ReadMode) {
  return ReadMode.match(mode, {
    Raw: () => Effect.succeed(Bytes.readBytes(path)),
    Decompress: (settings) => decompress(path, settings),
  });
}

const outputFormat = (path: string, options: WriteOptions) => {
  if (options.autoCompress === false) return "none";
  const format = options.compressionFormat ?? "none";
  return format === "none" ? CompressionDetector.fromExtension(path) : format;
};

const prepareOutput = Effect.fnUntraced(function* (path: string, options: WriteOptions) {
  const format = yield* Effect.try(() => outputFormat(path, options));
  if (format === "none") return Option.none();

  const codec = yield* CompressionService;
  const level = options.compressionLevel ?? 6;
  return Option.some((bytes: Uint8Array) => codec.compress(bytes, format, level));
});

/**
 * Truncate on open and finish writing each pull before pulling again.
 * A pull may contain several chunks. Keep their storage stable until consumed.
 * Failure can leave partial output. An empty stream writes no compression frame.
 *
 * @example
 * ```ts
 * import { Effect, Stream } from "effect";
 * import { writeChunks } from "@genotype-ts/core/io/file-writer";
 * import { IOLayer } from "@genotype-ts/core/io/layers";
 *
 * const bytes = Stream.make(new TextEncoder().encode("row\n"));
 * await Effect.runPromise(writeChunks("rows.gz", bytes).pipe(Effect.provide(IOLayer)));
 * ```
 */
export const writeChunks = Effect.fn("FileWriter.writeChunks")(function* <E, R>(
  path: string,
  source: Stream.Stream<Uint8Array, E, R>,
  options: WriteOptions = {}
) {
  const compress = yield* prepareOutput(path, options);
  const output = Option.isSome(compress) ? source.pipe(Stream.mapEffect(compress.value)) : source;

  yield* Bytes.writeBytes(path, output);
});

export const writeValue = Effect.fnUntraced(function* (
  path: string,
  content: Uint8Array,
  options: WriteOptions = {}
) {
  const compress = yield* prepareOutput(path, options);
  const output = Option.isSome(compress) ? yield* compress.value(content) : content;
  yield* Bytes.writeBytes(path, Stream.make(output));
});

const textBatches = Effect.fnUntraced(function* (source: AsyncIterable<string>) {
  const stop = new AbortController();
  const acquire = Effect.sync(() => batchUtf8(source, stop.signal));
  const releaseBatches = (batches: AsyncGenerator<Uint8Array>) =>
    Effect.promise(() => {
      // A pending next() can resume before the queued return() reaches the generator.
      stop.abort();
      return batches.return(undefined);
    });

  const batches = yield* Effect.acquireRelease(acquire, releaseBatches);
  const next = Effect.tryPromise({
    try: () => batches.next(),
    catch: (cause) => (Predicate.isError(cause) ? cause : new Cause.UnknownError(cause)),
  });

  const pull = next.pipe(
    Effect.flatMap((item) => (item.done ? Cause.done() : Effect.succeed(item.value)))
  );
  return Stream.fromEffectRepeat(pull);
});

/**
 * Encode each string independently and write batches of at most 64 KiB.
 * As with writeChunks, opening truncates the file and failures can leave partial output.
 * Interruption waits for outstanding I/O and iterator cleanup, potentially indefinitely.
 */
export const writeText = (path: string, source: AsyncIterable<string>, options?: WriteOptions) => {
  const batches = Stream.unwrap(textBatches(source));
  return writeChunks(path, batches, options);
};
