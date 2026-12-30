import { describe, test, expect } from "vitest";
import { Schema } from "effect";
import * as Alignment from "@genotype-ts/core/alignment";
import { AlignmentParser } from "@genotype-ts/core/formats/alignment";
import { SeqOps, seqops } from "@genotype-ts/core/operations";
import { createFastaRecord } from "@genotype-ts/core/constructors";
import type { QualityScoreBearing, AlignmentRecord } from "@genotype-ts/core/types";
import { tmpdir } from "node:os";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

const header = "@HD\tVN:1.6\n@SQ\tSN:ref\tLN:1000\n";
const alignment = (id: string, quality: string, flag = 0) =>
  `${id}\t${flag}\tref\t101\t50\t4M\t*\t0\t0\tACGT\t${quality}\n`;
const no = alignment("absent", "*", 256);
const zero = alignment("zero", "!!!!");
const nine = alignment("nine", "****");
const input = (...records: string[]) =>
  seqops(new AlignmentParser().parseString(header + records.join("")));
const fasta = createFastaRecord({ id: "fasta", sequence: "ACGT" });
function typeChecks(records: AlignmentRecord[]) {
  // @ts-expect-error quality is not guaranteed by a metadata filter
  const stillRaw: Promise<Array<QualityScoreBearing>> = SeqOps.from(records)
    .filter({ minMapQ: 1 })
    .collect();
  // @ts-expect-error still no generic FASTA support in quality
  SeqOps.from([fasta]).quality({ minScore: 0 });
  // @ts-expect-error nor conversion
  SeqOps.from([fasta]).convert({ targetEncoding: "phred64" });
  return stillRaw;
}
void typeChecks;
describe("raw column contract", () => {
  test("only measured scores pass, filtering can precede admission", async () => {
    const records = await input(no, zero, nine).collect();
    expect(records.map((r) => r.quality?.toString())).toEqual([undefined, "!!!!", "****"]);
    expect(records.map((r) => r.qualityEncoding)).toEqual([undefined, "phred33", "phred33"]);
    expect(records[0]).not.toHaveProperty("quality");
    expect(records[0]).not.toHaveProperty("qualityEncoding");
    expect(records[0]?.lineNumber).toBe(0);
    const selected = await input(no, zero, nine)
      .filter({ excludeFlags: 256 })
      .quality({ minScore: 9 })
      .collect();
    expect(selected.map((r) => r.id)).toEqual(["nine"]);
    await expect(input(no, nine).quality({ minScore: 0 }).collect()).rejects.toSatisfy(
      Schema.isSchemaError
    );
    await expect(
      input(no, nine).convert({ targetEncoding: "phred64" }).collect()
    ).rejects.toSatisfy(Schema.isSchemaError);
    expect(
      (await input(nine).convert({ targetEncoding: "phred64" }).collect())[0]?.quality?.toString()
    ).toBe("IIII");
    await expect(input(nine).quality({ trim: true }).collect()).rejects.toThrow(/unmap/);
  });
  test("default pattern does not supply scores to SAM records, even after type erasure", async ({
    onTestFinished,
  }) => {
    const dir = await mkdtemp(join(tmpdir(), "alignment-columns-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, "reads.fq");
    const missing = await input(no).collect();
    await expect(SeqOps.from([fasta, ...missing]).writeFastq(path)).rejects.toSatisfy(
      Schema.isSchemaError
    );
    await expect(SeqOps.from(missing).writeFastq(path, { defaultQuality: "!" })).rejects.toSatisfy(
      Schema.isSchemaError
    );
    await SeqOps.from([fasta]).writeFastq(path);
    expect(await readFile(path, "utf8")).toBe("@fasta\nACGT\n+\nIIII\n");
  });
  test("metadata is usable before sequence-dependent batching", async () => {
    const absent = "noSeq\t256\tref\t101\t50\t4M\t*\t0\t0\t*\t*\n";
    expect((await input(absent).grep("noSeq", "id").unique({ by: "id" }).collect())[0]?.id).toBe(
      "noSeq"
    );
    expect(
      (await input(absent, nine).filter({ excludeFlags: 256, minGC: 10 }).collect()).map(
        (r) => r.id
      )
    ).toEqual(["nine"]);
    expect((await input(no).grep("ACGT", "sequence").collect())[0]?.id).toBe("absent");
    expect((await input(absent).stats({ includeQuality: true })).totalLength).toBe(0);
    for (const chain of [
      input(absent, nine).grep("A", "sequence"),
      input(absent, nine).grep(/A/, "sequence"),
      input(absent, nine).filter({ minGC: 10 }),
      input(absent, nine).unique({ by: "sequence" }),
      input(absent, nine).rmdup("sequence", true),
      input(absent, nine).rmdup("both"),
    ])
      await expect(chain.collect()).rejects.toThrow(/SEQ is unavailable/);
  });
  test("a detached history cannot be used as a live alignment after type erasure", async () => {
    const detached = SeqOps.from(await input(nine).collect()).map(Alignment.unmap);
    for (const options of [
      { minLength: 1, minMapQ: 30 },
      { minMapQ: 0 },
      { maxMapQ: 0 },
      { excludeFlags: 0 },
      { includeFlags: 0 },
      { referenceSequence: "ref" },
      { region: "ref:1-100" },
      { minLength: 20, minMapQ: 30 },
      { minLength: 20, minMapQ: 30, minGC: 10 },
    ]) {
      // @ts-expect-error A mixed option must not bypass the alignment requirement.
      await expect(detached.filter(options).collect()).rejects.toSatisfy(Schema.isSchemaError);
    }
  });

  test("projection changes only the affected reference-aligned positions", async () => {
    const source = "q\t0\tref\t101\t50\t2H1S1I2=1D1X2N1M1S1H\t*\t0\t0\tTTATGCT\t!123456\n";
    const [converted] = await input(source).transform({ toRNA: true }).collect();
    expect(converted?.cigar).toBe("2H1S1I1=1M1D1X2N1M1S1H");
    expect(converted?.mappingQuality).toBe(255);
    expect(await input(source).filter({ region: "ref:107-107" }).collect()).toHaveLength(1);
    expect(await input(source).filter({ region: "ref:108-108" }).collect()).toHaveLength(0);
    const [trimmed] = await input(source)
      .transform({ trimSoftClips: true })
      .map(Alignment.unmap)
      .collect();
    expect(trimmed?.sourceAlignment.cigar).toBe("2H1I2=1D1X2N1M1H");
    expect(trimmed?.sequence.toString()).toBe("TATGC");
    expect(trimmed?.quality.toString()).toBe("12345");
    expect(trimmed).not.toHaveProperty("flag");
  });

  test("projection merges substituted runs without editing the source alignment", async () => {
    const source = nine.replace("4M", "1=1X2=").replace("ACGT", "TTTA");
    const records = await input(source).collect();
    const [changed] = await SeqOps.from(records).transform({ toRNA: true }).collect();
    expect(changed?.cigar).toBe("3M1=");
    expect(changed?.mappingQuality).toBe(255);
    expect(records[0]?.cigar).toBe("1=1X2=");
    expect(records[0]?.mappingQuality).toBe(50);
    expect(records[0]?.sequence.toString()).toBe("TTTA");
  });

  test("unresolved bases and all-clipped reads fail checked edits", async () => {
    const unresolved = nine.replace("ACGT", "A=GT");
    const allClipped = nine.replace("4M", "2H4S");
    await expect(input(unresolved).map(Alignment.unmap).collect()).rejects.toSatisfy(
      Schema.isSchemaError
    );
    await expect(input(allClipped).transform({ trimSoftClips: true }).collect()).rejects.toSatisfy(
      Schema.isSchemaError
    );
  });

  test("quality summary distinguishes no observations from zero and nine", async () => {
    const empty = await input(no).stats({ includeQuality: true });
    expect(empty.avgQuality).toBeUndefined();
    const measured = await input(no, zero, nine).stats({ includeQuality: true });
    expect(measured.avgQuality).toBe(4.5);
    expect(measured.minQuality).toBe(0);
    expect(measured.maxQuality).toBe(9);
    expect([empty.format, measured.format]).toEqual(["Unknown", "Unknown"]);
    const other = await SeqOps.from([fasta, ...(await input(nine).collect())]).stats();
    expect(other.format).toBe("Mixed");
  });
});
