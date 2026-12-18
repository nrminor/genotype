import { Effect, Schema } from "effect";

/** Per-codec overrides. Omission leaves buffer sizing and limits to the codec. */
export const DecompressorOptionsSchema = Schema.Struct({
  bufferSize: Schema.optionalKey(
    Schema.Number.check(Schema.isBetween({ minimum: 1024, maximum: 10_485_760 }))
  ),
  maxOutputSize: Schema.optionalKey(
    Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 107_374_182_400 }))
  ),
  validateIntegrity: Schema.optionalKey(Schema.Boolean),
});

export type DecompressorOptions = typeof DecompressorOptionsSchema.Type;

const ReaderSettings = Schema.Struct({
  encoding: Schema.Literals(["utf8", "ascii", "binary"]).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("utf8"))
  ),
  maxFileSize: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 10_737_418_240 })).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(104_857_600))
  ),
  timeout: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 300_000 })).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(30_000))
  ),
  concurrent: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  autoDecompress: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  compressionFormat: Schema.Literals(["gzip", "zstd", "none"]).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("none"))
  ),
  decompressionOptions: DecompressorOptionsSchema.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed({}))
  ),
});

/** Optional settings for text and streaming reads. Raw reads always use 64 KiB chunks. */
export type FileReaderOptions = typeof ReaderSettings.Encoded;
export type ReaderSettings = typeof ReaderSettings.Type;

/** Decode defaults and reject the retired top-level buffer size, even for JavaScript callers. */
export const FileReaderOptionsSchema = Schema.Struct({
  ...ReaderSettings.fields,
  bufferSize: Schema.optionalKey(Schema.Never),
});
