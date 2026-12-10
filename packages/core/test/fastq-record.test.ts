import { Effect, Result, Schema, SchemaIssue } from "effect";
import { describe, expect, test } from "vitest";
import { createFastqRecord, convertRecordToSequence } from "@genotype-ts/core/constructors";
import { GenotypeString } from "@genotype-ts/core/genotype-string";
import { FastqSequenceSchema, QualitySchema } from "@genotype-ts/core/types";
import { FastqRecordSchema } from "../src/internal/fastq-record";
import { genotypeStringInternal } from "../src/internal/genotype-string";

const input = {
  id: "read/1",
  sequence: "aaCG",
  quality: "!I#J",
  qualityEncoding: "phred33",
} satisfies typeof FastqRecordSchema.Encoded;
const decode = Schema.decodeUnknownResult(FastqRecordSchema);
const issuePaths = SchemaIssue.makeFormatterStandardSchemaV1();

function failure(value: unknown): Schema.SchemaError {
  const result = decode(value);
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isSuccess(result)) throw new Error("Expected an admission failure");
  return result.failure;
}

describe("FASTQ input admission", () => {
  test("constructor and Effect ingress share preserved fields and exact optional keys", async () => {
    const fields = {
      ...input,
      id: "RéAd/1|x:2",
      description: " tabs\tand Unicode 🧬 ",
      lineNumber: 2,
    };
    const sync = createFastqRecord(fields);
    const effect = await Effect.runPromise(Schema.decodeUnknownEffect(FastqRecordSchema)(fields));
    for (const record of [sync, effect]) {
      expect(record.sequence.toString()).toBe("aaCG");
      expect(record.quality.toString()).toBe("!I#J");
      expect(record).toMatchObject({
        id: fields.id,
        description: fields.description,
        lineNumber: 2,
        length: 4,
        format: "fastq",
      });
    }
    const absent = createFastqRecord({ ...input, description: undefined, lineNumber: undefined });
    expect(Object.hasOwn(absent, "description")).toBe(false);
    expect(Object.hasOwn(absent, "lineNumber")).toBe(false);
    expect(createFastqRecord({ ...input, description: "" }).description).toBe("");
  });

  test.each(["phred33", "phred64", "solexa"] as const)(
    "accepts empty pairs with %s",
    (encoding) => {
      expect(
        createFastqRecord({
          ...input,
          sequence: "",
          quality: "",
          qualityEncoding: encoding,
        }).length
      ).toBe(0);
    }
  );

  test.each([
    ["phred33", "!", " "],
    ["phred64", "@", "?"],
    ["solexa", ";", ":"],
  ] as const)("checks %s endpoints without numeric quality caches", (encoding, minimum, below) => {
    const record = createFastqRecord({
      ...input,
      sequence: "a ",
      quality: minimum + "~",
      qualityEncoding: encoding,
    });
    expect(record.sequence.toString()).toBe("a ");
    expect(record).not.toHaveProperty("qualityScores");
    expect(record).not.toHaveProperty("qualityStats");
    expect(record).not.toHaveProperty("stats");
    expect(
      issuePaths(
        failure({
          ...input,
          sequence: "AA",
          quality: below + "~",
          qualityEncoding: encoding,
        }).issue
      ).issues[0]?.path
    ).toEqual(["quality", 0]);
    expect(
      decode({ ...input, sequence: "A", quality: "\x7f", qualityEncoding: encoding })._tag
    ).toBe("Failure");
  });

  test.each([
    ["", ["id"]],
    ["read name", ["id", 4]],
    ["read\tname", ["id", 4]],
    ["read\u0085name", ["id", 4]],
    ["read\ufeffname", ["id", 4]],
    ["read\0name", ["id", 4]],
    ["read\ud800", ["id", 4]],
    ["\udc00", ["id", 0]],
  ])("rejects invalid ID %j with a path", (id, path) => {
    expect(issuePaths(failure({ ...input, id }).issue).issues[0]?.path).toEqual(path);
  });

  test.each(["\0", "\r", "\n", "\u0085", "\u2028", "\u2029", "\ud800"])(
    "rejects invalid description %j",
    (description) => {
      expect(issuePaths(failure({ ...input, description }).issue).issues[0]?.path).toEqual([
        "description",
        0,
      ]);
    }
  );

  test.each(["\n", "\x7f", "é", "\ud800"])("rejects non-ASCII sequence %j", (sequence) => {
    expect(issuePaths(failure({ ...input, sequence, quality: "!" }).issue).issues[0]?.path).toEqual(
      ["sequence", 0]
    );
  });

  test("checks raw byte input before decoding can replace invalid bytes", () => {
    const sequence = GenotypeString.fromBytes(new Uint8Array([255]));
    expect(issuePaths(failure({ ...input, sequence, quality: "!" }).issue).issues[0]?.path).toEqual(
      ["sequence", 0]
    );
    const quality = GenotypeString.fromBytes(new Uint8Array([255]));
    expect(issuePaths(failure({ ...input, sequence: "A", quality }).issue).issues[0]?.path).toEqual(
      ["quality", 0]
    );
  });

  test.each([0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid line number %s",
    (lineNumber) => {
      expect(issuePaths(failure({ ...input, lineNumber }).issue).issues[0]?.path).toEqual([
        "lineNumber",
      ]);
    }
  );

  test("distinguishes structural, encoding, and cross-field failures", () => {
    for (const [value, field] of [
      [{ ...input, quality: undefined }, "quality"],
      [{ ...input, qualityEncoding: "auto" }, "qualityEncoding"],
      [{ ...input, quality: "" }, "quality"],
      [{ ...input, sequence: "", quality: "!" }, "quality"],
    ] as const) {
      expect(issuePaths(failure(value).issue).issues[0]?.path).toEqual([field]);
    }
    const error = failure({ ...input, quality: "" });
    expect(Schema.isSchemaError(error)).toBe(true);
    expect(SchemaIssue.isIssue(error.issue)).toBe(true);
  });

  test("projects constructor fields instead of retaining caches or caller metadata", () => {
    const wider = {
      ...input,
      format: "fasta",
      length: 99,
      extra: true,
      stats: { length: 99, hasLowQuality: true },
      qualityScores: [0],
      qualityStats: { mean: 0 },
    };
    const record = createFastqRecord(wider);
    expect(Object.keys(record).sort()).toEqual(
      ["id", "sequence", "quality", "qualityEncoding", "format", "length"].sort()
    );
    expect(record.length).toBe(4);
    expect(record.format).toBe("fastq");
  });

  test("owns GS inputs independently, even when both columns and admissions share an input", () => {
    const buffer = Buffer.from("AC");
    const shared = GenotypeString.fromBytes(buffer);
    const fields = { ...input, sequence: shared, quality: shared };
    const first = createFastqRecord(fields);
    const second = createFastqRecord(fields);
    genotypeStringInternal.mutableBytes(shared)[0] = 84;
    buffer[1] = 84;
    first.sequence.toBytes()[0] = 71;
    genotypeStringInternal.mutableBytes(first.sequence)[1] = 71;
    expect(first.sequence.toBytes()).toEqual(new Uint8Array([65, 71]));
    expect(first.quality.toBytes()).toEqual(new Uint8Array([65, 67]));
    expect(second.sequence.toBytes()).toEqual(new Uint8Array([65, 67]));
    expect(second.quality.toBytes()).toEqual(new Uint8Array([65, 67]));
  });

  test("checks complete-record length and copy-projects advisory stats", () => {
    const stats = { length: 7, gcContent: 0.5, hasGaps: false, hasLowQuality: true };
    const complete = { ...input, format: "fastq", length: 4, stats };
    const record = Schema.decodeUnknownSync(FastqSequenceSchema)(complete);
    expect(record.stats).toEqual({ length: 7, gcContent: 0.5, hasGaps: false });
    expect(record.stats).not.toBe(stats);
    stats.gcContent = 1;
    expect(record.stats?.gcContent).toBe(0.5);
    const stale = Schema.decodeUnknownResult(FastqSequenceSchema)({ ...complete, length: 3 });
    expect(Result.isFailure(stale)).toBe(true);
    if (Result.isFailure(stale)) {
      expect(issuePaths(stale.failure.issue).issues[0]?.path).toEqual(["length"]);
    }
    for (const unsupported of [undefined, { length: 4, gcContent: undefined }]) {
      expect(
        Result.isFailure(
          Schema.decodeUnknownResult(FastqSequenceSchema)({
            ...complete,
            stats: unsupported,
          })
        )
      ).toBe(true);
    }
  });

  test("encodes input contracts, not JSON or arbitrary operation outputs", () => {
    const record = createFastqRecord(input);
    const encoded = Schema.encodeSync(FastqRecordSchema)(record);
    expect(encoded.sequence).toBeInstanceOf(GenotypeString);
    expect(encoded).not.toHaveProperty("length");
    expect(encoded).not.toHaveProperty("format");
    expect(Schema.encodeSync(FastqSequenceSchema)(record).length).toBe(4);
    expect(
      Result.isFailure(
        Schema.encodeResult(FastqSequenceSchema)({
          ...record,
          length: 99,
        })
      )
    ).toBe(true);
    const omitted = { ...record, id: "" };
    expect(omitted.id).toBe("");
    expect(Result.isFailure(Schema.encodeResult(FastqSequenceSchema)(omitted))).toBe(true);
  });

  test("explicit FASTQ conversion distinguishes empty from missing quality", () => {
    expect(
      convertRecordToSequence({ id: "r", sequence: "", quality: "" }, "fastq", "solexa")
    ).toMatchObject({ format: "fastq", length: 0, qualityEncoding: "solexa" });
    expect(() => convertRecordToSequence({ id: "r", sequence: "" }, "fastq")).toThrow(
      Schema.SchemaError
    );
  });

  test("quality-only decoder shares range rules and does not invent an encoding", () => {
    const decodeQuality = Schema.decodeUnknownSync(QualitySchema);
    expect(decodeQuality({ quality: "", encoding: "phred64" })).toBe("");
    expect(decodeQuality({ quality: ";~", encoding: "solexa" })).toBe(";~");
    expect(() => decodeQuality({ quality: ":", encoding: "solexa" })).toThrow(Schema.SchemaError);
    expect(Result.isFailure(Schema.encodeResult(QualitySchema)(";"))).toBe(true);
  });

  test("Effect composition preserves caller failures and requirements", async () => {
    const admitAfter = <E, R>(
      source: Effect.Effect<unknown, E, R>
    ): Effect.Effect<typeof FastqRecordSchema.Type, E | Schema.SchemaError, R> =>
      Effect.flatMap(source, Schema.decodeUnknownEffect(FastqRecordSchema));
    const callerError = new Error("caller failure");
    const result = await Effect.runPromise(Effect.result(admitAfter(Effect.fail(callerError))));
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) expect(result.failure).toBe(callerError);
  });
});
