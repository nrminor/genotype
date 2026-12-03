import type { AbstractSequence } from "@genotype-ts/core/types";
import { SequenceSorter, type SortOptions } from "./core/sequence-sorter";

/** Run a named sort using the shared validation and dispatch. */
export class SortProcessor {
  async *process(
    source: AsyncIterable<AbstractSequence>,
    options: SortOptions = {}
  ): AsyncIterable<AbstractSequence> {
    yield* new SequenceSorter(options).sort(source);
  }
}
