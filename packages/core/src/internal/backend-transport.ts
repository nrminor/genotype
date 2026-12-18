import { Effect, Predicate, Result, Schema, Stream } from "effect";
import { BatchLimits, FastqWriteOptions } from "../backend/common";
import type { TransformResult } from "../backend/kernel-types";
import type { FastqBatch } from "../backend/types";
import {
  BackendInvalidArgumentError,
  BackendInvalidOffsetsError,
  BindingBytes,
  invalidReply,
  type Stage,
  writeError,
} from "./backend-errors";
import { FastqData, FastqLayout, PackedFastq, offsetIssue } from "./fastq-batch";
import { PairedReadMergeOptions, TranslateBatchOptions } from "./kernel-options";

/** Inspect a successful reply separately from the exception that a binding can throw. */
export function checkReply<A>(raw: A, valid: (reply: A) => boolean, stage?: Stage) {
  const reject = () => invalidReply(raw, stage);
  return Effect.try({ try: () => valid(raw), catch: reject }).pipe(
    Effect.flatMap((ok) => (ok ? Effect.succeed(raw) : Effect.fail(reject())))
  );
}

function invalidArgument(cause: unknown, stage?: Stage, message = "Invalid argument") {
  return new BackendInvalidArgumentError({ stage, message, cause });
}

function argument<A>(schema: Schema.Decoder<A>, stage?: Stage) {
  const decode = Schema.decodeUnknownEffect(schema);
  return (value: unknown) =>
    Effect.suspend(() => decode(value)).pipe(
      Effect.mapError((issue) => invalidArgument(issue, stage, issue.message)),
      // An accessor on foreign input can throw before Schema produces an issue.
      Effect.catchDefect((cause) => Effect.fail(invalidArgument(cause, stage)))
    );
}

export const readLimits = argument(BatchLimits, "open");
export const writeOptions = argument(FastqWriteOptions, "open");
export const inputBytes = argument(BindingBytes, "open");
export const filePath = argument(Schema.String, "open");
export const translateOptions = argument(TranslateBatchOptions);
export const mergeOptions = argument(PairedReadMergeOptions);
const transformInput = argument(BindingBytes);

const decodeBatch = Schema.decodeUnknownResult(PackedFastq);
const validData = Schema.is(FastqData);
const validLayout = Schema.is(FastqLayout);

function writeBatchInput(batch: FastqBatch) {
  const inspect = (): Result.Result<
    FastqBatch,
    BackendInvalidArgumentError | BackendInvalidOffsetsError
  > => {
    const decoded = decodeBatch(batch);
    if (Result.isSuccess(decoded)) return Result.succeed(decoded.success);
    const cause = decoded.failure;
    if (!validData(batch) || validLayout(batch))
      return Result.fail(invalidArgument(cause, "write", cause.message));
    return Result.fail(
      new BackendInvalidOffsetsError({ stage: "write", message: cause.message, cause })
    );
  };
  return Effect.try({ try: inspect, catch: (cause) => invalidArgument(cause, "write") }).pipe(
    Effect.flatMap(Effect.fromResult)
  );
}

export function writeBatches<E, R>(
  batches: Stream.Stream<FastqBatch, E, R>,
  send: (batch: FastqBatch) => void
) {
  const write = Effect.fnUntraced(function* (batch: FastqBatch) {
    const checked = yield* writeBatchInput(batch);
    const reply = yield* Effect.try({ try: () => send(checked), catch: writeError });
    yield* checkReply(reply, Predicate.isUndefined, "write");
  });
  return Stream.runForEach(batches, write);
}

const decodeReaderBatch = Schema.decodeUnknownSync(PackedFastq);

export function readerReply(raw: unknown, extract: () => FastqBatch, limits: BatchLimits) {
  const decode = () => {
    const batch = decodeReaderBatch(extract());
    const { count, nameData, descriptionData, sequenceData, qualityData } = batch;
    const dataBytes =
      nameData.length + descriptionData.length + sequenceData.length + qualityData.length;
    const size = dataBytes + 4 * (count + 1) * Uint32Array.BYTES_PER_ELEMENT;
    if (count === 0 || count > limits.maxRecords || (count > 1 && size > limits.targetBytes)) {
      return undefined;
    }
    return batch;
  };
  const reject = () => invalidReply(raw, "read");
  return Effect.try({ try: decode, catch: reject }).pipe(
    Effect.flatMap((batch) => (batch ? Effect.succeed(batch) : Effect.fail(reject())))
  );
}

const isOffsets = Schema.is(Schema.instanceOf(Uint32Array));
const isBytes = Schema.is(BindingBytes);

export const checkTransform = Effect.fnUntraced(function* (data: Uint8Array, offsets: Uint32Array) {
  yield* transformInput(data);
  const reject = () =>
    new BackendInvalidOffsetsError({
      message: "Expected contiguous offsets spanning the input",
      cause: offsets,
    });
  const check = () =>
    isOffsets(offsets) && !offsetIssue(offsets, data.length, offsets.length - 1, "offsets");
  const valid = yield* Effect.try({ try: check, catch: reject });
  if (!valid) return yield* reject();
});

export function transformReply(
  raw: unknown,
  extract: () => TransformResult,
  expected: Uint32Array
) {
  const decode = () => {
    const { data, offsets } = extract();
    if (!isBytes(data) || data.length !== expected[expected.length - 1]) return;
    if (!isOffsets(offsets) || offsets.length !== expected.length) return;
    return offsets.every((offset, i) => offset === expected[i]) ? { data, offsets } : undefined;
  };
  const reject = () => invalidReply(raw);
  return Effect.try({ try: decode, catch: reject }).pipe(
    Effect.flatMap((value) => (value ? Effect.succeed(value) : Effect.fail(reject())))
  );
}
