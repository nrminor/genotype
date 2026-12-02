/**
 * Parquet error types
 */

import { Schema } from "effect";

export class ParquetWriteError extends Schema.TaggedError<ParquetWriteError>()(
  "ParquetWriteError",
  {
    message: Schema.String,
    path: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  }
) {}

export class ParquetReadError extends Schema.TaggedError<ParquetReadError>()("ParquetReadError", {
  message: Schema.String,
  path: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}
