import { Result, type Schema } from "effect";
import type { GenotypeString } from "@genotype-ts/core/genotype-string";
import { invalidSequence } from "./sequence-fields";

type Span = {
  readonly left: number;
  readonly right: number;
  readonly trimmed: string;
  readonly reference: number;
};

const maxRun = 0xfffffff;
const tokens = /([1-9]\d{0,8})([MIDNSHP=X])/gy;
const consumesQuery = (op: string) => "MIS=X".includes(op);
const consumesReference = (op: string) => "MDN=X".includes(op);
const isAligned = (op: string) => "M=X".includes(op);

// Match contiguously: an invalid token must not silently move either cursor.
export function span(
  cigar: string,
  length: number | undefined
): Result.Result<Span, Schema.SchemaError> {
  if (cigar === "*") return Result.succeed({ left: 0, right: 0, trimmed: cigar, reference: 0 });

  let query = 0;
  let reference = 0;
  let end = 0;

  // Only the outside edges may be hard-clipped. The core is the interval
  // between soft clips; its end stays zero until the first non-clip.
  let prefix = "";
  let suffix = "";
  let left = 0;
  let right = 0;
  let startCore = 0;
  let endCore = 0;

  for (const match of cigar.matchAll(tokens)) {
    const [text, digits = "", op = ""] = match;
    const width = Number(digits);
    if (width > maxRun) return invalidSequence(`Unrepresentable CIGAR length: ${digits}`);
    end = match.index + text.length;

    if (op === "H") {
      if (match.index === 0) prefix = text;
      else if (end === cigar.length) suffix = text;
      else return invalidSequence(`Internal hard clip: ${cigar}`);
      continue;
    }

    if (consumesQuery(op)) query += width;
    if (consumesReference(op)) reference += width;
    if (op === "S") {
      if (endCore === 0) left += width;
      else right += width;
      continue;
    }

    if (right > 0) return invalidSequence(`Internal soft clip: ${cigar}`);
    if (endCore === 0) startCore = match.index;
    endCore = end;
  }

  if (!cigar || end !== cigar.length || (length !== undefined && query !== length)) {
    return invalidSequence(`Invalid CIGAR or query span: ${cigar}`);
  }

  const trimmed = left + right === 0 ? cigar : prefix + cigar.slice(startCore, endCore) + suffix;
  return Result.succeed({ left, right, trimmed, reference });
}

// Coalesce adjacent operations without expanding the CIGAR into a per-base array.
class Runs {
  private text = "";
  private op = "";
  private width = 0;

  append(op: string, width: number) {
    if (this.op !== op || this.width + width > maxRun) {
      this.text = this.finish();
      this.width = 0;
      this.op = op;
    }
    this.width += width;
  }

  finish() {
    return this.width === 0 ? this.text : this.text + this.width + this.op;
  }
}

function differs(before: GenotypeString, after: GenotypeString, index: number) {
  const a = before.charCodeAt(index);
  const b = after.charCodeAt(index);
  return (a | 32) !== (b | 32);
}

function projectAlignedRun(
  runs: Runs,
  op: string,
  start: number,
  end: number,
  before: GenotypeString,
  after: GenotypeString
) {
  let changed = false;
  for (let i = start; i < end; i++) {
    const substituted = differs(before, after, i);
    changed ||= substituted;
    runs.append(substituted ? "M" : op, 1);
  }
  return changed;
}

// A case change, insertion or soft clip does not invalidate a reference match.
export function project(cigar: string, before: GenotypeString, after: GenotypeString) {
  if (cigar === "*") {
    for (let i = 0; i < before.length; i++) {
      if (differs(before, after, i)) return { cigar, changed: true };
    }
    return { cigar, changed: false };
  }

  const runs = new Runs();
  let query = 0;
  let changed = false;
  for (const [, digits, op = ""] of cigar.matchAll(tokens)) {
    const width = Number(digits);
    const start = query;
    if (consumesQuery(op)) query += width;

    if (!isAligned(op)) {
      runs.append(op, width);
      continue;
    }
    const substituted = projectAlignedRun(runs, op, start, query, before, after);
    changed ||= substituted;
  }
  return { cigar: changed ? runs.finish() : cigar, changed };
}
