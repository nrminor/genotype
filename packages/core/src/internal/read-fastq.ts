import { type Cause, Effect, Schema, SchemaIssue, Stream } from "effect";
import { QualityEncodingSchema, type FastqSequence } from "./fastq-record";
import { fastqRecordsFromFile, fastqRecordsFromBytes } from "./fastq-reading";
import type { BackendService, BackendError } from "../backend/common";

const ReadOptions = Schema.Struct({
  qualityEncoding: Schema.Union([QualityEncodingSchema, Schema.Literal("auto")]).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("auto" as const))
  ),
});
export type ReadOptions = typeof ReadOptions.Encoded;
const readOptions = Schema.decodeEffect(ReadOptions, { onExcessProperty: "error" });
const decode = (options: ReadOptions) => Effect.suspend(() => readOptions(options));
type Reads = Stream.Stream<FastqSequence, BackendError | Schema.SchemaError, BackendService>;

/** Lazily open an engine file reader for each traversal. */
export function readFile(path: string, options: ReadOptions = {}): Reads {
  return Stream.unwrap(
    Effect.map(decode(options), (o) => fastqRecordsFromFile(path, o.qualityEncoding))
  );
}

export function readBytes(input: Uint8Array, options: ReadOptions = {}): Reads {
  return Stream.unwrap(
    Effect.map(decode(options), (o) => fastqRecordsFromBytes(input, o.qualityEncoding))
  );
}

export function readString(input: string, options: ReadOptions = {}): Reads {
  return Stream.suspend(() => {
    const malformed = input.search(/[\uD800-\uDFFF]/u);
    if (malformed !== -1) {
      const issue = new SchemaIssue.InvalidValue({
        message: "Text contains an unpaired UTF-16 surrogate",
      });
      const at = new SchemaIssue.Pointer(["input", malformed], issue);
      return Stream.fail(new Schema.SchemaError(at));
    }
    return readBytes(new TextEncoder().encode(input), options);
  });
}

const releaseReader = (reader: ReadableStreamDefaultReader<Uint8Array>) =>
  Effect.sync(() => reader.releaseLock());
const collectBytes = Effect.fnUntraced(function* (input: ReadableStream<Uint8Array>) {
  const reader = yield* Effect.acquireRelease(
    Effect.try(() => input.getReader()),
    releaseReader
  );
  const next = Effect.tryPromise(() => reader.read());
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const item = yield* next;
    if (item.done) break;
    chunks.push(item.value);
    size += item.value.length;
  }
  return yield* Effect.try(() => {
    const result = new Uint8Array(size);
    let at = 0;
    for (const chunk of chunks) {
      result.set(chunk, at);
      at += chunk.length;
    }
    return result;
  });
});

const webRecords = Effect.fnUntraced(function* (
  input: ReadableStream<Uint8Array>,
  options: ReadOptions
) {
  const selected = yield* decode(options);
  const bytes = yield* Effect.scoped(collectBytes(input));
  return fastqRecordsFromBytes(bytes, selected.qualityEncoding);
});

/** Collect a single Web stream and release its reader before parsing the bytes. */
export function readStream(
  input: ReadableStream<Uint8Array>,
  options: ReadOptions = {}
): Stream.Stream<
  FastqSequence,
  BackendError | Schema.SchemaError | Cause.UnknownError,
  BackendService
> {
  return Stream.unwrap(webRecords(input, options));
}
