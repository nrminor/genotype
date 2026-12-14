import { Context, Effect, Schema, Stream } from "effect";
import { expect, expectTypeOf, test } from "vitest";
import {
  BackendError,
  BackendIOError,
  BackendService,
  BackendUnavailableError,
  BatchLimits,
  FastqWriteOptions,
} from "@genotype-ts/core/backend/common";
import * as service from "@genotype-ts/core/backend/service";
import {
  TransformOp,
  type TransformResult,
  type ClassifyResult,
} from "@genotype-ts/core/backend/kernel-types";
import type { FastqBatch } from "@genotype-ts/core/backend/types";
import {
  BackendBoundaryError,
  BackendError as InternalBackendError,
  BackendInvalidArgumentError,
  BackendInvalidOffsetsError,
  backendError,
  finishError,
  decodeEncodedBytesReply,
} from "@genotype-ts/core/internal/backend-errors";

class BindingException extends Error {
  constructor(readonly genotypeFailure: unknown) {
    super("outer exception message");
  }
}

test("classifies offsets using the binding payload and retains the exception", () => {
  const cause = new BindingException({
    version: 1,
    code: "InvalidOffsets",
    message: "terminal offset exceeds data length",
  });
  const error = backendError(cause);
  expectTypeOf(error).toEqualTypeOf<BackendError>();
  expect(error).toBeInstanceOf(BackendInvalidOffsetsError);
  expect(error).toMatchObject({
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
  const error = backendError(cause);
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
    const error = finishError(cause);
    expect(error).toBeInstanceOf(BackendIOError);
    expect(error).toMatchObject({
      stage: "finish",
      message: "full diagnostic",
      diagnostics: details,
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
  const error = backendError(cause);

  expect(error).toBeInstanceOf(BackendBoundaryError);
  expect(error).toMatchObject({ reason: "InvalidFailurePayload" });
  expect(error.cause).toBe(cause);
});

test.each([undefined, null, "InvalidOffsets", new Error("InvalidArgument"), {}])(
  "treats absent metadata as unrecognized even when the message resembles a code: %s",
  (cause) => {
    const error = backendError(cause);
    expect(error).toMatchObject({ reason: "UnrecognizedFailure" });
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
    const error = backendError(cause);
    expect(error).toMatchObject({ reason: "InvalidFailurePayload" });
    expect(error.cause).toBe(cause);
  }
});

test("passes strict Schema instances through without relabeling them", () => {
  const fields = { message: "original message" };
  const cause = new Error("original cause");
  const strictErrors: BackendError[] = [
    new BackendUnavailableError(fields),
    new BackendInvalidOffsetsError({ ...fields, cause }),
    new BackendInvalidArgumentError({ ...fields, cause }),
    new BackendIOError({
      ...fields,
      cause,
      diagnostics: { context: "reading", kind: "NotFound", rawOsCode: 2, sources: ["missing"] },
    }),
    new BackendBoundaryError({ cause, reason: "InvalidReply" }),
  ];

  for (const error of strictErrors) {
    expect(backendError(error)).toBe(error);
  }
});

test("uses a single set of error constructors across backend exports", () => {
  expect(service).not.toHaveProperty("BackendValidationError");
  expect(service.BackendError).toBe(InternalBackendError);
  expect(service.BackendService).toBe(BackendService);
  expect(service.BackendUnavailableError).toBe(BackendUnavailableError);
  expect(service.BackendIOError).toBe(BackendIOError);
});

test("returns valid byte replies by identity", () => {
  const replies = [new Uint8Array([1, 2]), new Uint8Array(), Buffer.from([3])];
  for (const reply of replies) {
    const decoded = decodeEncodedBytesReply(reply);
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
    const decoded = decodeEncodedBytesReply(reply);
    const error = Effect.runSync(Effect.flip(decoded));
    expect(error).toBeInstanceOf(BackendBoundaryError);
    expect(error).toMatchObject({ stage: "finish", reason: "InvalidReply" });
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
    const classify = backend.classifyBatch(bytes, offsets);

    expectTypeOf(write).toEqualTypeOf<Effect.Effect<void, string | BackendError, Source>>();
    expectTypeOf(encode).toEqualTypeOf<Effect.Effect<Uint8Array, string | BackendError, Source>>();
    expectTypeOf(readPath).toEqualTypeOf<Stream.Stream<FastqBatch, BackendError>>();
    expectTypeOf(readBytes).toEqualTypeOf<Stream.Stream<FastqBatch, BackendError>>();
    expectTypeOf(transform).toEqualTypeOf<Effect.Effect<TransformResult, BackendError>>();
    expectTypeOf(classify).toEqualTypeOf<Effect.Effect<ClassifyResult, BackendError>>();

    const operations: ReadonlyArray<Effect.Effect<unknown, string | BackendError, Source>> = [
      write,
      encode,
      Stream.runDrain(readPath),
      Stream.runDrain(readBytes),
      transform,
      classify,
    ];
    for (const run of operations) {
      const error = yield* Effect.flip(run);
      expect(error).toBeInstanceOf(BackendUnavailableError);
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
