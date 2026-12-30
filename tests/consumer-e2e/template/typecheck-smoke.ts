import { primer, seqops } from "@genotype-ts/core";
import { createFastqRecord } from "@genotype-ts/core/constructors";
import "@genotype-ts/tabular";

void primer.literal("TCGTCGGCAGCG");

async function* reads() {
  yield createFastqRecord({
    id: "r1",
    sequence: "ACGT",
    quality: "IIII",
    qualityEncoding: "phred33",
  });
}

const ops = seqops(reads());
ops.toTabular();
ops.writeCSV("/tmp/out.csv");
ops.writeTSV("/tmp/out.tsv");

// This fixture is compiled, not executed. Invalid inputs must remain rejected.
// @ts-expect-error FASTQ constructor input requires quality.
createFastqRecord({ id: "bad", sequence: "ACGT", qualityEncoding: "phred33" });

// @ts-expect-error Sequence input must be a string or GenotypeString.
createFastqRecord({ id: "bad", sequence: 42, quality: "IIII", qualityEncoding: "phred33" });

// Installed public schemas are Effect codecs, not callable ArkType validators.
import { Schema } from "effect";
import { FastqSequenceSchema, QualitySchema } from "@genotype-ts/core/types";
import { GenotypeString } from "@genotype-ts/core/genotype-string";
import type { FastqRecordInput } from "@genotype-ts/core/constructors";
// @ts-expect-error The constructor codec is not exported at the root.
import { FastqRecordSchema as rootRecordSchema } from "@genotype-ts/core";
// @ts-expect-error The mutation hook is not exported at the root.
import { genotypeStringInternal as rootMutation } from "@genotype-ts/core";
// @ts-expect-error The constructor codec is private.
import { FastqRecordSchema } from "@genotype-ts/core/constructors";
// @ts-expect-error Internal implementation is not a package export.
import { genotypeStringInternal } from "@genotype-ts/core/internal/genotype-string";
// @ts-expect-error The public GenotypeString module has no mutation hook.
import { genotypeStringInternal as publicMutation } from "@genotype-ts/core/genotype-string";

const input: FastqRecordInput = {
  id: "r/1",
  sequence: "aC",
  quality: "!I",
  qualityEncoding: "phred33",
};
const complete: typeof FastqSequenceSchema.Encoded = { ...input, format: "fastq", length: 2 };
const decoded = Schema.decodeUnknownSync(FastqSequenceSchema)(complete);
const encoded: typeof FastqSequenceSchema.Encoded = Schema.encodeSync(FastqSequenceSchema)(decoded);
const column: GenotypeString = decoded.sequence;
const quality: string = Schema.decodeUnknownSync(QualitySchema)({
  quality: ";",
  encoding: "solexa",
});
void [
  encoded,
  column,
  quality,
  rootRecordSchema,
  rootMutation,
  FastqRecordSchema,
  genotypeStringInternal,
  publicMutation,
];
// @ts-expect-error Effect Schema values are not callable.
FastqSequenceSchema(complete);
// @ts-expect-error Identifier must be text.
createFastqRecord({ ...input, id: 42 });
// @ts-expect-error Quality must be text or GenotypeString.
createFastqRecord({ ...input, quality: 42 });
// @ts-expect-error A quality encoding is required.
createFastqRecord({ id: "bad", sequence: "A", quality: "!" });
// @ts-expect-error Constructor owns the format discriminant.
createFastqRecord({ ...input, format: "fastq" });
// @ts-expect-error Constructor owns format and derives length.
createFastqRecord({ ...input, length: 2 });
// @ts-expect-error Constructor no longer accepts cached scores.
createFastqRecord({ ...input, qualityScores: [0, 40] });
// @ts-expect-error Constructor no longer accepts cached quality statistics.
createFastqRecord({ ...input, qualityStats: {} });
// @ts-expect-error The canonical record has no quality score cache.
void decoded.qualityScores;
// @ts-expect-error The canonical record has no quality statistics cache.
void decoded.qualityStats;
// @ts-expect-error Shared statistics no longer carry low-quality cache state.
void decoded.stats?.hasLowQuality;
const badStats: typeof FastqSequenceSchema.Encoded = {
  ...complete,
  // @ts-expect-error Optional stats members do not accept present undefined.
  stats: { length: 2, gcContent: undefined },
};
void badStats;

// @ts-expect-error keep the underlying error decoder internal
import type { BackendError as Private } from "@genotype-ts/core/internal/backend-errors";
// @ts-expect-error no per-namespace entry point
import type { ReadOptions as PrivateRead } from "@genotype-ts/core/effect/fastq";
// @ts-expect-error no second transform via wildcard
import * as OldTransform from "@genotype-ts/core/operations/transform";
const accepts = (_bad: Private, _read: PrivateRead) => OldTransform;
void accepts;
