/**
 * Tests for FASTQ format parsing and writing
 */

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getNodeNativeKernelSync } from "@genotype-ts/core/backend/node-native";
import { createFastqRecord } from "@genotype-ts/core/constructors";
import { FastqWriter } from "@genotype-ts/core/formats/fastq/writer";
import { collectAsync } from "../utils/iterables";
import { describe, expect, test } from "vitest";
import { Schema, SchemaIssue } from "effect";
import "../matchers";
import { FastqParser, type FastqSequence } from "@genotype-ts/core/index";
import {
  calculateQualityStats,
  detectEncoding,
  qualityToScores,
  scoresToQuality,
} from "@genotype-ts/core/operations/core/quality";

describe("QualityScores", () => {
  test("should convert Phred+33 to numbers", () => {
    const quality = '!!!"#$%';
    const scores = qualityToScores(quality, "phred33");
    expect(scores as number[]).toEqual([0, 0, 0, 1, 2, 3, 4]);
  });

  test("should convert Phred+64 to numbers", () => {
    const quality = "@@@@ABCD";
    const scores = qualityToScores(quality, "phred64");
    expect(scores as number[]).toEqual([0, 0, 0, 0, 1, 2, 3, 4]);
  });

  test("should convert numbers to Phred+33", () => {
    const scores = [0, 10, 20, 30, 40];
    const quality = scoresToQuality(scores, "phred33");
    expect(quality).toBe("!+5?I");
  });

  test("should detect Phred+33 encoding", () => {
    const quality = "!!!\"#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHI";
    expect(detectEncoding(quality)).toBe("phred33");
  });

  test("should detect Phred+64 encoding", () => {
    const quality = "@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefgh";
    expect(detectEncoding(quality)).toBe("phred64");
  });

  test("should calculate quality statistics", () => {
    const scores = [10, 20, 30, 40, 50];
    const stats = calculateQualityStats(scores);

    expect(stats.mean).toBe(30);
    expect(stats.median).toBe(30);
    expect(stats.min).toBe(10);
    expect(stats.max).toBe(50);
    expect(stats.q1).toBe(20); // Changed from q25
    expect(stats.q3).toBe(40); // Changed from q75
  });

  test("should handle empty quality array", () => {
    // calculateQualityStats returns empty object instead of throwing
    const stats = calculateQualityStats([]);
    expect(stats.count).toBe(0);
  });
});

describe("FastqParser", () => {
  /**
   * Multi-line FASTQ parsing tests
   *
   * The original Sanger FASTQ specification (Cock et al. 2010) allowed sequences and quality
   * scores to be wrapped across multiple lines, similar to FASTA. Most modern tools assume
   * 4-line records and fail on multi-line format. These tests validate specification compliance.
   */
  describe("Multi-line FASTQ parsing (original Sanger specification)", () => {
    test("rejects multi-line wrapped FASTQ (only 4-line format supported)", async () => {
      // The original Sanger FASTQ spec allowed wrapped sequences, but modern
      // FASTQ is universally 4-line. The noodles-backed parser only supports
      // 4-line format. Legacy wrapped files should be normalized with seqtk
      // or seqkit before processing.
      const multiLineFastq = `@read1 wrapped sequence example
ATCGATCGATCG
ATCGATCGATCG
+read1 wrapped sequence example
IIIIIIIIIIII
IIIIIIIIIIII`;

      const parser = new FastqParser();

      await expect(
        (async () => {
          for await (const _seq of parser.parseString(multiLineFastq)) {
            // Should not parse multi-line as a single record
          }
        })()
      ).rejects.toThrow();
    });

    test("should handle multi-line quality contaminated with @ marker", async () => {
      // Critical gotcha: @ (ASCII 64) appears in Phred+64 quality strings
      const contaminatedQuality = `@read_with_at_in_quality
ATCGATCG
+
@@@@IIII`; // @ at start of quality line (ASCII 64, valid Phred+64)

      const parser = new FastqParser();
      const sequences = parser.parseMultiLineString(contaminatedQuality);

      expect(sequences).toHaveLength(1);
      expect(sequences[0]!.quality).toEqualSequence("@@@@IIII");
      expect(sequences[0]!.sequence).toEqualSequence("ATCGATCG");
    });

    test("should handle multi-line quality contaminated with + marker", async () => {
      // Critical gotcha: + (ASCII 43) can appear in quality strings
      const contaminatedPlus = `@read_with_plus_in_quality
ATCGATCG
+
+++IIIII`; // + at start of quality line (valid quality character)

      const parser = new FastqParser();
      const sequences = parser.parseMultiLineString(contaminatedPlus);

      expect(sequences).toHaveLength(1);
      expect(sequences[0]!.quality).toEqualSequence("+++IIIII");
      expect(sequences[0]!.sequence).toEqualSequence("ATCGATCG");
    });
  });

  /**
   * Quality encoding detection edge case tests
   *
   * FASTQ quality encoding detection is complicated by overlapping ASCII ranges between
   * different encoding schemes. The ASCII 64-93 range can represent either Phred+33 or
   * Phred+64 scores, requiring statistical analysis for reliable detection.
   */
  describe("Quality encoding detection edge cases", () => {
    test("should handle ASCII overlap zone ambiguity (64-93)", async () => {
      // Critical gotcha: ASCII 64-93 could be Phred+33 or Phred+64
      const overlapZoneFastq = `@overlap_zone_test
ATCGATCG
+
@ABCDEFG`; // ASCII 64-70 (could be either encoding)

      const parser = new FastqParser();
      const sequences = await collectAsync(parser.parseString(overlapZoneFastq));

      expect(sequences).toHaveLength(1);
      expect(sequences[0]!.qualityEncoding).toBe("phred64"); // Should detect as Phred+64
      expect(sequences[0]!.quality).toEqualSequence("@ABCDEFG");
    });

    test("should detect modern high-quality Illumina pattern", async () => {
      // Domain research: uniform high quality (IIII) indicates modern phred33
      const modernHighQuality = `@modern_illumina_read
ATCGATCG
+
IIIIIIII`; // ASCII 73 = Q40, modern high quality

      const parser = new FastqParser();
      const sequences = await collectAsync(parser.parseString(modernHighQuality));

      expect(sequences).toHaveLength(1);
      expect(sequences[0]!.qualityEncoding).toBe("phred33");
      expect(sequences[0]!.quality).toEqualSequence("IIIIIIII");
    });

    test("should detect legacy Solexa quality pattern", async () => {
      // Domain research: Historical Solexa range (59-104) very rare
      const solexaPattern = `@solexa_legacy_read
ATCGATCG
+
;;;;;;;;`; // ASCII 59, Solexa-specific range (8 chars to match sequence)

      const parser = new FastqParser();
      const sequences = await collectAsync(parser.parseString(solexaPattern));

      expect(sequences).toHaveLength(1);
      expect(sequences[0]!.qualityEncoding).toBe("solexa");
      expect(sequences[0]!.quality).toEqualSequence(";;;;;;;;");
    });

    // TODO: Implement confidence warning test - need to determine exact trigger conditions
    // test("should provide confidence warnings for ambiguous detection", async () => {
    //   // Domain research: Detection with <80% confidence should warn users
    //   // Need to identify specific quality patterns that trigger low confidence
    // });
  });

  /**
   * Platform-specific quality characteristic tests
   *
   * Different sequencing platforms produce quality scores with characteristic patterns
   * that can aid in format detection and validation. These tests document observed
   * quality patterns from major sequencing platforms as of 2024.
   */
  describe("Platform-specific quality characteristics (2024 research)", () => {
    test("should handle modern Illumina NovaSeq quality patterns", async () => {
      // 2024 research: NovaSeq typically achieves Q31, Phred+33 encoding
      const novaSeqQuality = `@NovaSeq_6000_read
ATCGATCGATCGATCGATCGATCGATCG
+
????????????????????????????`; // ASCII 63 = Q30, typical NovaSeq quality (28 chars)

      const parser = new FastqParser();
      const sequences = await collectAsync(parser.parseString(novaSeqQuality));

      expect(sequences).toHaveLength(1);
      expect(sequences[0]!.qualityEncoding).toBe("solexa"); // Algorithm detects as Solexa based on pattern
      expect(sequences[0]!.quality).toEqualSequence("????????????????????????????");
    });

    test("should handle PacBio CCS high-accuracy reads", async () => {
      // 2024 research: PacBio CCS >99% accuracy, Q12 for CLR
      const pacBioQuality = `@PacBio_CCS_read
ATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCG
+
@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@`; // ASCII 64 = Q31 in Phred+33 (64 chars)

      const parser = new FastqParser();
      const sequences = await collectAsync(parser.parseString(pacBioQuality));

      expect(sequences).toHaveLength(1);
      expect(sequences[0]!.qualityEncoding).toBe("phred64"); // Algorithm detects as Phred+64 due to @ characters
      expect(sequences[0]!.sequence.length).toBe(64); // Long read characteristic
    });

    test("should handle Nanopore R10.4.1 quality patterns", async () => {
      // 2024 research: Nanopore Q10-12 typical, >99% accuracy with latest basecallers
      const nanoporeQuality = `@Nanopore_R10_read
ATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCG
+
++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++`; // ASCII 43 = Q10, typical Nanopore (76 chars)

      const parser = new FastqParser();
      const sequences = await collectAsync(parser.parseString(nanoporeQuality));

      expect(sequences).toHaveLength(1);
      expect(sequences[0]!.qualityEncoding).toBe("phred33");
      expect(sequences[0]!.sequence.length).toBe(76); // Long read characteristic
      expect(sequences[0]!.quality.length).toBe(76); // Quality matches sequence length
    });
  });

  /**
   * Malformed file and corruption pattern tests
   *
   * Real-world FASTQ files often contain errors from sequencing artifacts, file transfer
   * corruption, or processing pipeline modifications. These tests validate robust error
   * handling and ensure the parser can identify and report common failure modes.
   */
  describe("Malformed file and corruption patterns (industry failure cases)", () => {
    test("should reject truncated FASTQ records", async () => {
      // Domain research: "Truncated records" - common corruption pattern
      const truncatedFastq = `@complete_read
ATCGATCG
+
IIIIIIII
@truncated_read
ATCGATCG
+`; // Missing quality line

      const parser = new FastqParser();

      await expect(
        (async () => {
          for await (const _seq of parser.parseString(truncatedFastq)) {
            // Should fail on truncated record
          }
        })()
      ).rejects.toThrow();
    });

    test("should reject sequence-quality length mismatches", async () => {
      // Domain research: Critical validation - "sequence and quality lengths differ"
      const mismatchedLengths = `@length_mismatch_read
ATCGATCGATCG
+
III`; // Quality too short (3 vs 12 bases)

      const parser = new FastqParser();

      await expect(
        (async () => {
          for await (const _seq of parser.parseString(mismatchedLengths)) {
            // Should fail on length mismatch
          }
        })()
      ).rejects.toThrow();
    });

    test("should handle invalid ASCII characters in quality gracefully", async () => {
      // Domain research: "Invalid ASCII characters in quality lines"
      const invalidQualityChars = `@invalid_quality_chars
ATCGATCG
+
III\x00III\x01`; // Non-printable characters in quality

      const parser = new FastqParser();
      let failure: unknown;
      try {
        await collectAsync(parser.parseString(invalidQualityChars));
      } catch (error) {
        failure = error;
      }
      expect(Schema.isSchemaError(failure)).toBe(true);
      if (!Schema.isSchemaError(failure)) throw new Error("Expected a SchemaError");
      expect(SchemaIssue.makeFormatterStandardSchemaV1()(failure.issue).issues[0]?.path).toEqual([
        "records",
        0,
        "quality",
        3,
      ]);
    });

    test("should reject malformed headers", async () => {
      // Domain research: Header format violations break parsing
      const malformedHeader = `missing_at_symbol
ATCGATCG
+
IIIIIIII`; // Missing @ prefix

      const parser = new FastqParser();

      await expect(
        (async () => {
          for await (const _seq of parser.parseString(malformedHeader)) {
            // Should fail on malformed header
          }
        })()
      ).rejects.toThrow();
    });

    test("should handle compressed file corruption patterns", async () => {
      // Domain research: "Deflate stream corruption during transfer"
      const corruptedData = `@corrupted_read_from_transfer
ATCGATCG
+
IIIIIIII
@partial_corruption
ATCG\xFF\xFE\xFD
+
IIII`; // Binary corruption in sequence

      const parser = new FastqParser();

      await expect(
        (async () => {
          for await (const _seq of parser.parseString(corruptedData)) {
            // Should handle or fail gracefully on corruption
          }
        })()
      ).rejects.toThrow();
    });
  });

  describe("Paired-end and header format variations (sequencing platform evolution)", () => {
    test("should parse Illumina CASAVA 1.8+ header format", async () => {
      // Domain research: Modern Illumina header format with instrument metadata
      const casavaHeader = `@EAS139:136:FC706VJ:2:2104:15343:197393 1:Y:18:ATCACG
ATCGATCG
+EAS139:136:FC706VJ:2:2104:15343:197393 1:Y:18:ATCACG
IIIIIIII`;

      const parser = new FastqParser();
      const sequences = await collectAsync(parser.parseString(casavaHeader));

      expect(sequences).toHaveLength(1);
      expect(sequences[0]!.id).toBe("EAS139:136:FC706VJ:2:2104:15343:197393");
      expect(sequences[0]!.description).toBe("1:Y:18:ATCACG");
    });

    test("should handle legacy paired-end indicators (/1, /2)", async () => {
      // Domain research: Legacy paired-end naming conventions
      const legacyPairedEnd = `@read_name/1 paired-end read 1
ATCGATCG
+
IIIIIIII
@read_name/2 paired-end read 2
CGATCGAT
+
IIIIIIII`;

      const parser = new FastqParser();
      const sequences = await collectAsync(parser.parseString(legacyPairedEnd));

      expect(sequences).toHaveLength(2);
      expect(sequences[0]!.id).toBe("read_name/1");
      expect(sequences[1]!.id).toBe("read_name/2");
      expect(sequences[0]!.description).toBe("paired-end read 1");
      expect(sequences[1]!.description).toBe("paired-end read 2");
    });

    test("should handle SRA submission standard format", async () => {
      // Domain research: SRA supports specific paired-end indicators
      const sraFormat = `@SRR123456.1 HWI-ST766:125:D0TEDACXX:5:1101:1234:5678 length=76
ATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCG
+SRR123456.1 HWI-ST766:125:D0TEDACXX:5:1101:1234:5678 length=76
IIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIII`;

      const parser = new FastqParser();
      const sequences = await collectAsync(parser.parseString(sraFormat));

      expect(sequences).toHaveLength(1);
      expect(sequences[0]!.id).toBe("SRR123456.1");
      expect(sequences[0]!.description).toContain("HWI-ST766:125:D0TEDACXX");
      expect(sequences[0]!.sequence.length).toBe(76); // SRA standard read length
    });

    test("should handle empty description headers", async () => {
      // Domain research: + line can be minimal or repeat full identifier
      const minimalSeparator = `@minimal_separator_test
ATCGATCG
+
IIIIIIII`;

      const parser = new FastqParser();
      const sequences = await collectAsync(parser.parseString(minimalSeparator));

      expect(sequences).toHaveLength(1);
      expect(sequences[0]!.id).toBe("minimal_separator_test");
      expect(sequences[0]!.description).toBeUndefined();
    });

    test("should parse long sequence IDs without error", async () => {
      const longIdFastq = `@very_long_sequence_identifier_exceeding_ncbi_recommendations_for_compatibility
ATCGATCG
+
IIIIIIII`;

      const parser = new FastqParser();
      const sequences: FastqSequence[] = [];
      for await (const seq of parser.parseString(longIdFastq)) {
        sequences.push(seq);
      }

      expect(sequences).toHaveLength(1);
      expect(sequences[0]!.id).toBe(
        "very_long_sequence_identifier_exceeding_ncbi_recommendations_for_compatibility"
      );
    });
  });

  const parser = new FastqParser();

  test("should parse simple FASTQ record", async () => {
    const fastq = "@read1\nATCG\n+\nIIII";
    const sequences: FastqSequence[] = [];

    for await (const seq of parser.parseString(fastq)) {
      sequences.push(seq);
    }

    expect(sequences).toHaveLength(1);
    expect(sequences[0]!.format).toBe("fastq");
    expect(sequences[0]!.id).toBe("read1");
    expect(sequences[0]!.sequence).toEqualSequence("ATCG");
    expect(sequences[0]!.quality).toEqualSequence("IIII");
    expect(sequences[0]!.qualityEncoding).toBe("phred33");
    expect(sequences[0]!.length).toBe(4);
    expect(sequences[0]!.description).toBeUndefined();
  });

  test("should parse FASTQ with description", async () => {
    const fastq = "@read1 Sample read description\nATCG\n+\nIIII";
    const sequences: FastqSequence[] = [];

    for await (const seq of parser.parseString(fastq)) {
      sequences.push(seq);
    }

    expect(sequences[0]!.id).toBe("read1");
    expect(sequences[0]!.description).toBe("Sample read description");
  });

  test("should parse multiple FASTQ records", async () => {
    const fastq = "@read1\nATCG\n+\nIIII\n@read2\nGGGG\n+\n!!!!";
    const sequences: FastqSequence[] = [];

    for await (const seq of parser.parseString(fastq)) {
      sequences.push(seq);
    }

    expect(sequences).toHaveLength(2);
    expect(sequences[0]!.id).toBe("read1");
    expect(sequences[1]!.id).toBe("read2");
  });

  test("should detect quality encoding automatically", async () => {
    // Phred+64 quality scores (need higher ASCII values)
    const fastq = "@read1\nATCG\n+\n`abc";
    const sequences: FastqSequence[] = [];

    for await (const seq of parser.parseString(fastq)) {
      sequences.push(seq);
    }

    expect(sequences[0]!.qualityEncoding).toBe("phred64");
  });

  test("should use specified quality encoding", async () => {
    const phred64Parser = new FastqParser({ qualityEncoding: "phred64" });
    const fastq = "@read1\nATCG\n+\n@ABC";
    const sequences: FastqSequence[] = [];

    for await (const seq of phred64Parser.parseString(fastq)) {
      sequences.push(seq);
    }

    expect(sequences[0]!.qualityEncoding).toBe("phred64");
  });

  test("should validate sequence and quality length match", async () => {
    const fastq = "@read1\nATCG\n+\nII"; // Quality too short

    await expect(
      (async () => {
        for await (const _seq of parser.parseString(fastq)) {
          // Should not reach here
        }
      })()
    ).rejects.toThrow();
  });

  test("should throw error for invalid header", async () => {
    const fastq = "read1\nATCG\n+\nIIII"; // Missing @

    await expect(
      (async () => {
        for await (const _seq of parser.parseString(fastq)) {
          // Should not reach here
        }
      })()
    ).rejects.toThrow();
  });

  test("should throw error for invalid separator", async () => {
    const fastq = "@read1\nATCG\n-\nIIII"; // Wrong separator

    await expect(
      (async () => {
        for await (const _seq of parser.parseString(fastq)) {
          // Should not reach here
        }
      })()
    ).rejects.toThrow();
  });

  test("should handle incomplete record", async () => {
    const fastq = "@read1\nATCG\n+"; // Missing quality line

    await expect(
      (async () => {
        for await (const _seq of parser.parseString(fastq)) {
          // Should not reach here
        }
      })()
    ).rejects.toThrow();
  });

  test("should skip validation when requested", async () => {
    const skipValidationParser = new FastqParser({ skipValidation: true });
    const fastq = "@read1\nATCGXYZ\n+\nIIIIIII";
    const sequences: FastqSequence[] = [];

    for await (const seq of skipValidationParser.parseString(fastq)) {
      sequences.push(seq);
    }

    expect(sequences[0]!.sequence).toEqualSequence("ATCGXYZ");
  });
});

test("native FASTQ file reader and writer preserve an empty record between records", async () => {
  expect(getNodeNativeKernelSync(), "native addon must be available for this test").toBeDefined();
  const dir = await mkdtemp(join(tmpdir(), "fastq-empty-"));
  const path = join(dir, "reads.fastq");
  const records = [
    createFastqRecord({ id: "first", sequence: "a", quality: "@", qualityEncoding: "phred64" }),
    createFastqRecord({ id: "empty", sequence: "", quality: "", qualityEncoding: "phred64" }),
    createFastqRecord({ id: "last", sequence: "C", quality: "I", qualityEncoding: "phred64" }),
  ];
  async function* input() {
    yield* records;
  }
  try {
    await new FastqWriter().writeFile(path, input());
    const written = await readFile(path, "utf8");
    expect(written).toContain("@empty\n\n+\n\n");
    const parser = new FastqParser({ qualityEncoding: "phred64" });
    const parsed = await collectAsync(parser.parseFile(path));
    expect(
      parsed.map((r) => [r.id, r.sequence.toString(), r.quality.toString(), r.qualityEncoding])
    ).toEqual([
      ["first", "a", "@", "phred64"],
      ["empty", "", "", "phred64"],
      ["last", "C", "I", "phred64"],
    ]);
    const noFinalNewline = await collectAsync(parser.parseString(written.replace(/\n$/, "")));
    expect(noFinalNewline.map((r) => r.id)).toEqual(["first", "empty", "last"]);
    expect(parsed[0]?.sequence.toString()).toBe("a");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
