import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, PlatformError, Schema, Stream } from "effect";
import { FastqParser, FastqWriter, seqops } from "@genotype-ts/core";
import { createFastaRecord } from "@genotype-ts/core/constructors";
import "@genotype-ts/tabular";
import {
  createStreamPromise,
  readByteRangePromise,
  readToStringPromise,
} from "@genotype-ts/core/io/file-reader";
import { writeChunks, writeText } from "@genotype-ts/core/io/file-writer";
import { IOLayer } from "@genotype-ts/core/io/layers";
import { FileReaderOptionsSchema } from "@genotype-ts/core/types";
import { BackendError, BackendIOError, BackendService } from "@genotype-ts/core/backend/common";
import * as backend from "@genotype-ts/core/backend/service";

const require = createRequire(import.meta.url);
assert.equal(BackendError, backend.BackendError);
assert.equal(BackendIOError, backend.BackendIOError);
assert.equal(BackendService, backend.BackendService);
const code = process.versions.bun ? "MODULE_NOT_FOUND" : "ERR_PACKAGE_PATH_NOT_EXPORTED";
for (const name of [
  "backend-errors",
  "backend-transport",
  "fastq-packing",
  "fastq-reading",
  "read-fastq",
  "write-fastq",
  "ordinary",
  "transform",
  "enumerate",
  "alignment-record",
  "io/bytes",
  "io/text",
  "io/options",
  "io/files",
]) {
  assert.throws(() => require.resolve(`@genotype-ts/core/internal/${name}`), { code });
}

const text = "@a\nA\n+\n!\n@empty\n\n+\n\n@b\nC\n+\nI\n";
const parser = new FastqParser({ qualityEncoding: "phred33" });
const output = await new FastqWriter().toBytes(parser.parseString(text));
assert.equal(new TextDecoder().decode(output), text);
console.log("Installed FASTQ transport round trip and error identity passed");

const dir = await mkdtemp(join(tmpdir(), "genotype-io-consumer-"));
try {
  const path = join(dir, "rows.txt");
  async function* records() {
    yield createFastaRecord({ id: "one", sequence: "A" });
  }
  const ops = () => seqops(records());
  const isPlatformError = PlatformError.isPlatformError;
  await assert.rejects(ops().writeFastq(dir), isPlatformError);
  await assert.rejects(ops().writeTSV(dir), isPlatformError);
  await assert.rejects(ops().writeCSV(dir), isPlatformError);
  await assert.rejects(ops().writeDSV(dir, "|"), isPlatformError);
  await assert.rejects(
    ops().split({
      mode: "by-size",
      sequencesPerFile: 1,
      outputDir: dir,
      filePrefix: "missing/part",
    }),
    isPlatformError
  );
  await assert.rejects(ops().writeFastq(path, { defaultQuality: " " }), Schema.SchemaError);

  const decode = Schema.decodeUnknownSync(FileReaderOptionsSchema);
  const pieces = ["a".repeat(65_535), "🙂", "é".repeat(35_000)];
  async function* rows() {
    yield* pieces;
  }
  await Effect.runPromise(writeText(path, rows()).pipe(Effect.provide(IOLayer)));
  const bytes = Buffer.from(pieces.join(""));
  assert.deepEqual(await readFile(path), bytes);
  for (const bufferSize of [undefined, null, 0, 1024, "1024"]) {
    const retired = { bufferSize, autoDecompress: false };
    assert.throws(() => decode(retired), /bufferSize/);
    await assert.rejects(createStreamPromise(path, retired), /bufferSize/);
    await assert.rejects(readToStringPromise(path, retired), /bufferSize/);
  }

  for (const ext of ["gz", "zst"]) {
    const dest = `${path}.${ext}`;
    const chunks = Stream.make(bytes.subarray(0, 65_536), bytes.subarray(65_536));
    await Effect.runPromise(writeChunks(dest, chunks).pipe(Effect.provide(IOLayer)));
    assert.equal(await readToStringPromise(dest), pieces.join(""));
    const range = await readByteRangePromise(dest, 65_535, 65_539);
    assert.deepEqual(Buffer.from(range), Buffer.from("🙂"));
    const web = await createStreamPromise(dest, { decompressionOptions: { bufferSize: 8192 } });
    const decoded = await new Response(web).arrayBuffer();
    assert.deepEqual(Buffer.from(decoded), bytes);
  }
  console.log("Installed file terminals round-tripped gzip and Zstd across a split UTF-8 scalar");
} finally {
  await rm(dir, { recursive: true, force: true });
}
