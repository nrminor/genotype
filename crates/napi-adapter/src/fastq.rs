//! Napi wrappers for the engine's FASTQ reader and writer.

use genotype_engine as engine;
use napi::bindgen_prelude::*;
use napi_derive::napi;

use crate::interop::{closed_fastq_writer, engine_error};

#[napi(object)]
pub struct FastqBatch {
    pub count: u32,
    pub name_data: Buffer,
    pub name_offsets: Vec<u32>,
    pub description_data: Buffer,
    pub description_offsets: Vec<u32>,
    pub sequence_data: Buffer,
    pub sequence_offsets: Vec<u32>,
    pub quality_data: Buffer,
    pub quality_offsets: Vec<u32>,
}

impl From<engine::fastq::FastqBatch> for FastqBatch {
    fn from(b: engine::fastq::FastqBatch) -> Self {
        Self {
            count: b.count,
            name_data: b.name_data.into(),
            name_offsets: b.name_offsets,
            description_data: b.description_data.into(),
            description_offsets: b.description_offsets,
            sequence_data: b.sequence_data.into(),
            sequence_offsets: b.sequence_offsets,
            quality_data: b.quality_data.into(),
            quality_offsets: b.quality_offsets,
        }
    }
}

#[napi]
pub struct FastqReader {
    inner: Option<engine::fastq::FastqReader>,
}

#[napi]
impl FastqReader {
    #[napi(factory)]
    #[allow(clippy::needless_pass_by_value)]
    pub fn open(env: Env, path: String) -> napi::Result<Self> {
        let inner = engine::fastq::FastqReader::open_from_path(&path)
            .map_err(|error| engine_error(env, error))?;
        Ok(Self { inner: Some(inner) })
    }

    #[napi(factory)]
    #[allow(clippy::needless_pass_by_value)]
    pub fn open_bytes(env: Env, data: Buffer) -> napi::Result<Self> {
        let inner = engine::fastq::FastqReader::open_from_bytes(data.to_vec())
            .map_err(|error| engine_error(env, error))?;
        Ok(Self { inner: Some(inner) })
    }

    #[napi]
    pub fn read_batch(
        &mut self,
        env: Env,
        max_records: f64,
        target_bytes: f64,
    ) -> napi::Result<Option<FastqBatch>> {
        let reader = self.inner.as_mut().ok_or_else(|| {
            engine_error(
                env,
                engine::EngineError::InvalidArgument("reader already disposed".into()),
            )
        })?;
        let (max_records, target_bytes) =
            engine::fastq::checked_batch_limits(max_records, target_bytes)
                .map_err(|error| engine_error(env, error))?;
        reader
            .read_batch(max_records, target_bytes)
            .map(|opt| opt.map(Into::into))
            .map_err(|error| engine_error(env, error))
    }

    #[napi]
    pub fn dispose(&mut self) {
        drop(self.inner.take());
    }
}

#[napi]
pub struct FastqWriter {
    inner: Option<engine::fastq::FastqWriter>,
}

#[napi]
impl FastqWriter {
    #[napi(factory)]
    #[allow(clippy::needless_pass_by_value)]
    pub fn open(env: Env, path: String, compress: bool) -> napi::Result<Self> {
        let inner = engine::fastq::FastqWriter::open_to_path(&path, compress)
            .map_err(|error| engine_error(env, error))?;
        Ok(Self { inner: Some(inner) })
    }

    #[napi(factory)]
    pub fn open_bytes(compress: bool) -> Self {
        Self {
            inner: Some(engine::fastq::FastqWriter::open_to_bytes(compress)),
        }
    }

    #[napi]
    #[allow(clippy::too_many_arguments)]
    pub fn write_batch(
        &mut self,
        env: Env,
        name_data: &[u8],
        name_offsets: &[u32],
        description_data: &[u8],
        description_offsets: &[u32],
        sequence_data: &[u8],
        sequence_offsets: &[u32],
        quality_data: &[u8],
        quality_offsets: &[u32],
        count: f64,
    ) -> napi::Result<()> {
        let w = self
            .inner
            .as_mut()
            .ok_or_else(closed_fastq_writer)
            .map_err(|error| engine_error(env, error))?;
        let count =
            engine::fastq::checked_batch_count(count).map_err(|error| engine_error(env, error))?;
        let batch = engine::fastq::FastqBatchRef {
            count,
            name: (name_data, name_offsets),
            description: (description_data, description_offsets),
            sequence: (sequence_data, sequence_offsets),
            quality: (quality_data, quality_offsets),
        };
        w.write_batch_ref(&batch)
            .map_err(|error| engine_error(env, error))
    }

    #[napi]
    pub fn finish(&mut self, env: Env) -> napi::Result<Option<Buffer>> {
        let w = self
            .inner
            .take()
            .ok_or_else(closed_fastq_writer)
            .map_err(|error| engine_error(env, error))?;
        w.finish()
            .map(|opt| opt.map(Into::into))
            .map_err(|error| engine_error(env, error))
    }

    #[napi]
    pub fn dispose(&mut self) {
        drop(self.inner.take());
    }
}
