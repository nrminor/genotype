# GenoType examples

These examples compare ways to express the same workflow with GenoType.
Copy `examples/` to a Node.js 26 ESM project with `@genotype-ts/core`,
`@genotype-ts/tabular`, and `@genotype-ts/parquet` installed. Before publication, use
the corresponding candidate tarballs. Run the commands from the directory
containing `examples/`. The FASTQ spill-to-disk example requires a native addon.

Most examples use plain text fixtures in `examples/data/`. The alignment example
uses SAM rather than BAM so the fixture stays readable in review, but it goes
through the same `AlignmentParser` interface intended for BAM inputs.

Start with `seqops(records)` when you have an async stream, such as the result
of parsing a file. If you already have an array—for example, after
`.collect()`—use `SeqOps.from(records)`. Both give you the same fluent methods;
you don't need to collect a stream before passing it to `seqops()`.

```bash
node examples/qc-fastq.ts
node examples/faidx-extract.ts
node examples/amplicon-extract.ts
node examples/summarize-alignments.ts
node examples/query-gtf.ts
node examples/fasta-to-tabular.ts
node examples/roundtrip-parquet.ts
node examples/seqops-pipeline.ts
node examples/sort-fastq-by-sequence.ts
node examples/paired-fastq-workflow.ts
node examples/kmers-and-windows.ts
node examples/quality-binning.ts
node examples/choose-representatives.ts
node examples/translate-sequences.ts
```

## Contents

`qc-fastq.ts` parses FASTQ reads, trims low-quality tails, rejects ambiguous
reads, and prints a compact quality-control summary.

`faidx-extract.ts` builds a FASTA index and extracts named regions using
samtools-style 1-based inclusive coordinates, including reverse-complement
extraction via reversed coordinates. It also selects contigs by name pattern
and writes a compressed FASTA.

`amplicon-extract.ts` compares inner-only and annotated, flanking output on a
synthetic FASTA fixture.

`summarize-alignments.ts` compares SAM filters by flags, mapping quality,
reference, and region. It trims soft clips, detaches reads from their mapping
coordinates, and writes both the stored and reverse-complemented sequences to FASTQ.

`query-gtf.ts` filters annotations by feature type, chromosome, region, and
normalized gene biotype, then extracts the selected exon intervals from FASTA.

`fasta-to-tabular.ts` previews a TSV projection, filters by base entropy into
CSV, and writes Parquet metrics you can query in DuckDB.

`roundtrip-parquet.ts` compares a simple FASTA round trip with an explicit
FASTQ schema. Read only the analytics columns you need, or recover full reads
and keep chaining sequence operations.

`seqops-pipeline.ts` demonstrates the core fluent pipeline style over FASTA:
clean, grep, filter, transform, sort, and collect. Start here if you want to
understand what `seqops()` is and why most examples use it.

`sort-fastq-by-sequence.ts` compares raw sequence and mean-quality ordering,
spill-to-disk sorting with adjacent deduplication, and packed Illumina
ordering. Native FASTA, FASTQ, and paired FASTQ sorts use
[Spillover](https://github.com/nrminor/spillover) by default. Temporary runs use
Zstandard; choose `.sort({ spillCompression: "lz4" })`, `"snappy"`, or `"none"`
to change it. This does not change the output file's compression.

External FASTA sorting requires nonempty sequences. Each temporary block,
including its metadata, must fit within 1 GiB both before and after compression.
For empty sequences or records near that limit, use `.sort({ mode: "memory" })`
if the dataset fits in RAM. WASM only supports memory mode.

`paired-fastq-workflow.ts` validates R1/R2 synchronization, interleaves paired
reads, and merges overlapping paired-end reads into consensus output.

`kmers-and-windows.ts` compares typed k-mer sets using intersection and Jaccard
similarity, then switches from overlapping windows to non-overlapping tiles.

`quality-binning.ts` compares an Illumina preset, a custom Phred cutoff, and
five-bin export to FASTQ.gz.

`choose-representatives.ts` compares keeping the first exact sequence, picking
the highest-quality observation, and selecting the longest candidate per ID.

`translate-sequences.ts` shows why two DNA records can produce the same
protein, how genetic codes differ, and how to translate joined spans.
