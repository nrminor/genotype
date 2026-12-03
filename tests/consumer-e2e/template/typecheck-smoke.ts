import { type AbstractSequence, primer, seqops } from "@genotype-ts/core";
import "@genotype-ts/tabular";

void primer.literal("TCGTCGGCAGCG");

async function* reads() {
  yield { id: "r1", sequence: "ACGT", length: 4 };
}

const ops = seqops(reads() as unknown as AsyncIterable<AbstractSequence>);
ops.toTabular();
ops.writeCSV("/tmp/out.csv");
ops.writeTSV("/tmp/out.tsv");
