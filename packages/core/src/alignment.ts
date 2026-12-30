import type { AlignmentRecord } from "./internal/alignment-record";
import { Result } from "effect";
import * as Checked from "./internal/alignment-record";

/** Detach an owned, scored read in stored order. Requires explicit bases and measured QUAL. */
export function unmap(read: AlignmentRecord): Checked.UnmappedRead {
  return Result.getOrThrow(Checked.unmap(read));
}
