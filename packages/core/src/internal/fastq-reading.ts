import { Effect, Match, Predicate, Schema, Stream } from "effect";
import { BackendService } from "@genotype-ts/core/backend/common";
import type { FastqBatch } from "@genotype-ts/core/backend/types";
import { QualityError } from "@genotype-ts/core/errors";
import { detectEncoding } from "@genotype-ts/core/operations/core/quality/detection";
import type { FastqSequence, QualityEncoding } from "@genotype-ts/core/types";
import {
  admitFastqRecords,
  fastqColumns,
  firstQualitySample,
  type CheckedFastqBatch,
} from "./fastq-batch";
import { defaultBatchLimits } from "./fastq-packing";

const isQualityError = Schema.is(Schema.instanceOf(QualityError));

const resolveEncoding = Match.fn(
  (encoding: QualityEncoding | "auto", _checked: CheckedFastqBatch) => encoding
).pipe(
  Match.when("auto", (_selected, _encoding, checked): QualityEncoding => {
    const sample = firstQualitySample(checked);
    try {
      return detectEncoding(sample);
    } catch (cause) {
      if (!isQualityError(cause)) throw cause;
      return "phred33";
    }
  }),
  Match.orElse((encoding) => encoding)
);

function recordsFromBatches<E, R>(
  batches: Stream.Stream<FastqBatch, E, R>,
  encoding: QualityEncoding | "auto"
): Stream.Stream<FastqSequence, E | Schema.SchemaError, R> {
  return Stream.suspend(() => {
    let selected: QualityEncoding | undefined;
    let recordStart = 0;
    return batches.pipe(
      Stream.mapEffect((batch) => {
        const checked = fastqColumns(batch);
        if (Predicate.isUndefined(selected)) selected = resolveEncoding(encoding, checked);
        const admitted = admitFastqRecords(checked, selected, recordStart);
        recordStart += checked.count;
        return Effect.fromResult(admitted);
      }),
      Stream.flattenIterable
    );
  });
}

export function fastqRecordsFromFile(path: string, encoding: QualityEncoding | "auto") {
  const batches = Stream.unwrap(
    BackendService.useSync((backend) => backend.readFastqBatches(path, defaultBatchLimits))
  );
  return recordsFromBatches(batches, encoding);
}

export function fastqRecordsFromBytes(bytes: Uint8Array, encoding: QualityEncoding | "auto") {
  const batches = Stream.unwrap(
    BackendService.useSync((backend) =>
      backend.readFastqBatchesFromBytes(bytes, defaultBatchLimits)
    )
  );
  return recordsFromBatches(batches, encoding);
}
