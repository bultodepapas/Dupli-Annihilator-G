use crate::cancel::{CancelCheck, Canceled, NoCancel};
use crate::config::{output_metadata, output_parent, Config, ConfigError};
use anyhow::Context;
use std::fs::File;
use std::io::{self, BufWriter, Write};
use std::path::{Path, PathBuf};
use tempfile::{Builder, TempDir, TempPath};

struct StagedOutput {
    path: TempPath,
    _directory: TempDir,
    destination: PathBuf,
    allow_overwrite: bool,
}

pub struct OutputWriter {
    writer: BufWriter<File>,
    sep: Vec<u8>,
    is_first: bool,
    staged: Option<StagedOutput>,
}

impl OutputWriter {
    pub fn create(path: &Path, sep: String) -> std::io::Result<Self> {
        Self::with_capacity(path, sep, 64 * 1024)
    }

    pub fn with_capacity(path: &Path, sep: String, capacity: usize) -> std::io::Result<Self> {
        let file = File::create(path)?;
        Ok(Self {
            writer: BufWriter::with_capacity(capacity, file),
            sep: sep.into_bytes(),
            is_first: true,
            staged: None,
        })
    }

    /// Stage the complete result on the destination filesystem before publishing it.
    pub fn for_config(config: &Config) -> anyhow::Result<Self> {
        config.validate_output_path()?;
        let destination = config.output.clone();
        let parent = output_parent(&destination);
        let mut directory_builder = Builder::new();
        let mut file_builder = Builder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            directory_builder.permissions(std::fs::Permissions::from_mode(0o700));
            file_builder.permissions(std::fs::Permissions::from_mode(0o666));
        }
        let directory = directory_builder
            .prefix(".dupli-output-")
            .tempdir_in(parent)
            .with_context(|| format!("cannot stage output in {}", parent.display()))?;
        let (file, path) = file_builder
            .prefix("result-")
            .tempfile_in(directory.path())?
            .into_parts();
        Ok(Self {
            writer: BufWriter::with_capacity(64 * 1024, file),
            sep: config.output_separator.as_bytes().to_vec(),
            is_first: true,
            staged: Some(StagedOutput {
                path,
                _directory: directory,
                destination,
                allow_overwrite: config.allow_overwrite,
            }),
        })
    }

    pub fn write_token(&mut self, token: &str) -> std::io::Result<()> {
        if self.is_first {
            self.is_first = false;
        } else {
            self.writer.write_all(&self.sep)?;
        }
        self.writer.write_all(token.as_bytes())
    }

    pub fn finish(mut self) -> std::io::Result<()> {
        if self.staged.is_none() {
            return self.writer.flush();
        }
        self.finish_with_cancel(&NoCancel)
            .map(|_| ())
            .map_err(|err| match err.downcast::<io::Error>() {
                Ok(err) => err,
                Err(err) => io::Error::other(err),
            })
    }

    /// Flush and publish the staged file, returning its committed byte count.
    pub fn finish_with_cancel(mut self, cancel: &impl CancelCheck) -> anyhow::Result<u64> {
        if cancel.is_canceled() {
            return Err(Canceled.into());
        }
        self.writer.flush()?;
        let bytes = self.writer.get_ref().metadata()?.len();
        if let Some(staged) = self.staged.take() {
            let destination = &staged.destination;
            if let Some(metadata) = output_metadata(destination)? {
                if !staged.allow_overwrite {
                    return Err(ConfigError::OutputExists(destination.clone()).into());
                }
                if !metadata.is_file() {
                    return Err(ConfigError::InvalidOutputFile(destination.clone()).into());
                }
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let permissions =
                        std::fs::Permissions::from_mode(metadata.permissions().mode() & 0o777);
                    self.writer.get_ref().set_permissions(permissions)?;
                }
            }
            self.writer.get_ref().sync_all()?;
            // Keep the staging directory alive until the rename has completed.
            drop(self.writer);
            if !cancel.begin_commit() {
                return Err(Canceled.into());
            }
            if staged.allow_overwrite {
                staged.path.persist(destination).map_err(|err| err.error)
            } else {
                staged
                    .path
                    .persist_noclobber(destination)
                    .map_err(|err| err.error)
            }
            .map_err(|err| {
                if !staged.allow_overwrite && err.kind() == io::ErrorKind::AlreadyExists {
                    anyhow::Error::from(ConfigError::OutputExists(destination.clone()))
                } else {
                    anyhow::Error::from(err)
                        .context(format!("cannot publish output: {}", destination.display()))
                }
            })?;
        }
        Ok(bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::is_canceled_error;
    use std::fs;

    struct CancelBeforeCommit;

    impl CancelCheck for CancelBeforeCommit {
        fn begin_commit(&self) -> bool {
            false
        }
    }

    struct DestinationCreatedAtCommit(PathBuf);

    impl CancelCheck for DestinationCreatedAtCommit {
        fn begin_commit(&self) -> bool {
            fs::write(&self.0, b"other writer").unwrap();
            true
        }
    }

    #[test]
    fn no_clobber_preserves_a_destination_created_during_publication() {
        let dir = tempfile::tempdir().unwrap();
        let output = dir.path().join("result.txt");
        let config = Config {
            output: output.clone(),
            allow_overwrite: false,
            ..Config::default()
        };
        let mut writer = OutputWriter::for_config(&config).unwrap();
        writer.write_token("this writer").unwrap();
        assert!(!output.exists());
        let err = writer
            .finish_with_cancel(&DestinationCreatedAtCommit(output.clone()))
            .unwrap_err();
        assert!(matches!(
            err.downcast_ref::<ConfigError>(),
            Some(ConfigError::OutputExists(_))
        ));
        assert_eq!(fs::read(output).unwrap(), b"other writer");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn cancellation_at_commit_preserves_approved_replacement() {
        let dir = tempfile::tempdir().unwrap();
        let output = dir.path().join("result.txt");
        fs::write(&output, b"previous").unwrap();
        let config = Config {
            output: output.clone(),
            ..Config::default()
        };
        let mut writer = OutputWriter::for_config(&config).unwrap();
        writer.write_token("next").unwrap();
        assert!(is_canceled_error(
            &writer.finish_with_cancel(&CancelBeforeCommit).unwrap_err()
        ));
        assert_eq!(fs::read(output).unwrap(), b"previous");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn failed_publication_preserves_approved_replacement() {
        let dir = tempfile::tempdir().unwrap();
        let output = dir.path().join("result.txt");
        fs::write(&output, b"previous").unwrap();
        let config = Config {
            output: output.clone(),
            ..Config::default()
        };
        let mut writer = OutputWriter::for_config(&config).unwrap();
        writer.write_token("next").unwrap();
        fs::remove_file(&writer.staged.as_ref().unwrap().path).unwrap();
        assert!(writer.finish_with_cancel(&NoCancel).is_err());
        assert_eq!(fs::read(output).unwrap(), b"previous");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn replacement_preserves_unix_mode_and_reports_committed_bytes() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let output = dir.path().join("result.txt");
        fs::write(&output, b"previous").unwrap();
        fs::set_permissions(&output, fs::Permissions::from_mode(0o640)).unwrap();
        let config = Config {
            output: output.clone(),
            ..Config::default()
        };
        let mut writer = OutputWriter::for_config(&config).unwrap();
        writer.write_token("a").unwrap();
        writer.write_token("ñ").unwrap();
        assert_eq!(writer.finish_with_cancel(&NoCancel).unwrap(), 4);
        assert_eq!(fs::read(&output).unwrap(), "a\nñ".as_bytes());
        assert_eq!(
            fs::metadata(output).unwrap().permissions().mode() & 0o777,
            0o640
        );
    }
}
