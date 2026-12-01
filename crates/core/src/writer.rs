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

/// Buffers a complete output beside its destination. Call `finish` to publish it.
/// Dropping an unfinished writer discards its staged output.
#[must_use = "call finish to publish the output"]
pub struct OutputWriter {
    writer: BufWriter<File>,
    sep: Vec<u8>,
    is_first: bool,
    staged: StagedOutput,
}

impl OutputWriter {
    pub fn create(path: &Path, sep: String) -> std::io::Result<Self> {
        Self::with_capacity(path, sep, 64 * 1024)
    }

    pub fn with_capacity(path: &Path, sep: String, capacity: usize) -> std::io::Result<Self> {
        let config = Config {
            output: path.to_path_buf(),
            output_separator: sep,
            allow_overwrite: true,
            ..Config::default()
        };
        Self::from_config(&config, capacity).map_err(as_io_error)
    }

    /// Stage the complete result on the destination filesystem before publishing it.
    pub fn for_config(config: &Config) -> anyhow::Result<Self> {
        Self::from_config(config, 64 * 1024)
    }

    fn from_config(config: &Config, capacity: usize) -> anyhow::Result<Self> {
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
            writer: BufWriter::with_capacity(capacity, file),
            sep: config.output_separator.as_bytes().to_vec(),
            is_first: true,
            staged: StagedOutput {
                path,
                _directory: directory,
                destination,
                allow_overwrite: config.allow_overwrite,
            },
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

    pub fn finish(self) -> std::io::Result<()> {
        self.finish_with_cancel(&NoCancel)
            .map(|_| ())
            .map_err(as_io_error)
    }

    /// Flush and publish the staged file, returning its committed byte count.
    pub fn finish_with_cancel(mut self, cancel: &impl CancelCheck) -> anyhow::Result<u64> {
        if cancel.is_canceled() {
            return Err(Canceled.into());
        }
        self.writer.flush()?;
        let bytes = self.writer.get_ref().metadata()?.len();
        let destination = &self.staged.destination;
        if let Some(metadata) = output_metadata(destination)? {
            if !self.staged.allow_overwrite {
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
        if self.staged.allow_overwrite {
            self.staged
                .path
                .persist(destination)
                .map_err(|err| err.error)
        } else {
            self.staged
                .path
                .persist_noclobber(destination)
                .map_err(|err| err.error)
        }
        .map_err(|err| {
            if !self.staged.allow_overwrite && err.kind() == io::ErrorKind::AlreadyExists {
                anyhow::Error::from(ConfigError::OutputExists(destination.clone()))
            } else {
                anyhow::Error::from(err)
                    .context(format!("cannot publish output: {}", destination.display()))
            }
        })?;
        Ok(bytes)
    }
}

fn as_io_error(err: anyhow::Error) -> io::Error {
    match err.downcast::<io::Error>() {
        Ok(err) => err,
        Err(err) => io::Error::other(err),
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

    #[test]
    fn public_writer_constructors_publish_only_on_finish() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("words.txt");
        fs::write(&path, "original").unwrap();
        let mut unfinished = OutputWriter::create(&path, ",".into()).unwrap();
        unfinished.write_token("discarded").unwrap();
        drop(unfinished);
        assert_eq!(fs::read(&path).unwrap(), b"original");
        let mut replacement = OutputWriter::with_capacity(&path, ",".into(), 1).unwrap();
        replacement.write_token("a").unwrap();
        replacement.write_token("b").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"original");
        replacement.finish().unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"a,b");
    }

    #[cfg(windows)]
    #[test]
    fn locked_destination_keeps_its_original_contents() {
        use std::os::windows::fs::OpenOptionsExt;

        let dir = tempfile::tempdir().unwrap();
        let output = dir.path().join("result.txt");
        fs::write(&output, b"original").unwrap();
        let config = Config {
            output: output.clone(),
            ..Config::default()
        };
        let mut writer = OutputWriter::for_config(&config).unwrap();
        writer.write_token("replacement").unwrap();
        // Simulate an editor that allows readers but denies deletion/rename.
        let editor = fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(&output)
            .unwrap();
        assert!(writer.finish_with_cancel(&NoCancel).is_err());
        drop(editor);
        assert_eq!(fs::read(output).unwrap(), b"original");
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
        fs::remove_file(&writer.staged.path).unwrap();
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
