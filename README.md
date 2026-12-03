# GenoType

[![CI](https://github.com/nrminor/genotype/actions/workflows/ci.yml/badge.svg)](https://github.com/nrminor/genotype/actions/workflows/ci.yml)
[![Build Native](https://github.com/nrminor/genotype/actions/workflows/build.yml/badge.svg)](https://github.com/nrminor/genotype/actions/workflows/build.yml)
[![Docs Build Status](https://github.com/nrminor/genotype/actions/workflows/docs.yml/badge.svg)](https://github.com/nrminor/genotype/actions/workflows/docs.yml)
[![Docs Site](https://img.shields.io/badge/docs-TypeDoc-blue.svg)](https://nrminor.github.io/genotype/)
[![TypeScript](https://img.shields.io/badge/TypeScript-tested%20with%207-blue.svg)](https://www.typescriptlang.org/)
[![Rust Nightly](https://img.shields.io/badge/Rust-%23000000.svg?e&logo=rust&logoColor=white)](#)
[![WebAssembly](https://img.shields.io/badge/WebAssembly-654FF0?logo=webassembly&logoColor=fff)](#)
[![License](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

## GenoType's Goal

GenoType's goal is to fill a gap in the TypeScript ecosystem by providing a fully type-safe, performant, idiomatic library for parsing and processing genomic data in any of the major bioinformatic data formats. It's built with an obsession with developer experience and enables users to compose their own pipelines of sequence transformations in a fluent [DSL](https://en.wikipedia.org/wiki/Domain-specific_language). For example, the following "pipeline", mirroring a Unix pipeline of operations from the excellent [Seqkit command line interface](https://bioinf.shenwei.me/seqkit/), can be composed in TypeScript like so:

```typescript
import { seqops } from "@genotype/core";

await seqops(genomeSequences)
  .grep({ pattern: /^chr\d+/, target: "id" }) // Find chromosome sequences
  .filter({ minLength: 100, maxGC: 60 }) // Filter by length and GC content
  .sample({ n: 1000, strategy: "reservoir" }) // Statistical sampling
  .sort({ by: "length", order: "desc" }) // Sort longest first
  .rmdup({ by: "sequence", caseSensitive: false, exact: true }) // Remove duplicates
  .writeFasta("analyzed_genome.fasta");
```

GenoType brings familiar SeqKit-style operations into TypeScript and adds tools that fit naturally in a library, such as typed k-mer set algebra and composable predicates.

### Fast internals

Where possible, GenoType delegates sequence operations to SIMD-accelerated kernels implemented in Rust. The same Rust engine compiles to native addons and WebAssembly, so those kernels can run on the server or in the browser. For FASTQ inputs larger than memory, the native sorter uses [Spillover](https://github.com/nrminor/spillover) to write sorted runs to disk and merge them.

### Runtime-Agnostic Architecture

GenoType uses [Effect](https://effect.website/) to manage I/O, native and WASM kernels, and interruption. The fluent sequence API stays the same while GenoType picks the backend for the host.

### Portable Scripting

GenoType is designed for scripts as well as applications. With Node.js 26, you can run a TypeScript workflow directly with `node workflow.ts` once its npm dependencies are installed. Start with a small script to inspect a FASTQ file; keep the same fluent API when the workflow grows into a larger pipeline. See the [runnable examples](examples/) for complete scripts.

### Overall

Whether you're exploring sequences in the browser, writing a script, or building a backend pipeline, GenoType gives you a composable, type-safe DSL without requiring a separate bioinformatics CLI.

## Installation

> [!WARNING]
> GenoType is not published to npm yet. The commands below are for the first release.

Start with the core package:

```sh
npm install @genotype/core
```

| Package             | Use it for                                                      |
| ------------------- | --------------------------------------------------------------- |
| `@genotype/core`    | FASTA, FASTQ, and alignment I/O; fluent sequence operations     |
| `@genotype/tabular` | Sequence metrics, table pipelines, and CSV, TSV, or JSON export |
| `@genotype/parquet` | Parquet export, column projection, and sequence round trips     |

Install the extensions you need, then import them to register their fluent methods. For example, `import "@genotype/tabular"` enables `.toTabular()`; importing `@genotype/parquet` also registers the tabular methods.

### Supported runtimes

| Environment                   | First release                                                 |
| ----------------------------- | ------------------------------------------------------------- |
| Node.js 26, ESM               | All three packages                                            |
| macOS arm64 and Linux x64 GNU | Native backend. Linux requires AVX2 and glibc 2.34 or newer.  |
| Other Node targets            | WASM for supported core operations; Linux x64 musl is tested. |
| Browser ESM                   | Core with WASM                                                |

Spill-to-disk FASTQ sorting uses the native backend.

### Release status

GenoType's first release is `0.1.0`. Expect API changes during the `0.x` series. See [GitHub Releases](https://github.com/nrminor/genotype/releases) for release notes and assets once available.

## Real-World Examples

For runnable scripts, see [`examples/`](examples/). Those examples are kept as standalone Node.js programs with small synthetic fixtures so they can double as both documentation and smoke tests for real workflows.

- [Sort FASTQ larger than memory](examples/sort-fastq-by-sequence.ts), or [keep the best duplicate instead of the first](examples/choose-representatives.ts).
- [Query sequence metrics in DuckDB](examples/fasta-to-tabular.ts), or [round-trip FASTQ through Parquet](examples/roundtrip-parquet.ts).
- [Compare genetic codes and reading frames](examples/translate-sequences.ts), or [look for novel k-mer occurrences](examples/kmers-and-windows.ts).

### Quality Control Pipeline

**Problem**: You've received Illumina sequencing data from a collaborator. As always, it needs quality control before analysis.

```typescript
import { seqops, FastqParser } from "@genotype/core";

// Parse FASTQ with quality encoding specification (or automatic detection)
const parser = new FastqParser({
  qualityEncoding: "phred33", // Specify encoding, or omit for automatic detection
  parseQualityScores: true, // Enable quality score parsing for QC
});
const reads = parser.parseFile("SRR12345678.fastq.gz");

// Build a comprehensive QC pipeline
const qcStats = await seqops(reads)
  // Step 1: Trim low-quality tails and filter by mean Phred score
  .quality({
    minScore: 20, // Mean Phred score threshold after trimming
    trim: true, // Enable quality trimming
    trimThreshold: 20, // Sliding window quality
    trimWindow: 4, // Window size
  })
  // Step 2: Length filtering (post-trimming)
  .filter({
    minLength: 35, // Minimum read length
    maxLength: 151, // Remove anomalously long reads
  })
  // Step 3: Keep reads that contain only standard DNA bases
  .filter((read) => /^[ACGT]+$/i.test(read.sequence.toString()))
  // Step 4: Calculate statistics
  .stats({ detailed: true });

console.log(`
QC Report:
- Sequences: ${qcStats.numSequences}
- Total length: ${qcStats.totalLength}
- Mean quality: ${qcStats.avgQuality?.toFixed(1) ?? "N/A"}
- N50: ${qcStats.n50}
- GC content: ${((qcStats.gcContent ?? 0) * 100).toFixed(1)}%
`);
```

### Amplicon Extraction for Targeted Sequencing

**Problem**: You need to extract specific amplicon regions from sequencing data using PCR primers, with support for long reads and sequence validation.

```typescript
import { primer, seqops } from "@genotype/core";

// Define primers with compile-time validation and IUPAC support
const forwardPrimer = primer.literal("TCGTCGGCAGCGTCAGATGTGTATAAGAGACAG"); // Nextera adapter
const reversePrimer = primer.literal("GTCTCGTGGGCTCGGAGATGTGTATAAGAGACAG"); // Nextera adapter

// Simple amplicon extraction
await seqops(reads)
  .amplicon(forwardPrimer, reversePrimer) // Extract between primers
  .filter({ minLength: 100, maxLength: 500 }) // Keep amplicons in the target length range
  .writeFasta("extracted_amplicons.fasta");

// Advanced workflow with performance optimization for long reads
await seqops(nanoporeReads)
  .quality({ minScore: 10 }) // Nanopore quality threshold
  .amplicon(forwardPrimer, reversePrimer, {
    maxMismatches: 2, // Allow sequencing errors
    searchWindow: { forward: 200, reverse: 200 }, // Limit the primer search to the ends of each read
    flanking: false, // Inner region only (exclude primers)
    outputMismatches: true, // Include debugging info
  })
  .filter({ minLength: 200, maxLength: 800 }) // Target region length
  .rmdup({ by: "sequence", exact: true }) // Keep one record per identical sequence
  .validate({ sequenceType: "dna", action: "reject" }) // Reject invalid DNA
  .writeFasta("validated_amplicons.fasta");

// Summarize product lengths for a synthetic control
const controlStats = await seqops(controlReads)
  .quality({ minScore: 20, trim: true })
  .amplicon(controlForwardPrimer, controlReversePrimer)
  .validate({ sequenceType: "dna", action: "reject" })
  .stats({ detailed: true });

console.log(`Found ${controlStats.numSequences} control amplicons`);
```

### Compare Local Sequence Patterns

**Problem**: Two sets of sequences can have similar overall GC content but different local patterns. Compare the k-mers they contain.

```typescript
const backgroundKmers = await seqops(background)
  .kmers(5) // Collect a typed set of distinct background 5-mers
  .collectSet();

await seqops(candidates)
  .kmers(5) // Keep the position of each candidate window
  .filterBySet(backgroundKmers, { exclude: true }) // Drop windows found in the background
  .writeFasta("novel-windows.fasta");
```

### Differential Expression Sample Prep

**Problem**: RNA-seq data needs preprocessing before differential expression analysis.

```typescript
await seqops(rnaseqReads)
  // Trim low-quality tails before checking read length
  .quality({ trim: true, trimThreshold: 20, trimWindow: 4 })
  // Filter reads by length and base ambiguity without collapsing read counts
  .filter({ minLength: 35, hasAmbiguous: false })
  // Normalize case before writing FASTQ for the next tool
  .transform({ upperCase: true })
  .writeFastq("processed_rnaseq.fastq");
```

### Assembly QC

**Problem**: Screen a draft assembly for short contigs and invalid base symbols, then summarize what passes. This is an input QC step, not a completeness check.

```typescript
const validationReport = await seqops(assemblies)
  // Exclude contigs below the reporting cutoff
  .filter({
    minLength: 500,
  })
  // Validate sequence content
  .validate({
    sequenceType: "dna",
    allowAmbiguous: true, // Accept IUPAC ambiguity codes
    action: "reject", // Reject invalid sequences
  })
  // Summarize the remaining contigs
  .stats({ detailed: true });

console.log(`${validationReport.numSequences} contigs passed QC`);
console.log(
  `N50: ${validationReport.n50}, GC: ${((validationReport.gcContent ?? 0) * 100).toFixed(1)}%`
);
```

## Development

Install [mise](https://mise.jdx.dev/), rustup, and a native compiler toolchain (Xcode Command Line Tools on macOS or a C/C++ compiler and linker on Linux). From a clean checkout:

```bash
mise trust
mise install
mise run bootstrap
mise run validate-full
```

Run `mise tasks` to list the shared local and CI commands. After building, `mise run docs` generates TypeDoc and `mise run build-publish-artifacts` stages npm artifacts without publishing them.

Builds and typechecks use TypeScript 7. TypeDoc and type-coverage still use the TypeScript 6 compiler API, so their copy is scoped to `tools/typescript-legacy`. For Effect diagnostics without patching the installed compiler, run `mise exec -- pnpm -C packages/core exec effect-tsgo tsc --noEmit -p tsconfig.test.json`.
