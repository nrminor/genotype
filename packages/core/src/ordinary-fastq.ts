import { Result } from "effect";
import * as Checked from "./internal/fastq-record";

/** Replace both columns and derive the length. Throws a SchemaError for invalid input. */
export function replaceBases(
  read: Checked.FastqSequence,
  replacement: Checked.Replacements
): Checked.FastqSequence {
  return Result.getOrThrow(Checked.replaceBases(read, replacement));
}
