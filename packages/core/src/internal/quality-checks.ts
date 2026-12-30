import type { AbstractSequence } from "@genotype-ts/core/types";
import { Result } from "effect";
import { scoredAlignment } from "./alignment-record";
import { hasAlignmentFormat, invalidSequence } from "./sequence-fields";

export function requireAlignmentScores(record: AbstractSequence, trim = false): void {
  if (!hasAlignmentFormat(record)) return;
  Result.getOrThrow(scoredAlignment(record));
  if (trim) Result.getOrThrow(invalidSequence(`${record.id}: unmap before quality trimming`));
}

export function requireAlignmentBases(record: AbstractSequence): void {
  if (record.sequence.length === 0 && hasAlignmentFormat(record)) {
    Result.getOrThrow(invalidSequence(`${record.id}: SEQ is unavailable`));
  }
}
