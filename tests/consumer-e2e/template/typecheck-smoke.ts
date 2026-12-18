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
