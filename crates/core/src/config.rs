use anyhow::Context;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

pub const MIN_DISK_BUCKETS: usize = 8;
pub const MAX_DISK_BUCKETS: usize = 4096;
pub const MIN_DISK_RUN_BYTES: usize = 1_000_000;

/// Typed error returned by [`Config::validate`].
///
/// Using a concrete enum (rather than anyhow string messages) lets callers
/// downcast and categorize errors without fragile substring matching.
#[derive(Debug, thiserror::Error)]
pub enum ConfigError {
    #[error("no input files provided")]
    NoInputs,
    #[error("output path is required")]
    NoOutput,
    #[error("output separator cannot be empty")]
    EmptySeparator,
    #[error("output file already exists: {0}")]
    OutputExists(PathBuf),
    #[error("output path must identify a regular file, without following symlinks: {0}")]
    InvalidOutputFile(PathBuf),
    #[error("output directory is missing or is not a directory: {0}")]
    InvalidOutputParent(PathBuf),
    #[error("input and output identify the same file: {0}")]
    InputIsOutput(PathBuf),
    #[error("drop_length_min must be between 1 and 10")]
    DropLengthMinOutOfRange,
    #[error("drop_length_max must be between 1 and 10")]
    DropLengthMaxOutOfRange,
    #[error("drop_length_min ({0}) must be <= drop_length_max ({1})")]
    DropLengthRangeInverted(usize, usize),
    #[error("drop_length_min and drop_length_max must be supplied together")]
    IncompleteDropLengthRange,
    #[error("disk_buckets must be at least {MIN_DISK_BUCKETS}")]
    DiskBucketsTooSmall,
    #[error("disk_buckets must be at most {MAX_DISK_BUCKETS}")]
    DiskBucketsTooLarge,
    #[error("disk_run_bytes must be at least {MIN_DISK_RUN_BYTES}")]
    DiskRunBytesTooSmall,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Auto,
    Ram,
    Disk,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutputOrdering {
    PreserveFirstSeen,
    Alphabetical,
    UnorderedFast,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiskAlphabeticalMode {
    FastBucketLocal,
    GlobalPerfect,
}

#[derive(Debug, Clone)]
pub struct Config {
    pub inputs: Vec<PathBuf>,
    pub output: PathBuf,
    /// Replace an existing destination only after the complete output is written.
    pub allow_overwrite: bool,
    pub output_separator: String,
    pub mode: Mode,
    pub ordering: OutputOrdering,
    pub trim: bool,
    pub drop_empty: bool,
    /// The lower bound of the length-filter range (inclusive).
    /// When both `drop_length_min` and `drop_length_max` are set, tokens whose
    /// character length satisfies `min <= len <= max` are dropped.
    /// Valid range: 1..=10.
    pub drop_length_min: Option<usize>,
    /// The upper bound of the length-filter range (inclusive).
    /// See `drop_length_min` for the complete behaviour description.
    /// Valid range: 1..=10.
    pub drop_length_max: Option<usize>,
    pub disk_buckets: usize,
    pub disk_alphabetical_mode: DiskAlphabeticalMode,
    pub disk_run_bytes: usize,
    /// When `true`, the engine collects per-file token and duplicate counts.
    /// Only available in RAM mode; has no effect (and produces `None`) in Disk mode.
    pub per_file_stats: bool,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            inputs: Vec::new(),
            output: PathBuf::new(),
            allow_overwrite: true,
            output_separator: "\n".to_string(),
            mode: Mode::Auto,
            ordering: OutputOrdering::PreserveFirstSeen,
            trim: true,
            drop_empty: true,
            drop_length_min: None,
            drop_length_max: None,
            disk_buckets: 256,
            disk_alphabetical_mode: DiskAlphabeticalMode::FastBucketLocal,
            disk_run_bytes: 256 * 1024 * 1024,
            per_file_stats: false,
        }
    }
}

impl Config {
    pub fn validate(&self) -> Result<(), ConfigError> {
        if self.inputs.is_empty() {
            return Err(ConfigError::NoInputs);
        }
        if self.output.as_os_str().is_empty() {
            return Err(ConfigError::NoOutput);
        }
        if self.output_separator.is_empty() {
            return Err(ConfigError::EmptySeparator);
        }

        self.validate_length_filter()?;
        if matches!(self.mode, Mode::Auto | Mode::Disk) {
            self.validate_disk_settings()?;
        }
        Ok(())
    }

    pub fn validate_length_filter(&self) -> Result<(), ConfigError> {
        let (min, max) = match (self.drop_length_min, self.drop_length_max) {
            (None, None) => return Ok(()),
            (Some(min), Some(max)) => (min, max),
            _ => return Err(ConfigError::IncompleteDropLengthRange),
        };
        if !(1..=10).contains(&min) {
            return Err(ConfigError::DropLengthMinOutOfRange);
        }
        if !(1..=10).contains(&max) {
            return Err(ConfigError::DropLengthMaxOutOfRange);
        }
        if min > max {
            return Err(ConfigError::DropLengthRangeInverted(min, max));
        }
        Ok(())
    }

    fn validate_disk_settings(&self) -> Result<(), ConfigError> {
        if self.disk_buckets < MIN_DISK_BUCKETS {
            return Err(ConfigError::DiskBucketsTooSmall);
        }
        if self.disk_buckets > MAX_DISK_BUCKETS {
            return Err(ConfigError::DiskBucketsTooLarge);
        }
        if self.disk_run_bytes < MIN_DISK_RUN_BYTES {
            return Err(ConfigError::DiskRunBytesTooSmall);
        }
        Ok(())
    }

    pub fn validate_output_identity(&self, additional_inputs: &[PathBuf]) -> anyhow::Result<()> {
        let Some(output) = FileIdentity::existing(&self.output)? else {
            return Ok(());
        };
        for input in self.inputs.iter().chain(additional_inputs) {
            if output.matches(input)? {
                return Err(ConfigError::InputIsOutput(input.clone()).into());
            }
        }
        Ok(())
    }

    pub fn validate_output_path(&self) -> anyhow::Result<()> {
        let path = &self.output;
        if path.as_os_str().is_empty() {
            return Err(ConfigError::NoOutput.into());
        }
        if let Some(metadata) = output_metadata(path)? {
            if !self.allow_overwrite {
                return Err(ConfigError::OutputExists(path.clone()).into());
            }
            if !metadata.is_file() {
                return Err(ConfigError::InvalidOutputFile(path.clone()).into());
            }
        }

        let parent = output_parent(path);
        match fs::metadata(parent) {
            Ok(metadata) if metadata.is_dir() => Ok(()),
            Ok(_) => Err(ConfigError::InvalidOutputParent(parent.to_path_buf()).into()),
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                Err(ConfigError::InvalidOutputParent(parent.to_path_buf()).into())
            }
            Err(err) => Err(err)
                .with_context(|| format!("cannot access output directory: {}", parent.display())),
        }
    }

    /// Returns `true` if the token should be dropped based on its character
    /// length.  Only active when both `drop_length_min` and `drop_length_max`
    /// are set.
    #[inline]
    pub fn should_drop_by_length(&self, token: &str) -> bool {
        if let (Some(min), Some(max)) = (self.drop_length_min, self.drop_length_max) {
            let len = token.chars().count();
            len >= min && len <= max
        } else {
            false
        }
    }
}

pub(crate) fn output_parent(path: &Path) -> &Path {
    path.parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
}

pub(crate) fn output_metadata(path: &Path) -> io::Result<Option<fs::Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => Ok(Some(metadata)),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

/// Stable equality for existing regular files, including hard links and symlink aliases.
#[derive(PartialEq, Eq)]
#[cfg(unix)]
pub struct FileIdentity {
    device: u64,
    inode: u64,
}

#[derive(PartialEq, Eq)]
#[cfg(not(unix))]
pub struct FileIdentity(same_file::Handle);

impl FileIdentity {
    pub fn existing(path: &Path) -> anyhow::Result<Option<Self>> {
        let metadata = match fs::metadata(path) {
            Ok(metadata) => metadata,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(err) => {
                return Err(err).with_context(|| format!("cannot access path: {}", path.display()))
            }
        };
        if !metadata.is_file() {
            return Ok(None);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            Ok(Some(Self {
                device: metadata.dev(),
                inode: metadata.ino(),
            }))
        }
        #[cfg(not(unix))]
        {
            same_file::Handle::from_path(path)
                .map(|handle| Some(Self(handle)))
                .with_context(|| format!("cannot identify file: {}", path.display()))
        }
    }

    pub fn matches(&self, path: &Path) -> anyhow::Result<bool> {
        Ok(Self::existing(path)?.as_ref() == Some(self))
    }
}
