import { Schema } from "effect";
import {
  PairedReadMergeTiePolicy,
  PairedReadOverlapTiePolicy,
  PairedReadValidationPreset,
} from "../backend/kernel-types";

// Decode the complete options object before wasm-bindgen can coerce missing flags
// or truncate a number, and before N-API can read its fields independently.
export const TranslateBatchOptions = Schema.Struct({
  frameOffset: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 })),
  reverse: Schema.Boolean,
  convertStartCodons: Schema.Boolean,
  allowAlternativeStarts: Schema.Boolean,
  trimAtFirstStop: Schema.Boolean,
  removeStopCodons: Schema.Boolean,
  stopCodonChar: Schema.String,
  unknownCodonChar: Schema.String,
});
export type TranslateBatchOptions = typeof TranslateBatchOptions.Type;

const Uint32 = Schema.Number.check(Schema.isUint32());
const Byte = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }));

export const PairedReadMergeOptions = Schema.Struct({
  overlapDiffMax: Uint32,
  minOverlap: Uint32,
  diffPercentMax: Schema.Finite,
  minComparisons: Uint32,
  overlapTiePolicy: Schema.Literals([
    PairedReadOverlapTiePolicy.Reject,
    PairedReadOverlapTiePolicy.PreferFromStart,
    PairedReadOverlapTiePolicy.PreferFromEnd,
  ]),
  mergeTiePolicy: Schema.Literals([
    PairedReadMergeTiePolicy.PreferForward,
    PairedReadMergeTiePolicy.PreferReverse,
    PairedReadMergeTiePolicy.EmitAmbiguous,
    PairedReadMergeTiePolicy.RejectDisagreement,
    PairedReadMergeTiePolicy.PreferInteriorBase,
  ]),
  maxOutputQual: Byte,
  qualityOnly: Schema.Boolean,
  minBaseCorrectionDeltaQ: Byte,
  validateOverlap: Schema.Boolean,
  validationPreset: Schema.Literals([
    PairedReadValidationPreset.Loose,
    PairedReadValidationPreset.Normal,
    PairedReadValidationPreset.Strict,
  ]),
  correctOverlap: Schema.Boolean,
});
export type PairedReadMergeOptions = typeof PairedReadMergeOptions.Type;
