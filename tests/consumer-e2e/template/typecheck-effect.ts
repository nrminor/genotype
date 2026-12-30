import {
  SeqOps as Reads,
  FastqParser,
  seqops,
  Fastq as Ordinary,
  Alignment as Aligned,
  type AbstractSequence,
  type AlignmentRecord,
  type FastqSequence,
  type FastaSequence,
  type KmerSequence,
  type QualityScoreBearing,
  type UnmappedRead,
} from "@genotype-ts/core";
import type { Changed as OrdinaryChanged } from "@genotype-ts/core/seqops";
import type { Changed as OperationChanged } from "@genotype-ts/core/operations";
import { Backend, Fastq, SeqOps, Alignment } from "@genotype-ts/core/effect";
import { Context, Effect, Stream, Schema, Result, Iterable, Scope, flow } from "effect";
import "@genotype-ts/parquet/seqops-ext";
import type { FileSystem } from "effect/FileSystem";
import type { PlatformError } from "effect/PlatformError";
import type { UnknownError } from "effect/Cause";
import type { CompressionError, CompressionService } from "@genotype-ts/core/compression/service";

// Inferred library exports must also emit portable, consumable declarations.
export const reverse = <A extends AbstractSequence, E, R>(input: Stream.Stream<A, E, R>) =>
  input.pipe(SeqOps.transform({ reverse: true }));

export function changed<A extends AbstractSequence>(record: SeqOps.Changed<A>): OrdinaryChanged<A> {
  const result: OperationChanged<A> = record;
  return result;
}

export const reads = Fastq.readFile("sample.fastq").pipe(SeqOps.transform({ reverse: true }));
export const transformed = reads.pipe(Fastq.writeFile("out.fastq"));
export const direct = Fastq.readFile("sample.fastq").pipe(Fastq.writeFile("out.fastq"));
export const web = Fastq.readStream(new ReadableStream<Uint8Array>());

export const numbered = Fastq.readFile("q").pipe(SeqOps.enumerate);
export const chain = seqops(new FastqParser().parseFile("q"))
  .enumerate()
  .map((read) => read);
export const fileSystem = Fastq.readFile("q").pipe(Fastq.writeToFileSystem("out"));

type Problem = Backend.BackendError | Schema.SchemaError;

class Source extends Context.Service<Source, { readonly path: string }>()("Source") {}
type InputError = { readonly input: string };

export function compose(input: Stream.Stream<FastqSequence, InputError, Source | Scope.Scope>) {
  const result = input.pipe(SeqOps.transform({ reverse: true }), SeqOps.enumerate, Fastq.toBytes());
  type Services = Source | Scope.Scope | Backend.BackendService;
  const exact: Effect.Effect<Uint8Array, InputError | Problem, Services> = result;
  // @ts-expect-error The input error survives both the transform and the terminal.
  const lostError: Effect.Effect<Uint8Array, Problem, Services> = result;
  // @ts-expect-error Providing a backend does not satisfy the caller's service.
  const lostSource: Effect.Effect<
    Uint8Array,
    InputError | Problem,
    Scope.Scope | Backend.BackendService
  > = result;
  // @ts-expect-error Internal release must not discharge the caller's scope.
  const lostScope: Effect.Effect<
    Uint8Array,
    InputError | Problem,
    Source | Backend.BackendService
  > = result;
  return exact;
}

export function transform<E, R>(
  input: Stream.Stream<FastqSequence, E, R>
): Stream.Stream<FastqSequence, E | Problem, R | Backend.BackendService> {
  return input.pipe(SeqOps.transform({ reverseComplement: true }));
}

export function program(
  input: string,
  output: string
): Effect.Effect<void, Problem, Backend.BackendService> {
  return Fastq.readFile(input).pipe(
    transform,
    SeqOps.enumerate,
    Stream.map((r) => r),
    Fastq.writeFile(output)
  );
}

export function write<E, R>(
  records: Stream.Stream<FastqSequence, E, R>,
  path: string
): Effect.Effect<
  void,
  E | PlatformError | Schema.SchemaError | CompressionError | UnknownError,
  R | CompressionService | FileSystem
> {
  return records.pipe(Fastq.writeToFileSystem(path));
}

export function unmapReads<E, R>(
  input: Stream.Stream<AlignmentRecord, E, R>
): Stream.Stream<UnmappedRead, E | Problem, R | Backend.BackendService> {
  return input.pipe(
    SeqOps.transform({ trimSoftClips: true }),
    Stream.chunks,
    Stream.mapEffect(flow(Iterable.map(Alignment.unmap), Result.all, Effect.fromResult)),
    Stream.flattenIterable,
    SeqOps.transform({ reverseComplement: true })
  );
}

// Compiled only. The runtime fixture uses the two programs above.
export async function contracts(
  q: FastqSequence,
  a: FastaSequence,
  r: AlignmentRecord,
  s: QualityScoreBearing & AbstractSequence,
  idx: AsyncIterable<FastqSequence>,
  refined: FastqSequence & { checksum: string },
  other: boolean
) {
  const source = Reads.from([q] as const);
  const replacement = { sequence: "A", quality: "!", qualityEncoding: "phred33" } as const;
  // @ts-expect-error not a FASTQ record
  Ordinary.replaceBases(a, replacement);
  // @ts-expect-error mixed streams need explicit narrowing for FASTQ-only edits
  Fastq.replaceBases(other ? a : q, replacement);
  const numbered = source
    .enumerate()
    .filter({ minLength: 1 })
    .map(() => q)
    .transform({ reverse: true });
  const [first] = await numbered.collect();
  const n: number = first!.index;
  const sorted: FastqSequence[] = await numbered.sortById().collect();
  const window: KmerSequence<3>[] = await numbered
    .windows(3)
    .transform({ reverse: true })
    .collect();
  const fresh = seqops(numbered).map((x) => ({ ...q, index: x.id }));
  const reset: string = (await fresh.collect())[0]!.index;
  const scored: QualityScoreBearing[] = await Reads.from([s])
    .transform({ reverse: true })
    .collect();
  const mixed = await numbered.concat([idx]).collect();
  const simple = await Reads.from([refined]).transform({ reverse: true }).collect();
  const unmap = Reads.from([r])
    .enumerate()
    .filter({ minMapQ: 30 })
    .transform({ trimSoftClips: true })
    .map(Aligned.unmap)
    .transform({ reverseComplement: true });
  const detached: UnmappedRead[] = await unmap.collect();
  const u = detached[0]!;
  const option = other
    ? ({ upperCase: true } as const)
    : ({ upperCase: true, trimSoftClips: true } as const);
  const filter = other ? ({ minLength: 1 } as const) : ({ minLength: 1, minMapQ: 10 } as const);
  const bad = { upperCase: true, custom: () => "" };
  const numberedReads = Stream.make(q).pipe(SeqOps.enumerate);
  const input = Stream.make(r);
  const ok: Stream.Stream<QualityScoreBearing> = input.pipe(
    Stream.filter((read) => read.quality !== undefined)
  );
  const checked: Result.Result<FastqSequence, Schema.SchemaError> = Fastq.replaceBases(q, {
    sequence: "A",
    quality: "!",
    qualityEncoding: "phred33",
  });
  await numbered.writeParquet("m.parquet");
  await Reads.fromParquet("m.parquet").enumerate().writeCSV("m.csv");
  const unscored = Stream.make(a);
  unscored.pipe(Fastq.writeToFileSystem("m.fq", { defaultQuality: "!" }));
  unscored.pipe(Fastq.writeFile("m.fq", { defaultQuality: "!" }));
  // @ts-expect-error no positional quality pattern
  source.writeFastq("p.fastq", "I");
  // @ts-expect-error ordinary defaulting is not a public typed operation
  Fastq.fileSystemSink("p.fastq", {}, "I");
  // @ts-expect-error async not ordinary map
  source.map(async () => q);
  // @ts-expect-error mixed result
  source.map(() => (other ? q : Promise.resolve(q)));
  // @ts-expect-error reserved ordinal
  numbered.map(() => ({ ...q, index: 100 }));
  // @ts-expect-error reserved ordinal
  numbered.map(() => ({ ...q, index: "custom" }));
  // @ts-expect-error statically visible custom
  source.transform(bad);
  // @ts-expect-error no custom
  SeqOps.transform(bad);
  // @ts-expect-error explicit undefined rejected
  source.transform({ reverse: undefined });
  // @ts-expect-error trim on FASTQ
  source.transform({ trimSoftClips: true });
  // @ts-expect-error mixed live options
  unmap.transform(option);
  // @ts-expect-error mixed filter
  unmap.filter(filter);
  // @ts-expect-error no live alignment metadata
  u.cigar;
  // @ts-expect-error not FASTQ
  u.format;
  // @ts-expect-error no live flags
  unmap.filter({ excludeFlags: 4 });
  // @ts-expect-error cannot apply a clipper to a detached record
  Stream.make(u).pipe(SeqOps.transform(option));
  // @ts-expect-error explicit default required
  unscored.pipe(Fastq.writeFile("m.fq"));
  // @ts-expect-error explicit default required
  unscored.pipe(Fastq.writeToFileSystem("m.fq"));
  // @ts-expect-error mixed inputs also need a default
  Stream.fromArray([a, q]).pipe(Fastq.toBytes());
  // @ts-expect-error no typed alignment parser
  Alignment.readFile("m.bam");
  // @ts-expect-error use Stream.filter
  SeqOps.filter({ minLength: 1 });
  // @ts-expect-error raw scores optional
  input.pipe(Fastq.writeFile("m.fq"));
  // @ts-expect-error cannot supply just bases
  Ordinary.replaceBases(q, { sequence: "A" });
  // @ts-expect-error encoding required
  Fastq.replaceBases(q, { sequence: "A", quality: "I" });
  // @ts-expect-error omit length
  Fastq.replaceBases(q, { sequence: "A", quality: "I", qualityEncoding: "phred33", length: 1 });
  // @ts-expect-error not arbitrary refinements
  simple[0]!.checksum;
  // @ts-expect-error no invented origin on sort
  sorted[0]!.index;
  // @ts-expect-error no common FASTQ contract
  mixed[0]!.quality;
  // @ts-expect-error no invented origin on mixed output
  mixed[0]!.index;
  // @ts-expect-error ordinary re-entry
  seqops([q]);
  // @ts-expect-error array entry
  Reads.from(idx);
  // @ts-expect-error cannot execute without providing the backend
  Effect.runPromise(program("x", "y"));
  numberedReads.pipe(
    Stream.map(() => q),
    // @ts-expect-error no implicit ordinal retention
    Stream.map((r) => r.index)
  );
  // @ts-expect-error compiled option still needs the backend
  Effect.runPromise(Stream.make(q).pipe(SeqOps.transform({}), Stream.runCollect));
  return [n, reset, window, scored, ok, checked].length;
}
export async function bridges(q: FastqSequence, a: FastaSequence, r: AlignmentRecord) {
  const p = Reads.from([q]).enumerate();
  const proteins: FastaSequence[] = await p.translate().collect();
  // @ts-expect-error translated records can't promise FASTQ fields
  (await p.translate().collect())[0]!.quality.toBytes();
  const origins: number[] = (
    await p
      .grep("x")
      .sample(1)
      .rmdup("id")
      .unique()
      .map(() => q)
      .collect()
  ).map((r) => r.index);
  // @ts-expect-error extracting a window isn't selection
  (await p.windows(2).collect())[0]!.index;
  const x = Reads.from([r]).enumerate().map(Aligned.unmap);
  const selected: UnmappedRead[] = await x.quality({ minScore: 2 }).collect();
  // @ts-expect-error no current alignment filter
  x.filter({ minMapQ: 2 });
  // @ts-expect-error no score proof on unscored records
  Reads.from([a]).quality({ minScore: 20 });
  // @ts-expect-error absent quality doesn't admit an encoding
  const raw: AlignmentRecord = { ...r, quality: undefined, qualityEncoding: "phred33" };
  const clean = await p.clean({ removeGaps: true }).collect();
  // @ts-expect-error arbitrary reshaping cannot claim scores
  clean[0]!.quality;
  return [raw, proteins, origins, selected].length;
}
