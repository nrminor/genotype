import { SeqOps, type AbstractSequence } from "@genotype-ts/core";

// Compile this module on its own. Importing /effect elsewhere can mask an
// unnameable inferred return type for libraries that use only the ordinary DSL.
export const reverse = <A extends AbstractSequence>(records: readonly A[]) =>
  SeqOps.from(records).transform({ reverse: true });
