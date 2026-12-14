import { Effect, identity, Predicate, Result, Schema, Stream } from "effect";
import { BatchLimits, FastqWriteOptions } from "../backend/common";
import type { TransformResult } from "../backend/kernel-types";
import type { FastqBatch } from "../backend/types";
import {
  BackendBoundaryError,
  BackendInvalidArgumentError,
  BackendInvalidOffsetsError,
  BindingBytes,
  classifyBindingFailure,
} from "./backend-errors";
import { FastqData, FastqLayout, PackedFastq, offsetIssue } from "./fastq-batch";

/** Only a single synchronous binding call crosses this exception boundary. */
export function callBinding<A>(method: string, invoke: () => A, valid?: (reply: A) => boolean) {
  const call = Effect.try({ try: invoke, catch: identity }).pipe(
    Effect.catch((cause) => classifyBindingFailure(method, cause))
  );
  if (!valid) return call;
  const check = (raw: A) => {
    const reject = () => invalidReply(method, raw);
    return Effect.try({ try: () => valid(raw), catch: reject }).pipe(
      Effect.flatMap((ok) => (ok ? Effect.succeed(raw) : Effect.fail(reject())))
    );
  };
  return call.pipe(Effect.flatMap(check));
}

function invalidArgument(method: string, cause: unknown) {
  const message = Predicate.isError(cause) ? cause.message : "Invalid argument";
  return new BackendInvalidArgumentError({ method, message, cause });
}

function argument<A>(schema: Schema.Decoder<A>) {
  const decode = Schema.decodeUnknownSync(schema);
  return (method: string, value: unknown) =>
    Effect.try({ try: () => decode(value), catch: (cause) => invalidArgument(method, cause) });
}

export const readLimits = argument(BatchLimits);
export const writeOptions = argument(FastqWriteOptions);
export const inputBytes = argument(BindingBytes);
export const filePath = argument(Schema.String);

const decodeBatch = Schema.decodeUnknownResult(PackedFastq);
const validData = Schema.is(FastqData);
const validLayout = Schema.is(FastqLayout);

function writeBatchInput(batch: FastqBatch) {
  const method = "writeBatch";
  const inspect = (): Result.Result<
    FastqBatch,
    BackendInvalidArgumentError | BackendInvalidOffsetsError
  > => {
    const decoded = decodeBatch(batch);
    if (Result.isSuccess(decoded)) return Result.succeed(decoded.success);
    const cause = decoded.failure;
    if (!validData(batch) || validLayout(batch)) return Result.fail(invalidArgument(method, cause));
    return Result.fail(new BackendInvalidOffsetsError({ method, message: cause.message, cause }));
  };
  return Effect.try({ try: inspect, catch: (cause) => invalidArgument(method, cause) }).pipe(
    Effect.flatMap(Effect.fromResult)
  );
}

export function writeBatches<E, R>(
  batches: Stream.Stream<FastqBatch, E, R>,
  send: (batch: FastqBatch) => void
) {
  const write = Effect.fnUntraced(function* (batch: FastqBatch) {
    const checked = yield* writeBatchInput(batch);
    yield* callBinding("writeBatch", () => send(checked), Predicate.isUndefined);
  });
  return Stream.runForEach(batches, write);
}

function invalidReply(method: string, cause: unknown) {
  return new BackendBoundaryError({ method, reason: "InvalidReply", cause });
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
  const reject = () => invalidReply("readBatch", raw);
  return Effect.try({ try: decode, catch: reject }).pipe(
    Effect.flatMap((batch) => (batch ? Effect.succeed(batch) : Effect.fail(reject())))
  );
}

const isOffsets = Schema.is(Schema.instanceOf(Uint32Array));
const isBytes = Schema.is(BindingBytes);

export const checkTransform = Effect.fnUntraced(function* (data: Uint8Array, offsets: Uint32Array) {
  const method = "transformBatch";
  yield* inputBytes(method, data);
  const reject = () =>
    new BackendInvalidOffsetsError({
      method,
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
  const reject = () => invalidReply("transformBatch", raw);
  return Effect.try({ try: decode, catch: reject }).pipe(
    Effect.flatMap((value) => (value ? Effect.succeed(value) : Effect.fail(reject())))
  );
}
