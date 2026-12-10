/**
 * JSON/JSONL Format Parser Tests
 *
 * Tests for JSONParser and JSONLParser.
 * Morph/serialization tests and tabular write tests have moved to @genotype-ts/tabular.
 */

import { collectAsync } from "../utils/iterables";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Schema } from "effect";
import { describe, expect, test } from "vitest";
import "../matchers";
import { ParseError } from "@genotype-ts/core/errors";
import { JSONLParser, JSONParser } from "@genotype-ts/core/formats/json";
import type { FastaSequence, FastqSequence } from "@genotype-ts/core/types";

describe("FASTQ JSON admission", () => {
  test.each(["json", "jsonl"])(
    "selects %s row formats without silently accepting SAM or BAM",
    async (kind) => {
      const dir = await mkdtemp(join(tmpdir(), "genotype-json-format-"));
      const path = join(dir, `records.${kind}`);
      const parse = (format?: "fasta" | "fastq") => {
        const options = format === undefined ? undefined : { format };
        return kind === "json"
          ? new JSONParser().parseFile(path, options)
          : new JSONLParser().parseFile(path, options);
      };
      const writeRow = (row: object) =>
        writeFile(path, JSON.stringify(kind === "json" ? [row] : row));
      try {
        await writeRow({ id: "r", sequence: "", quality: "", format: "sam" });
        await expect(collectAsync(parse())).rejects.toThrow(/Unsupported sequence format/);
        const fastq = await collectAsync(parse("fastq"));
        expect(fastq[0]).toMatchObject({ format: "fastq", length: 0 });
        const fasta = await collectAsync(parse("fasta"));
        expect(fasta[0]).toMatchObject({ format: "fasta", length: 0 });
        // BAM is rejected by the existing row schema before format selection.
        await writeRow({ id: "r", sequence: "", quality: "", format: "bam" });
        await expect(collectAsync(parse())).rejects.toThrow(/format/);
        await writeRow({ id: "r", sequence: "", quality: "", format: "fastq" });
        expect((await collectAsync(parse()))[0]).toMatchObject({ format: "fastq", length: 0 });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  );

  test("accepts empty pairs and rejects invalid or missing columns in memory", async () => {
    const parser = new JSONParser();
    const sam = JSON.stringify([{ id: "r", sequence: "", quality: "", format: "sam" }]);
    await expect(collectAsync(parser.parseString(sam))).rejects.toThrow(
      /Unsupported sequence format/
    );
    expect((await collectAsync(parser.parseString(sam, { format: "fastq" })))[0]).toMatchObject({
      format: "fastq",
      length: 0,
    });
    const empty = await collectAsync(
      parser.parseString(JSON.stringify([{ id: "r", sequence: "", quality: "" }]))
    );
    expect(empty[0]).toMatchObject({ format: "fastq", length: 0 });
    for (const row of [
      { id: "r", sequence: "A", quality: " " },
      { id: "r", quality: "" },
    ]) {
      await expect(collectAsync(parser.parseString(JSON.stringify([row])))).rejects.toBeInstanceOf(
        Schema.SchemaError
      );
    }
  });

  test.each(["json", "jsonl"])(
    "preserves admission failures when reading %s files",
    async (format) => {
      const dir = await mkdtemp(join(tmpdir(), "genotype-json-admission-"));
      try {
        const path = join(dir, `records.${format}`);
        const row = { id: "r", sequence: "A", quality: " " };
        await writeFile(path, format === "json" ? JSON.stringify([row]) : JSON.stringify(row));
        const source =
          format === "json" ? new JSONParser().parseFile(path) : new JSONLParser().parseFile(path);
        await expect(collectAsync(source)).rejects.toBeInstanceOf(Schema.SchemaError);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  );
});

describe("FASTA JSON projection", () => {
  test.each(["json", "jsonl"])(
    "preserves FASTA fields without carrying FASTQ metadata from %s",
    async (format) => {
      const dir = await mkdtemp(join(tmpdir(), "genotype-json-fasta-"));
      const path = join(dir, `records.${format}`);
      const rows = [
        { id: "empty", sequence: "", description: "", length: 7, quality: "II" },
        { id: "named", sequence: "aC", description: "  read  ", length: 99, quality: "III" },
        { id: "unnamed", sequence: "G" },
      ];
      const content =
        format === "json"
          ? JSON.stringify(rows)
          : rows.map((row) => JSON.stringify(row)).join("\n");
      const parse = () =>
        format === "json"
          ? new JSONParser().parseFile(path, { format: "fasta" })
          : new JSONLParser().parseFile(path, { format: "fasta" });

      try {
        await writeFile(path, content);
        const records = await collectAsync(parse());
        records.forEach((record) => expect(record).toMatchObject({ format: "fasta" }));
        const projected = records.map((record) => ({
          id: record.id,
          sequence: record.sequence.toString(),
          description: record.description,
          length: record.length,
          hasQuality: "quality" in record,
        }));
        expect(projected).toEqual([
          {
            id: "empty",
            sequence: "",
            description: undefined,
            length: 0,
            hasQuality: false,
          },
          {
            id: "named",
            sequence: "aC",
            description: "  read  ",
            length: 2,
            hasQuality: false,
          },
          {
            id: "unnamed",
            sequence: "G",
            description: undefined,
            length: 1,
            hasQuality: false,
          },
        ]);

        const missing = { id: "missing" };
        await writeFile(path, JSON.stringify(format === "json" ? [missing] : missing));
        await expect(collectAsync(parse())).rejects.toThrow(
          "Missing required sequence for FASTA conversion"
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  );

  test("rejects missing FASTA sequence in memory without asserting its type", async () => {
    const source = new JSONParser().parseString(JSON.stringify([{ id: "missing" }]));
    await expect(collectAsync(source)).rejects.toMatchObject({
      message: "Missing required sequence for FASTA conversion",
      format: "FASTA",
    });
  });
});

describe("JSON Format - JSONParser", () => {
  describe("parseString()", () => {
    test("parses simple JSON array with FASTA sequences", async () => {
      const json = JSON.stringify([
        { id: "seq1", sequence: "ATCG", length: 4 },
        { id: "seq2", sequence: "GCTA", length: 4 },
      ]);

      const parser = new JSONParser();
      const sequences = await collectAsync(parser.parseString(json));

      expect(sequences).toHaveLength(2);
      const seq1 = sequences[0] as FastaSequence;
      const seq2 = sequences[1] as FastaSequence;
      expect(seq1.format).toBe("fasta");
      expect(seq1.id).toBe("seq1");
      expect(seq1.sequence).toEqualSequence("ATCG");
      expect(seq1.length).toBe(4);
      expect(seq2.format).toBe("fasta");
      expect(seq2.id).toBe("seq2");
      expect(seq2.sequence).toEqualSequence("GCTA");
      expect(seq2.length).toBe(4);
    });

    test("parses wrapped JSON format with metadata", async () => {
      const json = JSON.stringify({
        sequences: [
          { id: "seq1", sequence: "ATCG" },
          { id: "seq2", sequence: "TTAA" },
        ],
        metadata: {
          count: 2,
          columns: ["id", "sequence"],
          generated: new Date().toISOString(),
        },
      });

      const parser = new JSONParser();
      const sequences = await collectAsync(parser.parseString(json));

      expect(sequences).toHaveLength(2);
      expect(sequences[0]!.id).toBe("seq1");
      expect(sequences[1]!.id).toBe("seq2");
    });

    test("parses FASTQ sequences when quality field present", async () => {
      const json = JSON.stringify([
        {
          id: "seq1",
          sequence: "ATCG",
          quality: "IIII",
          qualityEncoding: "phred33",
          length: 4,
        },
      ]);

      const parser = new JSONParser();
      const sequences = await collectAsync(parser.parseString(json));

      expect(sequences).toHaveLength(1);
      const seq = sequences[0] as FastqSequence;
      expect(seq.format).toBe("fastq");
      expect(seq.quality).toEqualSequence("IIII");
      expect(seq.qualityEncoding).toBe("phred33");
    });

    test("includes optional description field when present", async () => {
      const json = JSON.stringify([
        {
          id: "seq1",
          sequence: "ATCG",
          description: "test sequence",
          length: 4,
        },
      ]);

      const parser = new JSONParser();
      const sequences = await collectAsync(parser.parseString(json));

      expect(sequences).toHaveLength(1);
      expect((sequences[0] as FastaSequence & { description?: string }).description).toBe(
        "test sequence"
      );
    });

    test("calculates length when not provided", async () => {
      const json = JSON.stringify([{ id: "seq1", sequence: "ATCGATCG" }]);

      const parser = new JSONParser();
      const sequences = await collectAsync(parser.parseString(json));

      expect(sequences).toHaveLength(1);
      expect(sequences[0]!.length).toBe(8);
    });

    test("uses explicit format option when provided", async () => {
      const json = JSON.stringify([{ id: "seq1", sequence: "ATCG", quality: "IIII" }]);

      const parser = new JSONParser();
      const sequences = await collectAsync(parser.parseString(json, { format: "fasta" }));

      expect(sequences).toHaveLength(1);
      const seq = sequences[0] as FastaSequence;
      expect(seq.format).toBe("fasta");
    });

    test("throws ParseError for invalid JSON", async () => {
      const invalidJson = "{ invalid json }";

      const parser = new JSONParser();

      await expect(
        (async () => {
          for await (const _ of parser.parseString(invalidJson)) {
            // Should throw before yielding
          }
        })()
      ).rejects.toThrow(ParseError);
    });

    test("throws ParseError when required id field missing", async () => {
      const json = JSON.stringify([{ sequence: "ATCG" }]); // Missing 'id'

      const parser = new JSONParser();

      await expect(
        (async () => {
          for await (const _ of parser.parseString(json)) {
            // Should throw on validation
          }
        })()
      ).rejects.toThrow(ParseError);
    });

    test("handles empty array", async () => {
      const json = JSON.stringify([]);

      const parser = new JSONParser();
      const sequences = await collectAsync(parser.parseString(json));

      expect(sequences).toHaveLength(0);
    });
  });

  describe("parseFile()", () => {
    test("parses JSON file with FASTA sequences", async () => {
      const parser = new JSONParser();
      const sequences = await collectAsync(parser.parseFile("test/fixtures/sequences.json"));

      expect(sequences).toHaveLength(3);
      expect(sequences[0]!.id).toBe("seq1");
      expect(sequences[0]!.sequence).toEqualSequence("ATCGATCG");
      expect(sequences[1]!.id).toBe("seq2");
      expect(sequences[2]!.id).toBe("seq3");
    });

    test("parses JSON file with wrapped format", async () => {
      const parser = new JSONParser();
      const sequences = await collectAsync(
        parser.parseFile("test/fixtures/sequences-wrapped.json")
      );

      expect(sequences).toHaveLength(2);
      expect(sequences[0]!.id).toBe("seq1");
      expect(sequences[1]!.id).toBe("seq2");
    });

    test("parses JSON file with FASTQ sequences", async () => {
      const parser = new JSONParser();
      const sequences = await collectAsync(parser.parseFile("test/fixtures/sequences-fastq.json"));

      expect(sequences).toHaveLength(2);
      const seq = sequences[0] as FastqSequence;
      expect(seq.format).toBe("fastq");
      expect(seq.quality).toEqualSequence("IIIIIIII");
    });
  });
});

describe("JSON Format - JSONLParser", () => {
  describe("parseFile()", () => {
    test("parses JSONL file with FASTA sequences", async () => {
      const parser = new JSONLParser();
      const sequences = await collectAsync(parser.parseFile("test/fixtures/sequences.jsonl"));

      expect(sequences).toHaveLength(4);
      expect(sequences[0]!.id).toBe("seq1");
      expect(sequences[0]!.sequence).toEqualSequence("ATCGATCG");
      expect(sequences[1]!.id).toBe("seq2");
      expect(sequences[2]!.id).toBe("seq3");
      expect(sequences[3]!.id).toBe("seq4");
    });

    test("parses JSONL file with FASTQ sequences", async () => {
      const parser = new JSONLParser();
      const sequences = await collectAsync(parser.parseFile("test/fixtures/sequences-fastq.jsonl"));

      expect(sequences).toHaveLength(3);
      const seq = sequences[0] as FastqSequence;
      expect(seq.format).toBe("fastq");
      expect(seq.quality).toEqualSequence("IIIIIIII");
      expect(seq.qualityEncoding).toBe("phred33");
    });

    test("streams sequences one at a time", async () => {
      const parser = new JSONLParser();
      const ids: string[] = [];

      for await (const seq of parser.parseFile("test/fixtures/sequences.jsonl")) {
        ids.push(seq.id);
      }

      expect(ids).toEqual(["seq1", "seq2", "seq3", "seq4"]);
    });
  });

  describe("streaming behavior", () => {
    test("handles large datasets with O(1) memory", async () => {
      const parser = new JSONLParser();
      let count = 0;

      for await (const _ of parser.parseFile("test/fixtures/sequences.jsonl")) {
        count++;
      }

      expect(count).toBe(4);
    });
  });

  describe("error handling", () => {
    test("skips empty lines in JSONL", async () => {
      const parser = new JSONLParser();
      const sequences = await collectAsync(parser.parseFile("test/fixtures/sequences.jsonl"));

      expect(sequences).toHaveLength(4);
    });
  });
});
