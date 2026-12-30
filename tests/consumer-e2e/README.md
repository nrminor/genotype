# Consumer E2E tests

Run `mise run check-consumer` to build and pack the staged artifacts, install them with pnpm in an isolated copy of `template/`, and check type declarations and runtime imports under Node. This is separate from artifact staging and can fail while npm packaging is being qualified.

The fixtures construct FASTQ records through the public API and rely on inferred types rather than casting incomplete objects into sequence records. The compile-only fixture checks invalid constructor fields, removed caches, the existing Effect full-record schema, and private exports. The consumer compiler checks dependency declarations with `skipLibCheck: false`, exact optional properties and unchecked-index checking. The installed runtime witnesses check schema decoding and encoding, owned bytes and metadata, and package privacy. The native witness separately checks that a sort with omitted names can produce an empty ID even though external admission rejects it.

The Effect fixture emits and rechecks inferred consumer declarations. The JavaScript tests cover both pipelines, including malformed inputs, bounded transformations, coupled quality reversal, replay, interruption, and SAM/BAM column availability. They run with the installed backend; only engine file operations require a native addon. The missing-addon consumer verifies that local writes and clipping do not load it.

The Parquet fixture imports the standalone extension, checks the typed `SeqOps.fromParquet` registration, and replays one pipeline concurrently. The browser fixture runs ordinary, typed Web-stream, and detached alignment reversal against WASM.

The file I/O fixtures check that typed writes preserve upstream errors, services and caller scope. The runtime check writes UTF-8 text and reads gzip and Zstd across a split character. It also checks that raw transport stays private and that reader options reject top-level `bufferSize`, even when explicitly `undefined`. Set `decompressionOptions.bufferSize` for a codec override.

To include the packed browser check on the same tarballs, install Chromium with
`mise exec -- pnpm exec playwright install chromium` and then run
`mise run check-consumer -- --browser`. The browser check uses a production Vite
build without aliases or a manual WASM copy.

The packed npm workflow builds both native addons, stages the complete set,
and uses `mise run check-consumer -- --pack-dir candidate` to pack it once.
For an already packed candidate, run
`mise run check-consumer -- --tarballs-dir candidate --native-target darwin-arm64`
(use `linux-x64-gnu` on Linux GNU). On a Node target that should use WASM,
pass `--node-wasm` instead of `--native-target`. These modes do not rebuild or
repack. CI tests both the glibc 2.34 native floor and Node WASM on Linux musl.
