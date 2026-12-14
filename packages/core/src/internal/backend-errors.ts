import { Effect, Match, Predicate, Schema } from "effect";

const ioDetails = {
  context: Schema.String,
  kind: Schema.String,
  rawOsCode: Schema.NullOr(Schema.Number.check(Schema.isInt32())),
  sources: Schema.Array(Schema.String),
};

export const IODiagnostics = Schema.TaggedUnion({
  NotReported: {},
  Reported: ioDetails,
});
export type IODiagnostics = typeof IODiagnostics.Type;

/** The backend does not provide this operation. */
export class BackendUnavailableError extends Schema.TaggedError<BackendUnavailableError>()(
  "BackendUnavailableError",
  {
    method: Schema.String,
    message: Schema.String,
  }
) {}

export class BackendInvalidOffsetsError extends Schema.TaggedError<BackendInvalidOffsetsError>()(
  "BackendInvalidOffsetsError",
  {
    method: Schema.String,
    message: Schema.String,
    cause: Schema.Defect(),
  }
) {}

export class BackendInvalidArgumentError extends Schema.TaggedError<BackendInvalidArgumentError>()(
  "BackendInvalidArgumentError",
  {
    method: Schema.String,
    message: Schema.String,
    cause: Schema.Defect(),
  }
) {}

/** The backend attempted the operation but encountered an I/O failure. */
export class BackendIOError extends Schema.TaggedError<BackendIOError>()("BackendIOError", {
  method: Schema.String,
  message: Schema.String,
  cause: Schema.Defect(),
  diagnostics: IODiagnostics,
}) {}

/** Legacy validation failure for operations that have not migrated. */
export class BackendValidationError extends Schema.TaggedError<BackendValidationError>()(
  "BackendValidationError",
  {
    method: Schema.String,
    message: Schema.String,
  }
) {}

export class BackendBoundaryError extends Schema.TaggedError<BackendBoundaryError>()(
  "BackendBoundaryError",
  {
    method: Schema.String,
    reason: Schema.Literals(["UnrecognizedFailure", "InvalidFailurePayload", "InvalidReply"]),
    cause: Schema.Defect(),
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

const bindingFailureFields = {
  version: Schema.Literal(1),
  message: Schema.String,
};

export const BindingFailure = Schema.Union([
  Schema.Struct({
    ...bindingFailureFields,
    code: Schema.Literal("InvalidOffsets"),
  }),
  Schema.Struct({
    ...bindingFailureFields,
    code: Schema.Literal("InvalidArgument"),
  }),
  Schema.Struct({
    ...bindingFailureFields,
    code: Schema.Literal("Io"),
    details: Schema.Struct(ioDetails),
  }),
]);

const isBackendError = Schema.is(BackendError);
const decodeBindingFailure = Schema.decodeUnknownSync(BindingFailure);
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

export const classifyBindingFailure = (
  method: string,
  cause: unknown
): Effect.Effect<never, BackendError> => {
  const inspectFailure = (): BackendError => {
    if (isBackendError(cause)) return cause;

    if (!Predicate.hasProperty(cause, "genotypeFailure")) {
      return new BackendBoundaryError({ method, reason: "UnrecognizedFailure", cause });
    }

    const payload = decodeBindingFailure(cause.genotypeFailure);
    return Match.value(payload).pipe(
      Match.discriminatorsExhaustive("code")({
        InvalidOffsets: ({ message }) => new BackendInvalidOffsetsError({ method, message, cause }),
        InvalidArgument: ({ message }) =>
          new BackendInvalidArgumentError({ method, message, cause }),
        Io: ({ message, details }) => {
          const diagnostics = IODiagnostics.cases.Reported.make(details);
          return new BackendIOError({ method, message, cause, diagnostics });
        },
      })
    );
  };

  const invalidPayload = () =>
    new BackendBoundaryError({ method, reason: "InvalidFailurePayload", cause });

  return Effect.try({
    try: inspectFailure,
    catch: invalidPayload,
  }).pipe(Effect.flatMap(Effect.fail));
};

export const decodeEncodedBytesReply = (
  method: string,
  reply: unknown
): Effect.Effect<Uint8Array, BackendBoundaryError> => {
  const invalidReply = () =>
    new BackendBoundaryError({ method, reason: "InvalidReply", cause: reply });

  return Effect.try({
    try: () => decodeBytes(reply),
    catch: invalidReply,
  });
};
