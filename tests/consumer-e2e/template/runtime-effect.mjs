import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile, rm, mkdtemp } from "node:fs/promises";
import { gunzipSync, zstdDecompressSync } from "node:zlib";
import {
  SeqOps as Reads,
  seqops,
  Fastq as Ordinary,
  Alignment as Aligned,
  FastqParser,
  FastqWriter,
  AlignmentParser,
  createFastqRecord,
  createFastaRecord,
  createAlignmentRecord,
  GenotypeString,
} from "@genotype-ts/core";
import { Backend, Fastq, SeqOps, Alignment } from "@genotype-ts/core/effect";
import { IOLayer } from "@genotype-ts/core/io/layers";
import { Cause, Schema, Stream, Effect, Result, Exit, Option } from "effect";
import { isPlatformError } from "effect/PlatformError";
import { program, unmapReads } from "./typecheck-effect.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Exercise actual JavaScript callers, including inputs TypeScript would reject.
const dir = await mkdtemp(join(tmpdir(), "genotype-effect-"));
after(() => rm(dir, { recursive: true, force: true }));
const output = (name) => join(dir, name);
const fixture = fileURLToPath(new URL("valid-alignments.bam", import.meta.url));
const backend = await Effect.runPromise(Backend.BackendService.pipe(Effect.provide(Backend.layer)));
const wasm = backend.kind === "wasm";
const run = (p, b = backend) =>
  Effect.runPromise(Effect.provideService(p, Backend.BackendService, b));
const collect = (s, b) => run(Stream.runCollect(s), b);
const runFileSystem = (p) => Effect.runPromise(Effect.provide(p, IOLayer));
const fastq = (id = "q", sequence = "AACG", quality = "!I#J") =>
  createFastqRecord({ id, sequence, quality, qualityEncoding: "phred33" });
const fasta = (id = "f", sequence = "AACG") => createFastaRecord({ id, sequence });
const line = "@q\nAACG\n+\n!I#J\n";
const rc = "@q\nCGTT\n+\nJ#I!\n";
const pair = (r) => [String(r.sequence), r.quality === undefined ? null : String(r.quality)];
const schemaError = Schema.isSchemaError;
const enc = new TextEncoder();
const text = (b) => new TextDecoder().decode(b);
const raw = {
  format: "sam",
  id: "r",
  flag: 0,
  referenceSequence: "ref",
  mappingQuality: 60,
  position: 10,
  cigar: "1H1S2=1X1H",
  sequence: "aaCg",
};
const scored = createAlignmentRecord({ ...raw, quality: "!I#J", qualityEncoding: "phred33" });
const missing = createAlignmentRecord(raw);
const empty = createAlignmentRecord({ ...raw, sequence: "" });
const foreign = (values) => ({
  async *[Symbol.asyncIterator]() {
    yield* values;
  },
});

function* combinations() {
  for (let mask = 0; mask < 128; mask++) {
    yield {
      reverse: !!(mask & 1),
      complement: !!(mask & 2),
      reverseComplement: !!(mask & 4),
      upperCase: !!(mask & 8),
      lowerCase: !!(mask & 16),
      toRNA: !!(mask & 32),
      toDNA: !!(mask & 64),
    };
  }
}

test("all built-in combinations keep bases and scores paired through both APIs", async () => {
  const read = fastq("m", "aAtCGtuU", "!#$%&'()");
  for (const options of combinations()) {
    let [bases, quality] = pair(read);
    if (options.complement || options.reverseComplement) {
      bases = Array.from(bases, (base) => "TGCAtgcaAa"["ACGTacgtUu".indexOf(base)]).join("");
    }
    if (options.reverse || options.reverseComplement) {
      bases = [...bases].reverse().join("");
      quality = [...quality].reverse().join("");
    }
    if (options.toRNA) bases = bases.replaceAll("t", "u").replaceAll("T", "U");
    else if (options.toDNA) bases = bases.replaceAll("u", "t").replaceAll("U", "T");
    if (options.upperCase) bases = bases.toUpperCase();
    else if (options.lowerCase) bases = bases.toLowerCase();
    const [ordinary] = await Reads.from([read]).transform(options).collect();
    const [typed] = await collect(Stream.make(read).pipe(SeqOps.transform(options)));
    for (const result of [ordinary, typed]) {
      assert.deepEqual(pair(result), [bases, quality], JSON.stringify(options));
    }
  }
});

test("soft clipping precedes other transformations and rejects mapped reorder", async () => {
  const input = createAlignmentRecord({
    ...raw,
    cigar: "1H2S2M1H",
    sequence: "CGaT",
    quality: "!I#J",
    qualityEncoding: "phred33",
  });
  for (const options of combinations()) {
    const trim = { ...options, trimSoftClips: true };
    const ordinary = () => Reads.from([input]).transform(trim).collect();
    const typed = () => collect(Stream.make(input).pipe(SeqOps.transform(trim)));
    if (trim.reverse || trim.reverseComplement) {
      await assert.rejects(ordinary, schemaError);
      await assert.rejects(typed, schemaError);
      continue;
    }
    let s = trim.complement ? "tA" : "aT";
    if (trim.toRNA) s = s.replaceAll("t", "u").replaceAll("T", "U");
    if (trim.upperCase) s = s.toUpperCase();
    else if (trim.lowerCase) s = s.toLowerCase();
    for (const [r] of [await ordinary(), await typed()]) {
      assert.deepEqual(pair(r), [s, "#J"]);
      assert.equal(r.cigar, "1H2M1H");
      assert.equal(r.position, 10);
      assert.equal(r.mappingQuality, trim.complement || trim.toRNA ? 255 : 60);
    }
  }
});

test("checked owned edit and truthful reconstruction", async () => {
  const read = {
    ...fastq(),
    id: "",
    lineNumber: 7,
    description: "desc",
    stats: { length: 4 },
    checksum: "xx",
  };
  const edit = {
    sequence: GenotypeString.fromString("Aa"),
    quality: GenotypeString.fromString("@A"),
    qualityEncoding: "phred64",
  };
  const r = Ordinary.replaceBases(read, edit);
  assert.notEqual(r.sequence, edit.sequence);
  assert.notEqual(r.quality, edit.quality);
  assert.deepEqual(
    [r.id, r.lineNumber, r.description, r.length, r.stats, r.checksum],
    ["", 7, "desc", 2, undefined, undefined]
  );
  for (const bad of [
    { ...edit, quality: "!" },
    { ...edit, quality: "!!" },
    { ...edit, qualityEncoding: undefined },
    { ...edit, sequence: "A\n" },
    { ...edit, length: 3 },
  ]) {
    assert.equal(Result.isFailure(Fastq.replaceBases(read, bad)), true);
    assert.throws(() => Ordinary.replaceBases(read, bad), schemaError);
  }
  const [empty] = await Reads.from([read])
    .enumerate()
    .map((x) => Ordinary.replaceBases(x, { ...edit, quality: "", sequence: "" }))
    .transform({ reverse: true })
    .collect();
  assert.deepEqual([empty.index, ...pair(empty), empty.length], [0, "", "", 0]);
  const [after] = await Reads.from([read]).transform({ reverse: true }).collect();
  assert.deepEqual(
    [after.id, after.stats, after.checksum, after.lineNumber, after.description],
    ["", undefined, undefined, 7, "desc"]
  );
});

test("mixed scored/unscored; FASTA drops measurements, anonymous scores, partial windows", async () => {
  const a = { ...fasta(), gcContent: 0.5, stats: { length: 4 }, checksum: 1 };
  const generic = {
    id: "generic",
    length: 4,
    sequence: a.sequence,
    quality: fastq().quality,
    qualityEncoding: "phred33",
  };
  const inputs = [a, fastq(), generic, fasta("x", "T"), fastq("z", "AT", "45")];
  const o = await Reads.from(inputs).transform({ reverse: true }).collect();
  const t = await collect(Stream.fromArray(inputs).pipe(SeqOps.transform({ reverse: true })));
  for (const x of [o, t]) {
    assert.deepEqual(x.map(pair), [
      ["GCAA", null],
      ["GCAA", "J#I!"],
      ["GCAA", "J#I!"],
      ["T", null],
      ["TA", "54"],
    ]);
    assert.deepEqual(
      [x[0].format, x[0].gcContent, x[0].checksum, x[0].stats],
      ["fasta", undefined, undefined, undefined]
    );
  }
  const p = Reads.from([a]).windows(3, { greedy: true }).transform({ reverse: true });
  for (const w of await Promise.all([p.collect(), p.collect()])) {
    assert.deepEqual(
      w.map((r) => [r.kmerSize, r.length, r.windowIndex, r.originalId]),
      [
        [3, 3, 0, "f"],
        [3, 3, 1, "f"],
        [3, 2, 2, "f"],
        [3, 1, 3, "f"],
      ]
    );
    assert.deepEqual(
      w.map((r) => String(r.sequence)),
      ["CAA", "GCA", "GC", "G"]
    );
  }
  const circular = await Reads.from([a])
    .windows(3, { circular: true })
    .transform({ complement: true })
    .collect();
  assert.equal(circular.at(-1).isWrapped, true);
  assert.equal(circular.at(-1).length, 3);
});

test("numbered gaps, local positions, concurrent replay, re-entry and conflicting fields", async () => {
  const input = Reads.from([fastq("a"), fastq("b"), fastq("c")]);
  const p = input
    .enumerate()
    .filter((r) => r.id !== "b")
    .map((r, i) => fastq(`${r.index}-${i}`))
    .transform({ reverse: true });
  for (const x of await Promise.all([p.collect(), p.collect(), p.collect()]))
    assert.deepEqual(
      x.map((r) => [r.id, r.index]),
      [
        ["0-0", 0],
        ["2-1", 2],
      ]
    );
  assert.deepEqual(
    (await p.enumerate().collect()).map((r) => r.index),
    [0, 1]
  );
  const [other] = await input.enumerate().collect();
  assert.deepEqual(
    (await p.map(() => other).collect()).map((r) => r.index),
    [0, 2]
  );
  assert.deepEqual(
    (
      await seqops(p)
        .map(() => ({ ...fastq(), index: "mine" }))
        .collect()
    ).map((r) => r.index),
    ["mine", "mine"]
  );
  assert.deepEqual(
    (
      await Reads.from([{ ...fastq(), index: 45 }])
        .map((r, i) => ({ ...r, id: String(i) }))
        .collect()
    ).map((r) => [r.index, r.id]),
    [[45, "0"]]
  );
  const typed = Stream.make(fastq("a"), fastq("b"), fastq("c")).pipe(
    SeqOps.enumerate,
    Stream.filter((r) => r.id !== "b"),
    Stream.map((r, i) => [r.index, i])
  );
  for (const result of await Promise.all([collect(typed), collect(typed)]))
    assert.deepEqual(result, [
      [0, 0],
      [2, 1],
    ]);
});

test("entry selects one protocol, not both; foreign iterator stays one-shot", async () => {
  class Views extends Array {
    async *[Symbol.asyncIterator]() {
      yield fastq("async");
    }
  }
  const input = new Views(fastq("array"));
  assert.equal((await Reads.from(input).collect())[0].id, "array");
  assert.equal((await seqops(input).collect())[0].id, "async");
  const p = seqops(foreign([fastq()])[Symbol.asyncIterator]()).enumerate();
  assert.equal((await p.collect()).length, 1);
  assert.equal((await p.collect()).length, 0);
});

test("transform validation timing, even on empty input", async () => {
  let pulls = 0;
  const upstream = Stream.suspend(() => {
    pulls++;
    return Stream.empty;
  });
  for (const options of [
    { custom: () => "" },
    { reverse: undefined },
    { upperCase: 1 },
    { typo: true },
  ]) {
    assert.throws(() => Reads.from([]).transform(options), schemaError);
    const x = await run(
      Stream.runCollect(upstream.pipe(SeqOps.transform(options))).pipe(Effect.exit)
    );
    assert.ok(Exit.isFailure(x) && Option.isSome(Cause.findErrorOption(x.cause)));
  }
  assert.equal(pulls, 0);
  const options = { reverse: true };
  const ordinary = Reads.from([fastq()]).transform(options);
  const typed = Stream.make(fastq()).pipe(SeqOps.transform(options));
  assert.equal(pair((await collect(typed))[0])[0], "GCAA");
  options.reverse = false;
  assert.equal(pair((await collect(typed))[0])[0], "AACG");
  assert.equal(pair((await ordinary.collect())[0])[0], "GCAA");
});

test("bounded cross-chunk execution, oversize alone and exact quality calls", async () => {
  const calls = [];
  const b = {
    ...backend,
    transformBatch: (seq, off, op) => {
      calls.push([off.length - 1, op]);
      return backend.transformBatch(seq, off, op);
    },
  };
  const x = Stream.fromIterable(Array(8200).fill(fastq()), { chunkSize: 1 }).pipe(
    SeqOps.transform({ reverseComplement: true })
  );
  assert.equal((await collect(x, b)).length, 8200);
  assert.deepEqual(
    calls,
    [4096, 4096, 8].flatMap((n) => [
      [n, "ReverseComplement"],
      [n, "Reverse"],
    ])
  );
  calls.length = 0;
  const huge = fasta("huge", "A".repeat(8 * 1024 * 1024));
  await collect(Stream.make(fasta(), huge, fasta()).pipe(SeqOps.transform({ lowerCase: true })), b);
  assert.deepEqual(
    calls.map(([n]) => n),
    [1, 1, 1]
  );
});

test("second kernel failure preserves exact cause and emits no record", async () => {
  const error = new Backend.BackendUnavailableError({ message: "quality failure" });
  const seen = [];
  const b = {
    ...backend,
    transformBatch: (seq, off, op) =>
      op === "Reverse" ? Effect.fail(error) : backend.transformBatch(seq, off, op),
  };
  await assert.rejects(
    collect(
      Stream.make(fastq()).pipe(
        SeqOps.transform({ reverseComplement: true }),
        Stream.map((r) => seen.push(r))
      ),
      b
    ),
    (e) => e === error
  );
  assert.deepEqual(seen, []);
  const source = Stream.concat(Stream.make(fastq()), Stream.fail(error));
  await assert.rejects(
    collect(source.pipe(SeqOps.transform({ upperCase: true }))),
    (e) => e === error
  );
});

test("stock chunk eagerness vs non-speculative iterator, close and rejection identity", async () => {
  let n = 0;
  const eager = Reads.from([fastq(), fastq(), fastq()])
    .map((r) => {
      n++;
      return r;
    })
    [Symbol.asyncIterator]();
  await eager.next();
  assert.equal(n, 3);
  await eager.return();
  const error = new Error("edit");
  const events = [];
  async function* records() {
    try {
      events.push("pull");
      yield fastq();
      events.push("extra");
      throw Error("read");
    } finally {
      await Promise.resolve();
      events.push("released");
    }
  }
  await assert.rejects(
    seqops(records())
      .map(() => {
        throw error;
      })
      .collect(),
    (e) => e === error
  );
  assert.deepEqual(events, ["pull", "released"]);
  for (const problem of [error, Cause.Done(), { reason: 42 }, null]) {
    const source = {
      async *[Symbol.asyncIterator]() {
        throw problem;
      },
    };
    await assert.rejects(seqops(source).collect(), (e) => e === problem);
  }
});

test("interruption waits for outstanding next and awaited return", async () => {
  const entered = Promise.withResolvers(),
    close = Promise.withResolvers(),
    pending = Promise.withResolvers(),
    release = Promise.withResolvers();
  let released = 0;
  const it = seqops({
    [Symbol.asyncIterator]() {
      return {
        next: () => {
          entered.resolve();
          return pending.promise;
        },
        return: async () => {
          close.resolve();
          await release.promise;
          released++;
          return { done: true };
        },
      };
    },
  })[Symbol.asyncIterator]();
  const pulling = it.next().catch(() => null);
  await entered.promise;
  let returned = false;
  const stop = it.return().then(() => (returned = true));
  await close.promise;
  assert.equal(returned, false);
  release.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(returned, false);
  pending.resolve({ done: true });
  await Promise.all([pulling, stop]);
  assert.equal(released, 1);
});

test("scoped Web bytes release reader on failure, EOF and interruption", async () => {
  const data = new ReadableStream({
    start(c) {
      c.enqueue(enc.encode(line));
      c.close();
    },
  });
  assert.equal((await seqops(new FastqParser().parse(data)).collect()).length, 1);
  assert.equal(data.locked, false);
  const failure = new Error("web failure");
  const failed = new ReadableStream({
    start(c) {
      c.error(failure);
    },
  });
  await assert.rejects(collect(Fastq.readStream(failed)), (e) => e.cause === failure);
  assert.equal(failed.locked, false);
  const got = Promise.withResolvers();
  const pending = new ReadableStream(
    {
      pull() {
        got.resolve();
      },
    },
    { highWaterMark: 0 }
  );
  const iterator = new FastqParser().parse(pending)[Symbol.asyncIterator]();
  const result = iterator.next().catch(() => null);
  await got.promise;
  await iterator.return();
  await result;
  assert.equal(pending.locked, false);
});

test("FASTQ parser and writer keep chunks through re-entry, no public iterator", async () => {
  const source = new FastqParser().parseString(line.repeat(8200));
  source[Symbol.asyncIterator] = () => {
    throw Error("detour");
  };
  const p = seqops(source)
    .enumerate()
    .map((r) => r);
  p[Symbol.asyncIterator] = source[Symbol.asyncIterator];
  const [a, b, c] = await Promise.all([
    p.collect(),
    seqops(p).collect(),
    new FastqWriter().toBytes(p),
  ]);
  assert.equal(a.at(-1).index, 8199);
  assert.equal(b.at(-1).index, 8199);
  assert.equal(text(c), line.repeat(8200));
  assert.equal(
    text(
      await run(
        Fastq.readString(line).pipe(SeqOps.transform({ reverseComplement: true }), Fastq.toBytes())
      )
    ),
    rc
  );
  for (const quality of ["@III", "+III"]) {
    const [r] = await seqops(
      new FastqParser().parseString(line.replace("!I#J", quality))
    ).collect();
    assert.equal(String(r.quality), quality);
  }
});

test("zero stored bases, absent scores, measured *, CIGAR span and unavailable MAPQ", async () => {
  assert.deepEqual(
    (await Reads.from([empty]).filter({ region: "ref:12-12" }).collect()).map((r) => r.id),
    ["r"]
  );
  assert.equal(
    (
      await Reads.from([{ ...empty, mappingQuality: 255 }])
        .filter({ minMapQ: 1 })
        .collect()
    ).length,
    0
  );
  assert.equal(
    (await Reads.from([missing]).transform({ upperCase: true }).collect())[0].quality,
    undefined
  );
  await assert.rejects(Reads.from([empty]).transform({ upperCase: true }).collect(), schemaError);
  assert.ok(Result.isFailure(Alignment.unmap(missing)));
  await assert.rejects(
    run(Stream.make(missing).pipe(Fastq.toBytes({ defaultQuality: "!" }))),
    schemaError
  );
  const stars = createAlignmentRecord({
    ...raw,
    sequence: "AGG",
    cigar: "1S1M1S",
    quality: "***",
    qualityEncoding: "phred33",
  });
  const [trimmed] = await Reads.from([stars])
    .transform({ trimSoftClips: true })
    .map(Aligned.unmap)
    .collect();
  assert.deepEqual(pair(trimmed), ["G", "*"]);
  const [sub] = await Reads.from([scored]).transform({ complement: true }).collect();
  assert.equal(sub.mappingQuality, 255);
  assert.equal(sub.cigar, "1H1S3M1H");
});

test("SAM/BAM bytes → explicit unmap → both writers, including absent vs measured quality", async () => {
  const sam =
    "@HD\tVN:1.6\n@SQ\tSN:ref\tLN:200\n" +
    ["*", "****"]
      .map((quality, i) => `r${i}\t0\tref\t10\t60\t4M\t*\t0\t0\tAACG\t${quality}\n`)
      .join("");
  const rawRecords = await seqops(new AlignmentParser().parseString(sam)).collect();
  assert.deepEqual(rawRecords.map(pair), [
    ["AACG", null],
    ["AACG", "****"],
  ]);
  assert.equal("quality" in rawRecords[0], false);
  const buf = await readFile(fixture);
  const parse = () =>
    new AlignmentParser().parse(
      new ReadableStream({
        start(c) {
          c.enqueue(buf);
          c.close();
        },
      })
    );
  const p = seqops(parse())
    .enumerate()
    .filter({ excludeFlags: 0x904, minMapQ: 30 })
    .transform({ trimSoftClips: true })
    .map(Aligned.unmap)
    .transform({ reverseComplement: true });
  const ordinary = await p.collect();
  const before = await seqops(parse()).collect();
  const selection = before.filter(
    (r) => !(r.flag & 0x904) && r.mappingQuality >= 30 && r.mappingQuality !== 255
  );
  const typed = Stream.fromArray(selection).pipe(unmapReads);
  const [read] = ordinary.filter((r) => r.id === "read2");
  assert.deepEqual(
    [String(read.sequence), read.index, read.sourceAlignment.cigar],
    ["TTAAGGCC", 2, "8M"]
  );
  assert.deepEqual(ordinary.map(pair), (await collect(typed)).map(pair));
  assert.equal(
    text(await new FastqWriter().toBytes(foreign(ordinary))),
    text(await run(typed.pipe(Fastq.toBytes())))
  );
  if (!wasm) {
    const replay = seqops(new AlignmentParser().parseFile(fixture))
      .filter({ excludeFlags: 0x904, minMapQ: 30 })
      .transform({ trimSoftClips: true })
      .map(Aligned.unmap)
      .transform({ reverseComplement: true });
    await replay.writeFastq(output("ordinary.fq.gz"));
    await runFileSystem(
      typed.pipe(
        Fastq.writeToFileSystem(output("typed.fq")),
        Effect.provideService(Backend.BackendService, backend)
      )
    );
    assert.equal(
      gunzipSync(await readFile(output("ordinary.fq.gz"))).toString(),
      await readFile(output("typed.fq"), "utf8")
    );
  }
});

test("selection, named sort, comparator, concat and legacy replay", async () => {
  const p = Reads.from([fastq("c"), fastq("a"), fastq("b")])
    .enumerate()
    .transform({ reverse: true })
    .filter({ minLength: 2 });
  const compare = p.sortWith((a, b) => a.id.localeCompare(b.id)).map(() => fastq());
  const named = p.sortById();
  const concat = p.concat([foreign([fasta("d")])]);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(
      (await compare.collect()).map((x) => x.index),
      [1, 2, 0]
    );
    assert.deepEqual(
      (await named.collect()).map((x) => [x.id, x.index]),
      [
        ["a", undefined],
        ["b", undefined],
        ["c", undefined],
      ]
    );
    assert.deepEqual(
      (await concat.collect()).map((x) => x.id),
      ["c", "a", "b", "d"]
    );
  }
});

test("filesystem lazy preflight, default quality, UTF-8 boundary, typed upstream failures", async () => {
  const a = { ...fasta("a", "AACGT"), description: "é".repeat(32766) + "🌿".repeat(80000) };
  const expected = `@a ${a.description}\nAACGT\n+\n!I!I!\n`;
  for (const [suffix, decode] of [
    ["", (x) => x],
    [".gz", gunzipSync],
    [".zst", zstdDecompressSync],
  ]) {
    const p = output(`reads.fq${suffix}`);
    await Reads.from([a]).writeFastq(p, { defaultQuality: "!I" });
    assert.equal(decode(await readFile(p)).toString(), expected);
    await runFileSystem(Stream.make(a).pipe(Fastq.writeToFileSystem(p, { defaultQuality: "!I" })));
    assert.equal(decode(await readFile(p)).toString(), expected);
  }
  const p = output("preflight.fastq");
  await writeFile(p, "before");
  await assert.rejects(
    runFileSystem(Stream.empty.pipe(Fastq.writeToFileSystem(p, { defaultQuality: " " }))),
    schemaError
  );
  assert.equal(await readFile(p, "utf8"), "before");
  const error = new Error("upstream");
  await assert.rejects(
    runFileSystem(Stream.fail(error).pipe(Fastq.writeToFileSystem(p))),
    (e) => e === error
  );
  assert.equal(await readFile(p, "utf8"), "");
  await assert.rejects(Reads.from([fastq()]).writeFastq(dir), isPlatformError);
});

test(
  "both surfaces built before input exists through actual backend file terminals",
  { skip: wasm },
  async () => {
    const p = seqops(new FastqParser().parseFile(output("input.fastq")))
      .enumerate()
      .transform({ reverseComplement: true })
      .map((r) => r);
    const typed = program(output("input.fastq"), output("backend.fastq"));
    await writeFile(output("input.fastq"), line);
    await run(typed);
    await p.writeFastq(output("local.fastq"));
    await new FastqWriter().writeFile(output("native.fastq"), p);
    for (const name of ["backend", "local", "native"])
      assert.equal(await readFile(output(`${name}.fastq`), "utf8"), rc);
  }
);

test("paired columns stay owned across subsequent batches and repeated reversals", async () => {
  const records = [
    fastq("empty", "", ""),
    fastq("one", "G", "*"),
    { ...fastq("full"), lineNumber: 9, description: "description", qualityScores: [0, 1, 2, 3] },
  ];
  const original = records.map(pair);
  const expected = [
    ["", ""],
    ["G", "*"],
    ["GCAA", "J#I!"],
  ];
  const first = await Reads.from(records).transform({ reverse: true }).collect();
  const second = await collect(Stream.fromArray(records).pipe(SeqOps.transform({ reverse: true })));
  const held = first[2].quality.toBytes();
  held.fill(0);
  const scratch = await collect(
    Stream.fromIterable(Array(8200).fill(fastq("b", "ACT", "XYZ")), { chunkSize: 47 }).pipe(
      SeqOps.transform({ reverseComplement: true })
    )
  );
  assert.equal(scratch.length, 8200);
  for (const x of [first, second]) {
    assert.deepEqual(x.map(pair), expected);
    assert.equal(x[2].qualityScores, undefined);
    assert.deepEqual([x[2].id, x[2].description, x[2].lineNumber], ["full", "description", 9]);
    assert.deepEqual(
      (await Reads.from(x).transform({ reverse: true }).collect()).map(pair),
      original
    );
    assert.deepEqual(
      (await collect(Stream.fromArray(x).pipe(SeqOps.transform({ reverse: true })))).map(pair),
      original
    );
  }
  assert.deepEqual(records.map(pair), original);
});

test("configured services see only owned storage, never the incoming columns", async () => {
  const input = fastq();
  const refs = [];
  const recording = {
    ...backend,
    transformBatch: (bytes, offsets, op) => {
      refs.push(bytes);
      return backend.transformBatch(bytes, offsets, op);
    },
  };
  const [output] = await collect(
    Stream.make(input).pipe(SeqOps.transform({ reverse: true })),
    recording
  );
  for (const x of refs) x.fill(0);
  assert.equal(refs.length, 2);
  assert.deepEqual(pair(output), ["GCAA", "J#I!"]);
  assert.deepEqual(pair(input), ["AACG", "!I#J"]);
});

test("retained checked results and promoted failures differ at a chunk boundary", async () => {
  const values = await collect(Stream.make(scored, missing).pipe(Stream.map(Alignment.unmap)));
  assert.deepEqual(values.map(Result.isSuccess), [true, false]);
  const seen = [];
  await assert.rejects(
    collect(
      Stream.make(scored, missing).pipe(
        unmapReads,
        Stream.map((r) => seen.push(r))
      )
    ),
    schemaError
  );
  assert.deepEqual(seen, []);
});

test("replayable mixed selection and real translation do not conflate origin with local position", async () => {
  const p = Reads.from([
    fastq("a", "ATG", "!!!"),
    fastq("b", "TTT", "!!!"),
    fastq("c", "ATG", "!!!"),
  ]).enumerate();
  const picks = p
    .grep("ATG")
    .rmdup("id")
    .unique({ by: "id" })
    .sample({ fraction: 1 })
    .map(() => fastq());
  for (const x of await Promise.all([picks.collect(), picks.collect()]))
    assert.deepEqual(
      x.map((r) => r.index),
      [0, 2]
    );
  const t = p.translate().transform({ lowerCase: true });
  for (const x of await Promise.all([t.collect(), t.collect()]))
    assert.deepEqual(
      x.map((r) => [r.format, String(r.sequence), r.quality, r.index]),
      [
        ["fasta", "m", undefined, undefined],
        ["fasta", "f", undefined, undefined],
        ["fasta", "m", undefined, undefined],
      ]
    );
});

test("already unplaced: only effective reverse-complement with no live CIGAR can toggle 0x10", async () => {
  const read = createAlignmentRecord({
    ...raw,
    flag: 4,
    referenceSequence: "*",
    position: 0,
    mappingQuality: 0,
    cigar: "*",
    sequence: "AACG",
    quality: "!I#J",
    qualityEncoding: "phred33",
  });
  const ordinary = (r, settings) => Reads.from([r]).transform(settings).collect();
  const typed = (r, settings) => collect(Stream.make(r).pipe(SeqOps.transform(settings)));
  for (const apply of [ordinary, typed]) {
    for (const settings of [{ reverseComplement: true }, { reverse: true, complement: true }]) {
      const [turned] = await apply(read, settings);
      assert.deepEqual([turned.flag, ...pair(turned)], [20, "CGTT", "J#I!"]);
      const [restored] = await apply(turned, settings);
      assert.deepEqual([restored.flag, ...pair(restored)], [4, "AACG", "!I#J"]);
    }
    await assert.rejects(apply(read, { reverse: true }), schemaError);
    await assert.rejects(apply({ ...read, cigar: "4M" }, { reverseComplement: true }), schemaError);
  }
});

test("missing and partial score pairs fail both writer families, even with a default", async () => {
  const path = output("invalid.fq");
  const { quality, qualityEncoding, ...unscored } = fastq();
  for (const record of [
    unscored,
    { ...fasta(), quality: undefined },
    { ...fasta(), qualityEncoding: undefined },
    { ...fasta(), quality: undefined, qualityEncoding: undefined },
    { ...fasta(), quality },
    { ...fasta(), qualityEncoding },
    { ...fastq(), length: 3 },
    { ...fastq(), quality: GenotypeString.fromString("!!") },
    { ...fastq(), description: "extra\nline" },
    missing,
  ]) {
    const options = { defaultQuality: "!" };
    await assert.rejects(Reads.from([record]).writeFastq(path, options), schemaError);
    await assert.rejects(run(Stream.make(record).pipe(Fastq.toBytes(options))), schemaError);
  }
  const scoredAndPlain = Stream.make(fasta(), fastq());
  const outputBytes = await run(scoredAndPlain.pipe(Fastq.toBytes({ defaultQuality: "!I" })));
  assert.equal(text(outputBytes), "@f\nAACG\n+\n!I!I\n" + line);
});

test("unrepresentable replacement and alignment input fail as checked errors", () => {
  assert.throws(() => createAlignmentRecord({ ...raw, sequence: "é" }), schemaError);
  const invalid = Fastq.replaceBases(
    { ...fastq(), id: null },
    {
      sequence: "A",
      quality: "!",
      qualityEncoding: "phred33",
    }
  );
  assert.ok(Result.isFailure(invalid) && schemaError(invalid.failure));
});

test("engine writer checks its compression options before it can open a file", () => {
  for (const options of [
    null,
    "",
    [],
    { compress: undefined },
    { compress: null },
    { defaultQuality: "!" },
  ]) {
    assert.throws(() => new FastqWriter(options), schemaError);
  }
});

test("ordinary defaulting cannot hide invalid writer options before file acquisition", async () => {
  const path = output("protected.fastq");
  const reads = Reads.from([fasta()]);
  await writeFile(path, "keep");
  for (const options of [
    "",
    "I",
    null,
    false,
    1,
    [],
    { defaultQuality: "" },
    { defaultQuality: undefined },
    { unused: true },
  ]) {
    await assert.rejects(reads.writeFastq(path, options), schemaError);
    assert.equal(await readFile(path, "utf8"), "keep");
  }
  await reads.writeFastq(path);
  assert.equal(await readFile(path, "utf8"), "@f\nAACG\n+\nIIII\n");
});
