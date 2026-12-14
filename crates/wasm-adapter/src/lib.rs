//! WebAssembly adapter for the genotype compute engine.
//!
//! Each `#[wasm_bindgen]` function converts between wasm-bindgen types and the
//! engine's plain Rust types, then delegates to the corresponding engine batch
//! function. No compute logic lives here.

#![allow(clippy::must_use_candidate, clippy::missing_errors_doc)]

mod interop;

use genotype_engine as engine;
use wasm_bindgen::prelude::*;

use crate::interop::{closed_fastq_writer, engine_error, finished_fasta_writer};

#[wasm_bindgen(getter_with_clone)]
pub struct TransformResult {
    pub data: Vec<u8>,
    pub offsets: Vec<u32>,
}

impl From<engine::TransformResult> for TransformResult {
    fn from(r: engine::TransformResult) -> Self {
        Self {
            data: r.data,
            offsets: r.offsets,
        }
    }
}

#[wasm_bindgen(getter_with_clone)]
pub struct ClassifyResult {
    pub counts: Vec<u32>,
}

#[wasm_bindgen(getter_with_clone)]
pub struct PatternSearchResult {
    pub starts: Vec<u32>,
    pub ends: Vec<u32>,
    pub costs: Vec<u32>,
    pub match_offsets: Vec<u32>,
}

#[wasm_bindgen(getter_with_clone)]
pub struct SequenceMetricsResult {
    pub lengths: Option<Vec<u32>>,
    pub gc: Option<Vec<f64>>,
    pub at: Option<Vec<f64>>,
    pub gc_skew: Option<Vec<f64>>,
    pub at_skew: Option<Vec<f64>>,
    pub entropy: Option<Vec<f64>>,
    pub alphabet_mask: Option<Vec<u32>>,
    pub avg_qual: Option<Vec<f64>>,
    pub min_qual: Option<Vec<i32>>,
    pub max_qual: Option<Vec<i32>>,
}

#[wasm_bindgen(getter_with_clone)]
pub struct PairedReadMergeResult {
    pub status: Vec<u8>,
    pub sequence_data: Vec<u8>,
    pub sequence_offsets: Vec<u32>,
    pub quality_data: Vec<u8>,
    pub quality_offsets: Vec<u32>,
}

impl From<engine::paired_merge::PairedReadMergeResult> for PairedReadMergeResult {
    fn from(r: engine::paired_merge::PairedReadMergeResult) -> Self {
        Self {
            status: r.status,
            sequence_data: r.sequence_data,
            sequence_offsets: r.sequence_offsets,
            quality_data: r.quality_data,
            quality_offsets: r.quality_offsets,
        }
    }
}

impl From<engine::metrics::SequenceMetricsResult> for SequenceMetricsResult {
    fn from(r: engine::metrics::SequenceMetricsResult) -> Self {
        Self {
            lengths: r.lengths,
            gc: r.gc,
            at: r.at,
            gc_skew: r.gc_skew,
            at_skew: r.at_skew,
            entropy: r.entropy,
            alphabet_mask: r.alphabet_mask,
            avg_qual: r.avg_qual,
            min_qual: r.min_qual,
            max_qual: r.max_qual,
        }
    }
}

#[wasm_bindgen]
pub fn grep_batch(
    sequences: &[u8],
    offsets: &[u32],
    pattern: &[u8],
    max_edits: u32,
    case_insensitive: bool,
    search_both_strands: bool,
) -> Result<Vec<u8>, JsValue> {
    engine::grep_batch(
        sequences,
        offsets,
        pattern,
        max_edits,
        case_insensitive,
        search_both_strands,
    )
    .map_err(engine_error)
}

#[wasm_bindgen]
pub fn find_pattern_batch(
    sequences: &[u8],
    offsets: &[u32],
    pattern: &[u8],
    max_edits: u32,
    case_insensitive: bool,
) -> Result<PatternSearchResult, JsValue> {
    let r = engine::find_pattern_batch(sequences, offsets, pattern, max_edits, case_insensitive)
        .map_err(engine_error)?;
    Ok(PatternSearchResult {
        starts: r.starts,
        ends: r.ends,
        costs: r.costs,
        match_offsets: r.match_offsets,
    })
}

#[wasm_bindgen]
pub fn transform_batch(
    sequences: &[u8],
    offsets: &[u32],
    #[wasm_bindgen(unchecked_param_type = "string")] op: &JsValue,
) -> Result<TransformResult, JsValue> {
    let op = op.as_string().ok_or_else(|| {
        engine_error(engine::EngineError::InvalidArgument(
            "transform op must be a string".into(),
        ))
    })?;
    let engine_op = match op.as_str() {
        "Complement" => engine::TransformOp::Complement,
        "ComplementRna" => engine::TransformOp::ComplementRna,
        "Reverse" => engine::TransformOp::Reverse,
        "ReverseComplement" => engine::TransformOp::ReverseComplement,
        "ReverseComplementRna" => engine::TransformOp::ReverseComplementRna,
        "ToRna" => engine::TransformOp::ToRna,
        "ToDna" => engine::TransformOp::ToDna,
        "UpperCase" => engine::TransformOp::UpperCase,
        "LowerCase" => engine::TransformOp::LowerCase,
        _ => {
            return Err(engine_error(engine::EngineError::InvalidArgument(format!(
                "unknown transform op: {op}"
            ))))
        }
    };
    engine::transform_batch(sequences, offsets, engine_op)
        .map(Into::into)
        .map_err(engine_error)
}

#[wasm_bindgen]
pub fn remove_gaps_batch(
    sequences: &[u8],
    offsets: &[u32],
    gap_chars: &str,
) -> Result<TransformResult, JsValue> {
    engine::remove_gaps_batch(sequences, offsets, gap_chars)
        .map(Into::into)
        .map_err(engine_error)
}

#[wasm_bindgen]
pub fn replace_ambiguous_batch(
    sequences: &[u8],
    offsets: &[u32],
    replacement: &str,
) -> Result<TransformResult, JsValue> {
    engine::replace_ambiguous_batch(sequences, offsets, replacement)
        .map(Into::into)
        .map_err(engine_error)
}

#[wasm_bindgen]
pub fn replace_invalid_batch(
    sequences: &[u8],
    offsets: &[u32],
    mode: &str,
    replacement: &str,
) -> Result<TransformResult, JsValue> {
    let engine_mode = parse_validation_mode(mode).map_err(engine_error)?;
    engine::replace_invalid_batch(sequences, offsets, engine_mode, replacement)
        .map(Into::into)
        .map_err(engine_error)
}

#[wasm_bindgen]
pub fn classify_batch(sequences: &[u8], offsets: &[u32]) -> Result<ClassifyResult, JsValue> {
    let r = engine::classify_batch(sequences, offsets).map_err(engine_error)?;
    Ok(ClassifyResult { counts: r.counts })
}

#[wasm_bindgen]
pub fn check_valid_batch(
    sequences: &[u8],
    offsets: &[u32],
    mode: &str,
) -> Result<Vec<u8>, JsValue> {
    let engine_mode = parse_validation_mode(mode).map_err(engine_error)?;
    engine::check_valid_batch(sequences, offsets, engine_mode).map_err(engine_error)
}

#[wasm_bindgen]
pub fn quality_avg_batch(
    quality: &[u8],
    offsets: &[u32],
    ascii_offset: u8,
) -> Result<Vec<f64>, JsValue> {
    engine::quality_avg_batch(quality, offsets, ascii_offset).map_err(engine_error)
}

#[wasm_bindgen]
pub fn quality_trim_batch(
    quality: &[u8],
    offsets: &[u32],
    ascii_offset: u8,
    threshold: f64,
    window_size: u32,
    trim_start: bool,
    trim_end: bool,
) -> Result<Vec<u32>, JsValue> {
    engine::quality_trim_batch(
        quality,
        offsets,
        ascii_offset,
        threshold,
        window_size,
        trim_start,
        trim_end,
    )
    .map_err(engine_error)
}

#[wasm_bindgen]
pub fn quality_bin_batch(
    quality: &[u8],
    offsets: &[u32],
    boundaries: &[u8],
    representatives: &[u8],
) -> Result<TransformResult, JsValue> {
    engine::quality_bin_batch(quality, offsets, boundaries, representatives)
        .map(Into::into)
        .map_err(engine_error)
}

#[wasm_bindgen]
pub fn sequence_metrics_batch(
    sequences: &[u8],
    seq_offsets: &[u32],
    quality: &[u8],
    qual_offsets: &[u32],
    metric_flags: u32,
    ascii_offset: u8,
) -> Result<SequenceMetricsResult, JsValue> {
    engine::sequence_metrics_batch(
        sequences,
        seq_offsets,
        quality,
        qual_offsets,
        metric_flags,
        ascii_offset,
    )
    .map(Into::into)
    .map_err(engine_error)
}

#[wasm_bindgen]
#[allow(clippy::too_many_arguments, clippy::fn_params_excessive_bools)]
pub fn translate_batch(
    sequences: &[u8],
    offsets: &[u32],
    translation_lut: &[u8],
    start_mask: &[u8],
    alternative_start_mask: &[u8],
    frame_offset: u8,
    reverse: bool,
    convert_start_codons: bool,
    allow_alternative_starts: bool,
    trim_at_first_stop: bool,
    remove_stop_codons: bool,
    stop_codon_char: &str,
    unknown_codon_char: &str,
) -> Result<TransformResult, JsValue> {
    let opts = engine::translate::TranslateOptions {
        frame_offset,
        reverse,
        convert_start_codons,
        allow_alternative_starts,
        trim_at_first_stop,
        remove_stop_codons,
        stop_codon_char: stop_codon_char.as_bytes().first().copied().unwrap_or(b'*'),
        unknown_codon_char: unknown_codon_char
            .as_bytes()
            .first()
            .copied()
            .unwrap_or(b'X'),
    };
    engine::translate_batch(
        sequences,
        offsets,
        translation_lut,
        start_mask,
        alternative_start_mask,
        &opts,
    )
    .map(Into::into)
    .map_err(engine_error)
}

#[wasm_bindgen]
pub fn hash_batch(
    sequences: &[u8],
    offsets: &[u32],
    case_insensitive: bool,
) -> Result<Vec<u8>, JsValue> {
    engine::hash_batch(sequences, offsets, case_insensitive).map_err(engine_error)
}

#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn merge_paired_reads_batch(
    pair_ids: &[u8],
    pair_id_offsets: &[u32],
    r1_sequences: &[u8],
    r1_sequence_offsets: &[u32],
    r1_quality: &[u8],
    r1_quality_offsets: &[u32],
    r2_sequences: &[u8],
    r2_sequence_offsets: &[u32],
    r2_quality: &[u8],
    r2_quality_offsets: &[u32],
    overlap_diff_max: u32,
    min_overlap: u32,
    diff_percent_max: f32,
    min_comparisons: u32,
    overlap_tie_policy: &str,
    merge_tie_policy: &str,
    max_output_qual: u8,
    quality_only: bool,
    min_base_correction_delta_q: u8,
    validate_overlap: bool,
    validation_preset: &str,
    correct_overlap: bool,
) -> Result<PairedReadMergeResult, JsValue> {
    let options = engine::paired_merge::PairedReadMergeOptions {
        overlap_diff_max,
        min_overlap,
        diff_percent_max,
        min_comparisons,
        overlap_tie_policy: parse_overlap_tie_policy(overlap_tie_policy).map_err(engine_error)?,
        merge_tie_policy: parse_merge_tie_policy(merge_tie_policy).map_err(engine_error)?,
        max_output_qual,
        quality_only,
        min_base_correction_delta_q,
        validate_overlap,
        validation_preset: parse_validation_preset(validation_preset).map_err(engine_error)?,
        correct_overlap,
    };

    engine::paired_merge::merge_paired_reads_batch(
        pair_ids,
        pair_id_offsets,
        r1_sequences,
        r1_sequence_offsets,
        r1_quality,
        r1_quality_offsets,
        r2_sequences,
        r2_sequence_offsets,
        r2_quality,
        r2_quality_offsets,
        options,
    )
    .map(Into::into)
    .map_err(engine_error)
}

fn parse_validation_preset(
    preset: &str,
) -> Result<engine::paired_merge::PairedReadValidationPreset, engine::EngineError> {
    match preset {
        "Loose" => Ok(engine::paired_merge::PairedReadValidationPreset::Loose),
        "Normal" => Ok(engine::paired_merge::PairedReadValidationPreset::Normal),
        "Strict" => Ok(engine::paired_merge::PairedReadValidationPreset::Strict),
        _ => Err(engine::EngineError::InvalidArgument(format!(
            "unknown paired-read validation preset: {preset}"
        ))),
    }
}

fn parse_overlap_tie_policy(
    policy: &str,
) -> Result<engine::paired_merge::PairedReadOverlapTiePolicy, engine::EngineError> {
    match policy {
        "Reject" => Ok(engine::paired_merge::PairedReadOverlapTiePolicy::Reject),
        "PreferFromStart" => Ok(engine::paired_merge::PairedReadOverlapTiePolicy::PreferFromStart),
        "PreferFromEnd" => Ok(engine::paired_merge::PairedReadOverlapTiePolicy::PreferFromEnd),
        _ => Err(engine::EngineError::InvalidArgument(format!(
            "unknown overlap tie policy: {policy}"
        ))),
    }
}

fn parse_merge_tie_policy(
    policy: &str,
) -> Result<engine::paired_merge::PairedReadMergeTiePolicy, engine::EngineError> {
    match policy {
        "PreferForward" => Ok(engine::paired_merge::PairedReadMergeTiePolicy::PreferForward),
        "PreferReverse" => Ok(engine::paired_merge::PairedReadMergeTiePolicy::PreferReverse),
        "EmitAmbiguous" => Ok(engine::paired_merge::PairedReadMergeTiePolicy::EmitAmbiguous),
        "RejectDisagreement" => {
            Ok(engine::paired_merge::PairedReadMergeTiePolicy::RejectDisagreement)
        }
        "PreferInteriorBase" => {
            Ok(engine::paired_merge::PairedReadMergeTiePolicy::PreferInteriorBase)
        }
        _ => Err(engine::EngineError::InvalidArgument(format!(
            "unknown merge tie policy: {policy}"
        ))),
    }
}

fn parse_validation_mode(mode: &str) -> Result<engine::ValidationMode, engine::EngineError> {
    match mode {
        "StrictDna" => Ok(engine::ValidationMode::StrictDna),
        "NormalDna" => Ok(engine::ValidationMode::NormalDna),
        "StrictRna" => Ok(engine::ValidationMode::StrictRna),
        "NormalRna" => Ok(engine::ValidationMode::NormalRna),
        "Protein" => Ok(engine::ValidationMode::Protein),
        _ => Err(engine::EngineError::InvalidArgument(format!(
            "unknown validation mode: {mode}"
        ))),
    }
}

#[wasm_bindgen]
pub struct WasmAlignmentBatch {
    pub count: u32,
    #[wasm_bindgen(getter_with_clone)]
    pub format: String,
    #[wasm_bindgen(getter_with_clone)]
    pub qname_data: Vec<u8>,
    #[wasm_bindgen(getter_with_clone)]
    pub qname_offsets: Vec<u32>,
    #[wasm_bindgen(getter_with_clone)]
    pub sequence_data: Vec<u8>,
    #[wasm_bindgen(getter_with_clone)]
    pub sequence_offsets: Vec<u32>,
    #[wasm_bindgen(getter_with_clone)]
    pub quality_data: Vec<u8>,
    #[wasm_bindgen(getter_with_clone)]
    pub quality_offsets: Vec<u32>,
    #[wasm_bindgen(getter_with_clone)]
    pub cigar_data: Vec<u8>,
    #[wasm_bindgen(getter_with_clone)]
    pub cigar_offsets: Vec<u32>,
    #[wasm_bindgen(getter_with_clone)]
    pub rname_data: Vec<u8>,
    #[wasm_bindgen(getter_with_clone)]
    pub rname_offsets: Vec<u32>,
    #[wasm_bindgen(getter_with_clone)]
    pub flags: Vec<u16>,
    #[wasm_bindgen(getter_with_clone)]
    pub positions: Vec<i32>,
    #[wasm_bindgen(getter_with_clone)]
    pub mapping_qualities: Vec<u8>,
}

impl From<engine::alignment::AlignmentBatch> for WasmAlignmentBatch {
    fn from(b: engine::alignment::AlignmentBatch) -> Self {
        Self {
            count: b.count,
            format: b.format.to_owned(),
            qname_data: b.qname_data,
            qname_offsets: b.qname_offsets,
            sequence_data: b.sequence_data,
            sequence_offsets: b.sequence_offsets,
            quality_data: b.quality_data,
            quality_offsets: b.quality_offsets,
            cigar_data: b.cigar_data,
            cigar_offsets: b.cigar_offsets,
            rname_data: b.rname_data,
            rname_offsets: b.rname_offsets,
            flags: b.flags,
            positions: b.positions,
            mapping_qualities: b.mapping_qualities,
        }
    }
}

#[wasm_bindgen]
pub struct WasmReferenceSequenceInfo {
    #[wasm_bindgen(getter_with_clone)]
    pub name: String,
    pub length: u32,
}

#[wasm_bindgen]
pub struct WasmAlignmentReader {
    inner: engine::alignment::AlignmentReader,
}

#[wasm_bindgen]
impl WasmAlignmentReader {
    #[wasm_bindgen(constructor)]
    pub fn new(data: &[u8]) -> Result<WasmAlignmentReader, JsValue> {
        let inner = engine::alignment::AlignmentReader::open_from_bytes(data.to_vec())
            .map_err(engine_error)?;
        Ok(Self { inner })
    }

    pub fn read_batch(&mut self, max_records: u32) -> Result<Option<WasmAlignmentBatch>, JsValue> {
        self.inner
            .read_batch(max_records)
            .map(|opt| opt.map(Into::into))
            .map_err(engine_error)
    }

    pub fn header_text(&self) -> Result<String, JsValue> {
        self.inner.header_text().map_err(engine_error)
    }

    pub fn reference_sequences(&self) -> Vec<WasmReferenceSequenceInfo> {
        self.inner
            .reference_sequences()
            .into_iter()
            .map(|r| WasmReferenceSequenceInfo {
                name: r.name,
                length: r.length,
            })
            .collect()
    }
}

#[wasm_bindgen]
pub struct WasmFastqBatch {
    pub count: u32,
    #[wasm_bindgen(getter_with_clone)]
    pub name_data: Vec<u8>,
    #[wasm_bindgen(getter_with_clone)]
    pub name_offsets: Vec<u32>,
    #[wasm_bindgen(getter_with_clone)]
    pub description_data: Vec<u8>,
    #[wasm_bindgen(getter_with_clone)]
    pub description_offsets: Vec<u32>,
    #[wasm_bindgen(getter_with_clone)]
    pub sequence_data: Vec<u8>,
    #[wasm_bindgen(getter_with_clone)]
    pub sequence_offsets: Vec<u32>,
    #[wasm_bindgen(getter_with_clone)]
    pub quality_data: Vec<u8>,
    #[wasm_bindgen(getter_with_clone)]
    pub quality_offsets: Vec<u32>,
}

impl From<engine::fastq::FastqBatch> for WasmFastqBatch {
    fn from(b: engine::fastq::FastqBatch) -> Self {
        Self {
            count: b.count,
            name_data: b.name_data,
            name_offsets: b.name_offsets,
            description_data: b.description_data,
            description_offsets: b.description_offsets,
            sequence_data: b.sequence_data,
            sequence_offsets: b.sequence_offsets,
            quality_data: b.quality_data,
            quality_offsets: b.quality_offsets,
        }
    }
}

#[wasm_bindgen]
pub struct WasmFastqSequenceSorter {
    inner: engine::sequence_sort::MemorySequenceSorter,
}

#[wasm_bindgen]
impl WasmFastqSequenceSorter {
    #[wasm_bindgen(constructor)]
    #[allow(
        clippy::needless_pass_by_value,
        reason = "wasm-bindgen takes optional JS strings by value"
    )]
    pub fn new(
        fasta: bool,
        descending: bool,
        dedup: Option<String>,
        by: &str,
        quality_encoding: &str,
    ) -> Result<WasmFastqSequenceSorter, JsValue> {
        let dedup = dedup
            .as_deref()
            .map(engine::sequence_sort::DedupBy::parse)
            .transpose()
            .map_err(engine_error)?;
        let format = if fasta {
            engine::sequence_sort::SortFormat::Fasta
        } else {
            engine::sequence_sort::SortFormat::Fastq
        };
        let by =
            engine::sequence_sort::SortBy::parse(by, quality_encoding).map_err(engine_error)?;
        Ok(Self {
            inner: engine::sequence_sort::MemorySequenceSorter::new(format, by, descending, dedup)
                .map_err(engine_error)?,
        })
    }

    #[allow(
        clippy::too_many_arguments,
        reason = "Match the packed FASTQ column ABI"
    )]
    pub fn push_batch(
        &mut self,
        name_data: Vec<u8>,
        name_offsets: Vec<u32>,
        description_data: Vec<u8>,
        description_offsets: Vec<u32>,
        sequence_data: Vec<u8>,
        sequence_offsets: Vec<u32>,
        quality_data: Vec<u8>,
        quality_offsets: Vec<u32>,
        count: u32,
    ) -> Result<(), JsValue> {
        self.inner
            .push_batch(engine::fastq::FastqBatch {
                count,
                name_data,
                name_offsets,
                description_data,
                description_offsets,
                sequence_data,
                sequence_offsets,
                quality_data,
                quality_offsets,
            })
            .map_err(engine_error)
    }

    pub fn finish_input(&mut self) -> Result<(), JsValue> {
        self.inner.finish_input().map_err(engine_error)
    }

    pub fn read_batch(&mut self, max_records: u32) -> Result<Option<WasmFastqBatch>, JsValue> {
        self.inner
            .read_batch(max_records)
            .map(|batch| batch.map(Into::into))
            .map_err(engine_error)
    }
}

#[wasm_bindgen]
pub struct WasmPairBatch {
    #[wasm_bindgen(getter_with_clone)]
    pub pair_id_data: Vec<u8>,
    #[wasm_bindgen(getter_with_clone)]
    pub pair_id_offsets: Vec<u32>,
    #[wasm_bindgen(getter_with_clone)]
    pub r1_present: Vec<u8>,
    #[wasm_bindgen(getter_with_clone)]
    pub r2_present: Vec<u8>,
    #[wasm_bindgen(getter_with_clone)]
    pub r1_description_present: Vec<u8>,
    #[wasm_bindgen(getter_with_clone)]
    pub r2_description_present: Vec<u8>,
    #[wasm_bindgen(getter_with_clone)]
    pub r1_encoding: Vec<u8>,
    #[wasm_bindgen(getter_with_clone)]
    pub r2_encoding: Vec<u8>,
    r1: Option<engine::fastq::FastqBatch>,
    r2: Option<engine::fastq::FastqBatch>,
}
#[wasm_bindgen]
impl WasmPairBatch {
    pub fn take_r1(&mut self) -> Option<WasmFastqBatch> {
        self.r1.take().map(Into::into)
    }
    pub fn take_r2(&mut self) -> Option<WasmFastqBatch> {
        self.r2.take().map(Into::into)
    }
}
impl From<engine::sequence_sort::PairBatch> for WasmPairBatch {
    fn from(b: engine::sequence_sort::PairBatch) -> Self {
        Self {
            pair_id_data: b.pair_id_data,
            pair_id_offsets: b.pair_id_offsets,
            r1_present: b.r1_present,
            r2_present: b.r2_present,
            r1_description_present: b.r1_description_present,
            r2_description_present: b.r2_description_present,
            r1_encoding: b.r1_encoding,
            r2_encoding: b.r2_encoding,
            r1: Some(b.r1),
            r2: Some(b.r2),
        }
    }
}
#[wasm_bindgen]
pub struct WasmPairedSequenceSorter {
    inner: engine::sequence_sort::PairedSequenceSorter,
}
#[wasm_bindgen]
impl WasmPairedSequenceSorter {
    #[wasm_bindgen(constructor)]
    pub fn new(descending: bool) -> Self {
        Self {
            inner: engine::sequence_sort::PairedSequenceSorter::memory(descending),
        }
    }
    #[allow(clippy::too_many_arguments)]
    pub fn push_batch(
        &mut self,
        pair_id_data: Vec<u8>,
        pair_id_offsets: Vec<u32>,
        r1_present: Vec<u8>,
        r2_present: Vec<u8>,
        r1_description_present: Vec<u8>,
        r2_description_present: Vec<u8>,
        r1_encoding: Vec<u8>,
        r2_encoding: Vec<u8>,
        r1_name_data: Vec<u8>,
        r1_name_offsets: Vec<u32>,
        r1_description_data: Vec<u8>,
        r1_description_offsets: Vec<u32>,
        r1_sequence_data: Vec<u8>,
        r1_sequence_offsets: Vec<u32>,
        r1_quality_data: Vec<u8>,
        r1_quality_offsets: Vec<u32>,
        r2_name_data: Vec<u8>,
        r2_name_offsets: Vec<u32>,
        r2_description_data: Vec<u8>,
        r2_description_offsets: Vec<u32>,
        r2_sequence_data: Vec<u8>,
        r2_sequence_offsets: Vec<u32>,
        r2_quality_data: Vec<u8>,
        r2_quality_offsets: Vec<u32>,
        count: u32,
    ) -> Result<(), JsValue> {
        self.inner
            .push_batch(engine::sequence_sort::PairBatch {
                pair_id_data,
                pair_id_offsets,
                r1_present,
                r2_present,
                r1_description_present,
                r2_description_present,
                r1_encoding,
                r2_encoding,
                r1: engine::fastq::FastqBatch {
                    count,
                    name_data: r1_name_data,
                    name_offsets: r1_name_offsets,
                    description_data: r1_description_data,
                    description_offsets: r1_description_offsets,
                    sequence_data: r1_sequence_data,
                    sequence_offsets: r1_sequence_offsets,
                    quality_data: r1_quality_data,
                    quality_offsets: r1_quality_offsets,
                },
                r2: engine::fastq::FastqBatch {
                    count,
                    name_data: r2_name_data,
                    name_offsets: r2_name_offsets,
                    description_data: r2_description_data,
                    description_offsets: r2_description_offsets,
                    sequence_data: r2_sequence_data,
                    sequence_offsets: r2_sequence_offsets,
                    quality_data: r2_quality_data,
                    quality_offsets: r2_quality_offsets,
                },
            })
            .map_err(engine_error)
    }
    pub fn finish_input(&mut self) -> Result<(), JsValue> {
        self.inner.finish_input().map_err(engine_error)
    }
    pub fn read_batch(&mut self, limit: u32) -> Result<Option<WasmPairBatch>, JsValue> {
        self.inner
            .read_batch(limit as usize)
            .map(|v| v.map(Into::into))
            .map_err(engine_error)
    }
    pub fn close(&mut self) {
        self.inner.close();
    }
}

#[wasm_bindgen]
pub struct WasmFastqReader {
    inner: engine::fastq::FastqReader,
}

#[wasm_bindgen]
impl WasmFastqReader {
    #[wasm_bindgen(constructor)]
    pub fn new(data: &[u8]) -> Result<WasmFastqReader, JsValue> {
        let inner =
            engine::fastq::FastqReader::open_from_bytes(data.to_vec()).map_err(engine_error)?;
        Ok(Self { inner })
    }

    pub fn read_batch(
        &mut self,
        max_records: f64,
        target_bytes: f64,
    ) -> Result<Option<WasmFastqBatch>, JsValue> {
        let (max_records, target_bytes) =
            engine::fastq::checked_batch_limits(max_records, target_bytes).map_err(engine_error)?;
        self.inner
            .read_batch(max_records, target_bytes)
            .map(|opt| opt.map(Into::into))
            .map_err(engine_error)
    }
}

#[wasm_bindgen]
pub struct WasmFastaBatch {
    pub count: u32,
    #[wasm_bindgen(getter_with_clone)]
    pub name_data: Vec<u8>,
    #[wasm_bindgen(getter_with_clone)]
    pub name_offsets: Vec<u32>,
    #[wasm_bindgen(getter_with_clone)]
    pub description_data: Vec<u8>,
    #[wasm_bindgen(getter_with_clone)]
    pub description_offsets: Vec<u32>,
    #[wasm_bindgen(getter_with_clone)]
    pub sequence_data: Vec<u8>,
    #[wasm_bindgen(getter_with_clone)]
    pub sequence_offsets: Vec<u32>,
}

impl From<engine::fasta::FastaBatch> for WasmFastaBatch {
    fn from(b: engine::fasta::FastaBatch) -> Self {
        Self {
            count: b.count,
            name_data: b.name_data,
            name_offsets: b.name_offsets,
            description_data: b.description_data,
            description_offsets: b.description_offsets,
            sequence_data: b.sequence_data,
            sequence_offsets: b.sequence_offsets,
        }
    }
}

#[wasm_bindgen]
pub struct WasmFastaReader {
    inner: engine::fasta::FastaReader,
}

#[wasm_bindgen]
impl WasmFastaReader {
    #[wasm_bindgen(constructor)]
    pub fn new(data: &[u8]) -> Result<WasmFastaReader, JsValue> {
        let inner =
            engine::fasta::FastaReader::open_from_bytes(data.to_vec()).map_err(engine_error)?;
        Ok(Self { inner })
    }

    pub fn read_batch(&mut self, max_records: u32) -> Result<Option<WasmFastaBatch>, JsValue> {
        self.inner
            .read_batch(max_records)
            .map(|opt| opt.map(Into::into))
            .map_err(engine_error)
    }
}

#[wasm_bindgen]
pub struct WasmFastqWriter {
    inner: Option<engine::fastq::FastqWriter>,
}

#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
impl WasmFastqWriter {
    #[wasm_bindgen(constructor)]
    pub fn new(compress: bool) -> WasmFastqWriter {
        Self {
            inner: Some(engine::fastq::FastqWriter::open_to_bytes(compress)),
        }
    }

    pub fn write_batch(
        &mut self,
        name_data: &[u8],
        name_offsets: &[u32],
        description_data: &[u8],
        description_offsets: &[u32],
        sequence_data: &[u8],
        sequence_offsets: &[u32],
        quality_data: &[u8],
        quality_offsets: &[u32],
        count: f64,
    ) -> Result<(), JsValue> {
        let w = self
            .inner
            .as_mut()
            .ok_or_else(closed_fastq_writer)
            .map_err(engine_error)?;
        let count = engine::fastq::checked_batch_count(count).map_err(engine_error)?;
        let batch = engine::fastq::FastqBatchRef {
            count,
            name: (name_data, name_offsets),
            description: (description_data, description_offsets),
            sequence: (sequence_data, sequence_offsets),
            quality: (quality_data, quality_offsets),
        };
        w.write_batch_ref(&batch).map_err(engine_error)
    }

    pub fn finish(&mut self) -> Result<Option<Vec<u8>>, JsValue> {
        let w = self
            .inner
            .take()
            .ok_or_else(closed_fastq_writer)
            .map_err(engine_error)?;
        w.finish().map_err(engine_error)
    }
}

#[wasm_bindgen]
pub struct WasmFastaWriter {
    inner: Option<engine::fasta::FastaWriter>,
}

#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
impl WasmFastaWriter {
    #[wasm_bindgen(constructor)]
    pub fn new(compress: bool, line_width: u32) -> WasmFastaWriter {
        Self {
            inner: Some(engine::fasta::FastaWriter::open_to_bytes(
                compress, line_width,
            )),
        }
    }

    pub fn write_batch(
        &mut self,
        name_data: &[u8],
        name_offsets: Vec<u32>,
        description_data: &[u8],
        description_offsets: Vec<u32>,
        sequence_data: &[u8],
        sequence_offsets: Vec<u32>,
        count: u32,
    ) -> Result<(), JsValue> {
        let w = self
            .inner
            .as_mut()
            .ok_or_else(finished_fasta_writer)
            .map_err(engine_error)?;
        let batch = engine::fasta::FastaBatch {
            count,
            name_data: name_data.to_vec(),
            name_offsets,
            description_data: description_data.to_vec(),
            description_offsets,
            sequence_data: sequence_data.to_vec(),
            sequence_offsets,
        };
        w.write_batch(&batch).map_err(engine_error)
    }

    pub fn finish(&mut self) -> Result<Option<Vec<u8>>, JsValue> {
        let w = self
            .inner
            .take()
            .ok_or_else(finished_fasta_writer)
            .map_err(engine_error)?;
        w.finish().map_err(engine_error)
    }
}
