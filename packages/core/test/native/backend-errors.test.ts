import { Context, Effect, Schema, Stream } from "effect";
import { expect, expectTypeOf, test } from "vitest";
import {
  BackendError,
  BackendIOError,
  BackendService,
  BackendUnavailableError,
  BackendValidationError,
  BatchLimits,
  FastqWriteOptions,
} from "@genotype-ts/core/backend/common";
import * as service from "@genotype-ts/core/backend/service";
import { TransformOp, type TransformResult } from "@genotype-ts/core/backend/kernel-types";
import type { FastqBatch, FastqReaderHandle } from "@genotype-ts/core/backend/types";
import {
  BackendBoundaryError,
  BackendError as InternalBackendError,
  BackendInvalidArgumentError,
  BackendInvalidOffsetsError,
  IODiagnostics,
  classifyBindingFailure,
  decodeEncodedBytesReply,
} from "@genotype-ts/core/internal/backend-errors";

class BindingException extends Error {
  constructor(readonly genotypeFailure: unknown) {
    super("outer exception message");
  }
}

const bindingError = (cause: unknown) =>
  Effect.runSync(Effect.flip(classifyBindingFailure("transformBatch", cause)));

test("classifies offsets using the binding payload and retains the exception", () => {
  const cause = new BindingException({
    version: 1,
    code: "InvalidOffsets",
    message: "terminal offset exceeds data length",
  });
  const failure = classifyBindingFailure("transformBatch", cause);
  expectTypeOf(failure).toEqualTypeOf<Effect.Effect<never, BackendError>>();

  const error = Effect.runSync(Effect.flip(failure));
  expect(error).toBeInstanceOf(BackendInvalidOffsetsError);
  expect(error).toMatchObject({
    method: "transformBatch",
    message: "terminal offset exceeds data length",
  });
  expect(error.cause).toBe(cause);
});

test("distinguishes invalid arguments from invalid offsets", () => {
  const cause = new BindingException({
    version: 1,
    code: "InvalidArgument",
    message: "invalid offsets",
  });
  const error = bindingError(cause);
  expect(error).toBeInstanceOf(BackendInvalidArgumentError);
  expect(error.message).toBe("invalid offsets");
  expect(error.cause).toBe(cause);
});

test.each([null, -2_147_483_648, 2_147_483_647])(
  "preserves reported I/O diagnostics with raw OS code %s",
  (rawOsCode) => {
    const details = {
      context: "finishing gzip",
      kind: "Uncategorized",
      rawOsCode,
      sources: ["outer", "leaf"],
    };
    const cause = new BindingException({
      version: 1,
      code: "Io",
      message: "full diagnostic",
      details,
    });
    const failure = classifyBindingFailure("finishFastqWriter", cause);
    const error = Effect.runSync(Effect.flip(failure));

    expect(error).toBeInstanceOf(BackendIOError);
    expect(error).toMatchObject({
      method: "finishFastqWriter",
      message: "full diagnostic",
      diagnostics: IODiagnostics.cases.Reported.make(details),
    });
    expect(error.cause).toBe(cause);
  }
);

test.each([
  undefined,
  null,
  "InvalidOffsets",
  { version: 2, code: "InvalidOffsets", message: "bad revision" },
  { version: 1, code: "Unknown", message: "unknown code" },
  { version: 1, code: "InvalidArgument", message: 10 },
  { version: 1, code: "Io", message: "missing details" },
  {
    version: 1,
    code: "Io",
    message: "missing raw OS code",
    details: { context: "writing", kind: "NotFound", sources: [] },
  },
  {
    version: 1,
    code: "Io",
    message: "out-of-range raw OS code",
    details: { context: "writing", kind: "NotFound", rawOsCode: 2_147_483_648, sources: [] },
  },
  {
    version: 1,
    code: "Io",
    message: "invalid source chain",
    details: { context: "writing", kind: "NotFound", rawOsCode: null, sources: [1] },
  },
])("rejects malformed metadata: %j", (payload) => {
  const cause = new BindingException(payload);
  const error = bindingError(cause);

  expect(error).toBeInstanceOf(BackendBoundaryError);
  expect(error).toMatchObject({ method: "transformBatch", reason: "InvalidFailurePayload" });
  expect(error.cause).toBe(cause);
});

test.each([undefined, null, "InvalidOffsets", new Error("InvalidArgument"), {}])(
  "treats absent metadata as unrecognized even when the message resembles a code: %s",
  (cause) => {
    const error = bindingError(cause);
    expect(error).toMatchObject({ method: "transformBatch", reason: "UnrecognizedFailure" });
    expect(error.cause).toBe(cause);
  }
);

function throwOnInspection(): never {
  throw new Error("inspection failed");
}

test("contains foreign access failures in the typed error channel", () => {
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();

  const failures = [
    new Proxy({}, { has: throwOnInspection }),
    new Proxy({ genotypeFailure: null }, { get: throwOnInspection }),
    revoked.proxy,
    {
      get genotypeFailure() {
        return throwOnInspection();
      },
    },
    new BindingException({
      get version() {
        return throwOnInspection();
      },
    }),
  ];

  for (const cause of failures) {
    const error = bindingError(cause);
    expect(error).toMatchObject({ method: "transformBatch", reason: "InvalidFailurePayload" });
    expect(error.cause).toBe(cause);
  }
});

test("passes strict Schema instances through without relabeling them", () => {
  const fields = { method: "original", message: "original message" };
  const cause = new Error("original cause");
  const strictErrors: BackendError[] = [
    new BackendUnavailableError(fields),
    new BackendInvalidOffsetsError({ ...fields, cause }),
    new BackendInvalidArgumentError({ ...fields, cause }),
    new BackendIOError({ ...fields, cause, diagnostics: IODiagnostics.cases.NotReported.make({}) }),
    new BackendBoundaryError({ method: fields.method, cause, reason: "InvalidReply" }),
  ];

  for (const error of strictErrors) {
    expect(bindingError(error)).toBe(error);
  }
});

test("leaves legacy validation outside the strict schema and preserves re-export identities", () => {
  const legacy = new BackendValidationError({ method: "legacy", message: "invalid input" });
  expect(Schema.is(BackendError)(legacy)).toBe(false);
  const error = bindingError(legacy);
  expect(error).toMatchObject({ reason: "UnrecognizedFailure" });
  expect(error.cause).toBe(legacy);

  expect(service.BackendError).toBe(InternalBackendError);
  expect(service.BackendService).toBe(BackendService);
  expect(service.BackendValidationError).toBe(BackendValidationError);
  expect(service.BackendUnavailableError).toBe(BackendUnavailableError);
  expect(service.BackendIOError).toBe(BackendIOError);
});

test("returns valid byte replies by identity", () => {
  const replies = [new Uint8Array([1, 2]), new Uint8Array(), Buffer.from([3])];
  for (const reply of replies) {
    const decoded = decodeEncodedBytesReply("finishFastqWriter", reply);
    expectTypeOf(decoded).toEqualTypeOf<Effect.Effect<Uint8Array, BackendBoundaryError>>();
    expect(Effect.runSync(decoded)).toBe(reply);
  }
});

test("rejects invalid byte replies and retains the original reply", () => {
  const revoked = Proxy.revocable(new Uint8Array(), {});
  revoked.revoke();

  const detached = new Uint8Array(1);
  structuredClone(detached.buffer, { transfer: [detached.buffer] });
  const proxy = new Proxy(new Uint8Array(1), {});
  const replies = [undefined, null, [1, 2], new Uint16Array([1]), revoked.proxy, detached, proxy];
  for (const reply of replies) {
    const decoded = decodeEncodedBytesReply("finishFastqWriter", reply);
    const error = Effect.runSync(Effect.flip(decoded));
    expect(error).toBeInstanceOf(BackendBoundaryError);
    expect(error).toMatchObject({ method: "finishFastqWriter", reason: "InvalidReply" });
    expect(error.cause).toBe(reply);
  }
});

test("validates the full checked numeric range and requires explicit writer configuration", () => {
  const isLimits = Schema.is(BatchLimits);
  expect(isLimits({ maxRecords: 0xffff_fffe, targetBytes: Number.MAX_SAFE_INTEGER })).toBe(true);
  expect(isLimits({ maxRecords: 0xffff_ffff, targetBytes: 1 })).toBe(false);
  expect(isLimits({ maxRecords: 1, targetBytes: Number.MAX_SAFE_INTEGER + 1 })).toBe(false);
  expect(isLimits({ maxRecords: 1.5, targetBytes: 1 })).toBe(false);
  expect(isLimits({ maxRecords: 1, targetBytes: 0 })).toBe(false);
  expect(isLimits({ maxRecords: 1, targetBytes: Infinity })).toBe(false);
  expect(Schema.is(FastqWriteOptions)({})).toBe(false);
});

test("the null backend fails before pulling either writer source", () => {
  class Source extends Context.Service<Source, { readonly label: string }>()("test/source") {}

  let pulled = false;
  const markPulled = () => {
    pulled = true;
  };
  const pull = Effect.gen(function* () {
    yield* Effect.sync(markPulled);
    const source = yield* Source;
    return yield* Effect.fail(source.label);
  });
  const batches: Stream.Stream<FastqBatch, string, Source> = Stream.fromEffect(pull);
  const bytes = new Uint8Array();
  const offsets = new Uint32Array([0]);
  const limits = BatchLimits.make({ maxRecords: 1, targetBytes: 1 });
  const options = FastqWriteOptions.make({ compress: false });

  const checkUnavailable = Effect.gen(function* () {
    const backend = yield* BackendService;
    const write = backend.writeFastqBatches(batches, "unused.fastq", options);
    const encode = backend.encodeFastqBatches(batches, options);
    const readPath = backend.readFastqBatches("unused.fastq", limits);
    const readBytes = backend.readFastqBatchesFromBytes(bytes, limits);
    const transform = backend.transformBatch(bytes, offsets, TransformOp.Reverse);
    const legacyRead = backend.createFastqReaderFromPath("unused.fastq");
    type LegacyError = BackendUnavailableError | BackendIOError | BackendValidationError;

    expectTypeOf(write).toEqualTypeOf<Effect.Effect<void, string | BackendError, Source>>();
    expectTypeOf(encode).toEqualTypeOf<Effect.Effect<Uint8Array, string | BackendError, Source>>();
    expectTypeOf(readPath).toEqualTypeOf<Stream.Stream<FastqBatch, BackendError>>();
    expectTypeOf(readBytes).toEqualTypeOf<Stream.Stream<FastqBatch, BackendError>>();
    expectTypeOf(transform).toEqualTypeOf<Effect.Effect<TransformResult, BackendError>>();
    expectTypeOf(legacyRead).toEqualTypeOf<Effect.Effect<FastqReaderHandle, LegacyError>>();
    expectTypeOf<BackendValidationError>().not.toExtend<BackendError>();

    const operations: ReadonlyArray<{
      method: string;
      run: Effect.Effect<unknown, string | BackendError, Source>;
    }> = [
      { method: "writeFastqBatches", run: write },
      { method: "encodeFastqBatches", run: encode },
      { method: "readFastqBatches", run: Stream.runDrain(readPath) },
      { method: "readFastqBatchesFromBytes", run: Stream.runDrain(readBytes) },
      { method: "transformBatch", run: transform },
    ];
    for (const { method, run } of operations) {
      const error = yield* Effect.flip(run);
      expect(error).toBeInstanceOf(BackendUnavailableError);
      expect(error).toMatchObject({ method });
    }
  });

  Effect.runSync(
    checkUnavailable.pipe(
      Effect.provide(BackendService.NullLayer),
      Effect.provideService(Source, { label: "source failure" })
    )
  );
  expect(pulled).toBe(false);
});
