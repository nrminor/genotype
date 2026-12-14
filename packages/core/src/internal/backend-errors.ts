import { Effect, Match, Predicate, Schema } from "effect";

const Stage = Schema.Literals(["open", "read", "write", "finish"]);
export type Stage = typeof Stage.Type;

const IODiagnostics = Schema.Struct({
  context: Schema.String,
  kind: Schema.String,
  rawOsCode: Schema.NullOr(Schema.Number.check(Schema.isInt32())),
  sources: Schema.Array(Schema.String),
});

const failure = {
  stage: Schema.optional(Stage),
  cause: Schema.Defect(),
};
const diagnostic = { ...failure, message: Schema.String };

/** The backend does not provide this capability. */
export class BackendUnavailableError extends Schema.TaggedError<BackendUnavailableError>()(
  "BackendUnavailableError",
  { message: Schema.String }
) {}

export class BackendInvalidOffsetsError extends Schema.TaggedError<BackendInvalidOffsetsError>()(
  "BackendInvalidOffsetsError",
  diagnostic
) {}

export class BackendInvalidArgumentError extends Schema.TaggedError<BackendInvalidArgumentError>()(
  "BackendInvalidArgumentError",
  diagnostic
) {}

export class BackendIOError extends Schema.TaggedError<BackendIOError>()("BackendIOError", {
  ...diagnostic,
  diagnostics: IODiagnostics,
}) {}

export class BackendBoundaryError extends Schema.TaggedError<BackendBoundaryError>()(
  "BackendBoundaryError",
  {
    ...failure,
    reason: Schema.Literals(["UnrecognizedFailure", "InvalidFailurePayload", "InvalidReply"]),
  }
) {}

export const BackendError = Schema.Union([
  BackendUnavailableError,
  BackendInvalidOffsetsError,
  BackendInvalidArgumentError,
  BackendIOError,
  BackendBoundaryError,
]);
export type BackendError = typeof BackendError.Type;

const wire = { version: Schema.Literal(1), message: Schema.String };
const BindingFailure = Schema.Union([
  Schema.Struct({ ...wire, code: Schema.Literal("InvalidOffsets") }),
  Schema.Struct({ ...wire, code: Schema.Literal("InvalidArgument") }),
  Schema.Struct({ ...wire, code: Schema.Literal("Io"), details: IODiagnostics }),
]);

const isBackendError = Schema.is(BackendError);
const decodeFailure = Schema.decodeUnknownSync(BindingFailure);

/** Effect.try catch handler. Only inspect the foreign exception, never a producer's error. */
export function backendError(cause: unknown, stage?: Stage): BackendError {
  try {
    if (isBackendError(cause)) return cause;
    if (!Predicate.hasProperty(cause, "genotypeFailure")) {
      return new BackendBoundaryError({ stage, cause, reason: "UnrecognizedFailure" });
    }

    const payload = decodeFailure(cause.genotypeFailure);
    const fields = { stage, cause, message: payload.message };
    return Match.value(payload).pipe(
      Match.discriminatorsExhaustive("code")({
        InvalidOffsets: () => new BackendInvalidOffsetsError(fields),
        InvalidArgument: () => new BackendInvalidArgumentError(fields),
        Io: ({ details }) => new BackendIOError({ ...fields, diagnostics: details }),
      })
    );
  } catch {
    // Even reading the metadata can fail (e.g. a throwing getter or a revoked proxy).
    return new BackendBoundaryError({ stage, cause, reason: "InvalidFailurePayload" });
  }
}

export const openError = (cause: unknown) => backendError(cause, "open");
export const readError = (cause: unknown) => backendError(cause, "read");
export const writeError = (cause: unknown) => backendError(cause, "write");
export const finishError = (cause: unknown) => backendError(cause, "finish");

export function invalidReply(cause: unknown, stage?: Stage) {
  return new BackendBoundaryError({ stage, cause, reason: "InvalidReply" });
}

// A detached view reports length zero, just like valid empty output. The intrinsic
// checks both the receiver and its storage without copying or traversing the bytes.
export const BindingBytes = Schema.Uint8Array.check(
  Schema.makeFilter((bytes) => {
    try {
      Uint8Array.prototype.at.call(bytes, 0);
      return true;
    } catch {
      return "Expected a usable byte array";
    }
  })
);
const decodeBytes = Schema.decodeUnknownSync(BindingBytes);

export function decodeEncodedBytesReply(reply: unknown) {
  return Effect.try({
    try: () => decodeBytes(reply),
    catch: () => invalidReply(reply, "finish"),
  });
}
