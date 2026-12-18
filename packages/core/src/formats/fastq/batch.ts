import { Result, type Schema } from "effect";
import { createFastaRecord } from "@genotype-ts/core/constructors";
import type { FastqBatch } from "@genotype-ts/core/backend/types";
import type { FastaSequence, FastqSequence, QualityEncoding } from "@genotype-ts/core/types";
import { GenotypeString } from "../../internal/genotype-string";
import {
  checkFastqBatch,
  checkFastqLayout,
  materializeFastqBatch,
} from "../../internal/fastq-batch";
import { FastqPacking } from "../../internal/fastq-packing";

const utf8Decoder = new TextDecoder("utf-8");

/** @internal Packs whole records, counting UTF-8 bytes and every offset. */
export async function* packFastqBatches(
  sequences: AsyncIterable<FastaSequence | FastqSequence>,
  targetBytes: number,
  targetRecords: number
): AsyncGenerator<Result.Result<FastqBatch, Schema.SchemaError>> {
  const packing = new FastqPacking({ targetBytes, maxRecords: targetRecords });
  for await (const record of sequences) {
    const packed = packing.push(record);
    if (Result.isFailure(packed)) {
      yield Result.fail(packed.failure);
      return;
    }
    for (const batch of packed.success) yield Result.succeed(batch);
  }

  const tail = packing.finish();
  if (Result.isFailure(tail)) {
    yield Result.fail(tail.failure);
    return;
  }
  for (const batch of tail.success) yield Result.succeed(batch);
}

/** Checks transport layout and returns owned operation output; this is not input admission. */
export function unpackFastqBatch(
  batch: FastqBatch,
  qualityEncoding: QualityEncoding
): Iterable<FastqSequence> {
  const checked = checkFastqBatch(batch);
  return materializeFastqBatch(checked, qualityEncoding);
}

/** @internal Decode the same packed columns, with no quality on a FASTA output. */
export function unpackFastaSortBatch(batch: FastqBatch): Iterable<FastaSequence> {
  const checked = checkFastqLayout(batch);
  const { name, description: descriptionColumn, sequence } = checked;
  return Array.from({ length: checked.count }, (_, index) => {
    const nameBytes = Uint8Array.prototype.subarray.call(
      name.data,
      name.offsets[index],
      name.offsets[index + 1]
    );
    const descriptionBytes = Uint8Array.prototype.subarray.call(
      descriptionColumn.data,
      descriptionColumn.offsets[index],
      descriptionColumn.offsets[index + 1]
    );
    const sequenceBytes = Uint8Array.prototype.subarray.call(
      sequence.data,
      sequence.offsets[index],
      sequence.offsets[index + 1]
    );
    const id = utf8Decoder.decode(nameBytes);
    const description = utf8Decoder.decode(descriptionBytes) || undefined;
    const ownedSequence = GenotypeString.fromBytes(sequenceBytes);
    return createFastaRecord({ id, description, sequence: ownedSequence });
  });
}
