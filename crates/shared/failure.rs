use std::error::Error;

use genotype_engine::EngineError;

pub(super) const VERSION: u32 = 1;

pub(super) struct Failure {
    pub(super) message: String,
    pub(super) kind: Kind,
}

pub(super) enum Kind {
    InvalidOffsets,
    InvalidArgument,
    Io(IoFailure),
    SequenceSort,
}

impl Kind {
    pub(super) fn code(&self) -> Option<&'static str> {
        match self {
            Self::InvalidOffsets => Some("InvalidOffsets"),
            Self::InvalidArgument => Some("InvalidArgument"),
            Self::Io(_) => Some("Io"),
            // Sorter worker failures have no corresponding v1 code.
            Self::SequenceSort => None,
        }
    }
}

pub(super) struct IoFailure {
    pub(super) context: String,
    pub(super) kind: String,
    pub(super) raw_os_code: Option<i32>,
    pub(super) sources: Vec<String>,
}

impl From<EngineError> for Failure {
    fn from(error: EngineError) -> Self {
        let message = error.to_string();
        let kind = match error {
            EngineError::InvalidOffsets(_) => Kind::InvalidOffsets,
            EngineError::InvalidArgument(_) => Kind::InvalidArgument,
            EngineError::Io { context, source } => {
                let mut sources = Vec::new();
                let mut current: Option<&(dyn Error + 'static)> = Some(&source);
                while let Some(cause) = current {
                    sources.push(cause.to_string());
                    current = cause.source();
                }
                Kind::Io(IoFailure {
                    context,
                    kind: format!("{:?}", source.kind()),
                    raw_os_code: source.raw_os_error(),
                    sources,
                })
            }
            EngineError::SequenceSort(_) => Kind::SequenceSort,
        };
        Self { message, kind }
    }
}

pub(crate) fn closed_fastq_writer() -> EngineError {
    EngineError::InvalidArgument("writer already finished or disposed".into())
}

pub(crate) fn finished_fasta_writer() -> EngineError {
    EngineError::InvalidArgument("writer already finished".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fmt, io};

    #[derive(Debug)]
    struct Outer(io::Error);

    impl fmt::Display for Outer {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("outer")
        }
    }

    impl Error for Outer {
        fn source(&self) -> Option<&(dyn Error + 'static)> {
            Some(&self.0)
        }
    }

    #[test]
    fn projects_io_with_nested_sources() {
        let error = EngineError::Io {
            context: "read".into(),
            source: io::Error::new(
                io::ErrorKind::InvalidData,
                Outer(io::Error::new(io::ErrorKind::UnexpectedEof, "leaf")),
            ),
        };
        let failure = Failure::from(error);
        assert_eq!(failure.kind.code(), Some("Io"));
        assert_eq!(failure.message, "[io] read: outer");
        let Kind::Io(details) = failure.kind else {
            panic!("expected I/O diagnostics")
        };
        assert_eq!(details.context, "read");
        assert_eq!(details.kind, "InvalidData");
        assert_eq!(details.raw_os_code, None);
        assert_eq!(details.sources, ["outer", "leaf"]);
    }

    #[test]
    fn preserves_signed_os_codes() {
        let error = EngineError::Io {
            context: "open".into(),
            source: io::Error::from_raw_os_error(-42),
        };
        let Kind::Io(details) = Failure::from(error).kind else {
            panic!("expected I/O diagnostics")
        };
        assert_eq!(details.raw_os_code, Some(-42));
    }

    #[test]
    fn distinguishes_validation_errors_and_leaves_sort_failures_plain() {
        let errors = [
            (
                EngineError::InvalidOffsets("bad".into()),
                Some("InvalidOffsets"),
            ),
            (
                EngineError::InvalidArgument("bad".into()),
                Some("InvalidArgument"),
            ),
            (
                EngineError::SequenceSort(Box::new(io::Error::other("bad"))),
                None,
            ),
        ];
        for (error, code) in errors {
            let message = error.to_string();
            let failure = Failure::from(error);
            assert_eq!(failure.kind.code(), code);
            assert_eq!(failure.message, message);
        }
    }
}
