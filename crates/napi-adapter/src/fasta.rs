//! Napi wrapper for the engine's FASTA reader.

use genotype_engine as engine;
use napi::bindgen_prelude::*;
use napi_derive::napi;

use crate::interop::{engine_error, finished_fasta_writer};

#[napi(object)]
pub struct FastaBatch {
    pub count: u32,
    pub name_data: Buffer,
    pub name_offsets: Vec<u32>,
    pub description_data: Buffer,
    pub description_offsets: Vec<u32>,
    pub sequence_data: Buffer,
    pub sequence_offsets: Vec<u32>,
}

impl From<engine::fasta::FastaBatch> for FastaBatch {
    fn from(b: engine::fasta::FastaBatch) -> Self {
        Self {
            count: b.count,
            name_data: b.name_data.into(),
            name_offsets: b.name_offsets,
            description_data: b.description_data.into(),
            description_offsets: b.description_offsets,
            sequence_data: b.sequence_data.into(),
            sequence_offsets: b.sequence_offsets,
        }
    }
}

#[napi]
pub struct FastaReader {
    inner: engine::fasta::FastaReader,
}

#[napi]
impl FastaReader {
    #[napi(factory)]
    #[allow(clippy::needless_pass_by_value)]
    pub fn open(env: Env, path: String) -> napi::Result<Self> {
        let inner = engine::fasta::FastaReader::open_from_path(&path)
            .map_err(|error| engine_error(env, error))?;
        Ok(Self { inner })
    }

    #[napi(factory)]
    #[allow(clippy::needless_pass_by_value)]
    pub fn open_bytes(env: Env, data: Buffer) -> napi::Result<Self> {
        let inner = engine::fasta::FastaReader::open_from_bytes(data.to_vec())
            .map_err(|error| engine_error(env, error))?;
        Ok(Self { inner })
    }

    #[napi]
    pub fn read_batch(&mut self, env: Env, max_records: u32) -> napi::Result<Option<FastaBatch>> {
        self.inner
            .read_batch(max_records)
            .map(|opt| opt.map(Into::into))
            .map_err(|error| engine_error(env, error))
    }
}

#[napi]
pub struct FastaWriter {
    inner: Option<engine::fasta::FastaWriter>,
}

#[napi]
impl FastaWriter {
    #[napi(factory)]
    #[allow(clippy::needless_pass_by_value)]
    pub fn open(env: Env, path: String, compress: bool, line_width: u32) -> napi::Result<Self> {
        let inner = engine::fasta::FastaWriter::open_to_path(&path, compress, line_width)
            .map_err(|error| engine_error(env, error))?;
        Ok(Self { inner: Some(inner) })
    }

    #[napi(factory)]
    pub fn open_bytes(compress: bool, line_width: u32) -> Self {
        Self {
            inner: Some(engine::fasta::FastaWriter::open_to_bytes(
                compress, line_width,
            )),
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
        count: u32,
    ) -> napi::Result<()> {
        let w = self
            .inner
            .as_mut()
            .ok_or_else(finished_fasta_writer)
            .map_err(|error| engine_error(env, error))?;
        let batch = engine::fasta::FastaBatch {
            count,
            name_data: name_data.to_vec(),
            name_offsets: name_offsets.to_vec(),
            description_data: description_data.to_vec(),
            description_offsets: description_offsets.to_vec(),
            sequence_data: sequence_data.to_vec(),
            sequence_offsets: sequence_offsets.to_vec(),
        };
        w.write_batch(&batch)
            .map_err(|error| engine_error(env, error))
    }

    #[napi]
    pub fn finish(&mut self, env: Env) -> napi::Result<Option<Buffer>> {
        let w = self
            .inner
            .take()
            .ok_or_else(finished_fasta_writer)
            .map_err(|error| engine_error(env, error))?;
        w.finish()
            .map(|opt| opt.map(Into::into))
            .map_err(|error| engine_error(env, error))
    }
}
