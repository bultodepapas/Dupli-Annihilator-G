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
        let (file, path) = file_builder.tempfile_in(directory.path())?.into_parts();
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
                    let permissions = std::fs::Permissions::from_mode(metadata.permissions().mode() & 0o777);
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
                staged.path.persist_noclobber(destination).map_err(|err| err.error)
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
