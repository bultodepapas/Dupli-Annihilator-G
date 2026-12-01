use crate::{
    cancel::{ensure_not_canceled, CancelCheck},
    config::{Config, OutputOrdering, MAX_DISK_BUCKETS, MIN_DISK_BUCKETS},
    dedupe_ram::RamStore,
    disk_sort::{read_line_record, reduce_large_bucket, write_line},
    progress::{ProgressEvent, ProgressSink},
    stats::Stats,
    text_line_reader::{scan_tokens, IO_BUFFER_BYTES},
    writer::OutputWriter,
};
use std::fs::{File, OpenOptions};
use std::io::{BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Mutex,
};

const MAX_REDUCE_WORKERS: usize = 8;
const PARTITION_BUFFER_BYTES: usize = 16 * 1024 * 1024;
const MAX_REDUCE_BYTES: usize = 32 * 1024 * 1024;
const SET_ENTRY_BYTES: usize = 64;

pub struct WritableBuckets {
    _dir: tempfile::TempDir,
    bucket_paths: Vec<PathBuf>,
    bucket_buffers: Vec<Vec<u8>>,
    buffer_limit: usize,
    hasher_state: ahash::RandomState,
}

pub struct ReducibleBuckets {
    _dir: tempfile::TempDir,
    bucket_paths: Vec<PathBuf>,
}

#[derive(Debug)]
struct BucketReduceResult {
    reduced_path: PathBuf,
    unique_tokens: u64,
    duplicates: u64,
}

struct ReductionProgress {
    results: Vec<Option<BucketReduceResult>>,
    completed: usize,
    unique_tokens: u64,
    duplicates: u64,
}

impl WritableBuckets {
    pub fn new(n: usize) -> anyhow::Result<Self> {
        anyhow::ensure!(
            (MIN_DISK_BUCKETS..=MAX_DISK_BUCKETS).contains(&n),
            "disk bucket count must be between {MIN_DISK_BUCKETS} and {MAX_DISK_BUCKETS}"
        );
        let dir = tempfile::tempdir()?;
        let bucket_paths = (0..n)
            .map(|i| dir.path().join(format!("bucket_{i:04}.txt")))
            .collect();
        Ok(Self {
            _dir: dir,
            bucket_paths,
            bucket_buffers: vec![Vec::new(); n],
            buffer_limit: PARTITION_BUFFER_BYTES / n,
            hasher_state: ahash::RandomState::new(),
        })
    }

    fn write_token(&mut self, token: &str) -> anyhow::Result<()> {
        let index = (self.hasher_state.hash_one(token) as usize) % self.bucket_buffers.len();
        let buffer = &mut self.bucket_buffers[index];
        let path = &self.bucket_paths[index];
        let bytes = token.len() + 1;
        if buffer.len() + bytes > self.buffer_limit {
            flush_partition(path, buffer)?;
        }
        if bytes > self.buffer_limit {
            write_line(&mut open_partition(path)?, token)?;
        } else {
            if buffer.capacity() == 0 {
                buffer.reserve_exact(self.buffer_limit);
            }
            buffer.extend_from_slice(token.as_bytes());
            buffer.push(b'\n');
        }
        Ok(())
    }

    pub fn partition_inputs<P: ProgressSink, C: CancelCheck>(
        mut self,
        config: &Config,
        progress: &P,
        stats: &mut Stats,
        cancel: &C,
    ) -> anyhow::Result<ReducibleBuckets> {
        progress.on_event(ProgressEvent::Stage("PartitioningBuckets"));
        for (index, path) in config.inputs.iter().enumerate() {
            ensure_not_canceled(cancel)?;
            progress.on_event(ProgressEvent::FileStarted {
                index: index + 1,
                total: config.inputs.len(),
            });
            let scan = scan_tokens(File::open(path)?, cancel, |raw| {
                stats.tokens_seen += 1;
                if stats.tokens_seen % 8_192 == 0 {
                    ensure_not_canceled(cancel)?;
                }
                if stats.tokens_seen % 100_000 == 0 {
                    stats.report_counts(progress);
                }
                let token = if config.trim { raw.trim() } else { raw };
                if config.drop_empty && token.is_empty() {
                    return Ok(());
                }
                if config.should_drop_by_length(token) {
                    stats.filtered_by_length += 1;
                    return Ok(());
                }
                self.write_token(token)
            });
            stats.report_counts(progress);
            scan?;
            progress.on_event(ProgressEvent::FileFinished {
                index: index + 1,
                total: config.inputs.len(),
            });
        }

        for (path, buffer) in self.bucket_paths.iter().zip(&mut self.bucket_buffers) {
            ensure_not_canceled(cancel)?;
            flush_partition(path, buffer)?;
        }
        let bucket_paths = self
            .bucket_paths
            .into_iter()
            .filter(|path| path.exists())
            .collect();

        Ok(ReducibleBuckets {
            _dir: self._dir,
            bucket_paths,
        })
    }
}

fn open_partition(path: &Path) -> std::io::Result<File> {
    OpenOptions::new().create(true).append(true).open(path)
}

fn flush_partition(path: &Path, buffer: &mut Vec<u8>) -> std::io::Result<()> {
    if !buffer.is_empty() {
        open_partition(path)?.write_all(buffer)?;
        buffer.clear();
    }
    Ok(())
}

impl ReducibleBuckets {
    pub fn reduce_to_output<P: ProgressSink, C: CancelCheck>(
        &self,
        config: &Config,
        progress: &P,
        stats: &mut Stats,
        cancel: &C,
    ) -> anyhow::Result<()> {
        progress.on_event(ProgressEvent::Stage("ReducingBuckets"));
        ensure_not_canceled(cancel)?;

        let total_buckets = self.bucket_paths.len();
        let worker_count = std::thread::available_parallelism()
            .map(|n| n.get().saturating_sub(1))
            .unwrap_or(1)
            .max(1)
            .min(total_buckets.max(1))
            .min(MAX_REDUCE_WORKERS);
        let max_bucket_bytes =
            (config.disk_run_bytes / worker_count).clamp(IO_BUFFER_BYTES, MAX_REDUCE_BYTES);
        let reduced_dir = tempfile::tempdir()?;
        let next_index = AtomicUsize::new(0);
        let report = Mutex::new(ReductionProgress {
            results: std::iter::repeat_with(|| None)
                .take(total_buckets)
                .collect(),
            completed: 0,
            unique_tokens: 0,
            duplicates: 0,
        });

        let reduction = std::thread::scope(|scope| -> anyhow::Result<()> {
            let mut handles = Vec::with_capacity(worker_count);
            for _ in 0..worker_count {
                handles.push(scope.spawn(|| -> anyhow::Result<()> {
                    loop {
                        let bucket_index = next_index.fetch_add(1, Ordering::Relaxed);
                        let Some(bucket_path) = self.bucket_paths.get(bucket_index) else {
                            return Ok(());
                        };
                        ensure_not_canceled(cancel)?;
                        {
                            let _report = report
                                .lock()
                                .map_err(|_| anyhow::anyhow!("bucket progress lock poisoned"))?;
                            progress.on_event(ProgressEvent::StageItemStarted {
                                total: total_buckets,
                                path: bucket_path.clone(),
                            });
                        }

                        let reduced = reduce_bucket(
                            bucket_path,
                            reduced_dir.path(),
                            bucket_index,
                            config,
                            max_bucket_bytes,
                            cancel,
                        )?;
                        let mut report = report
                            .lock()
                            .map_err(|_| anyhow::anyhow!("bucket progress lock poisoned"))?;
                        report.unique_tokens += reduced.unique_tokens;
                        report.duplicates += reduced.duplicates;
                        report.results[bucket_index] = Some(reduced);
                        report.completed += 1;
                        progress.on_event(ProgressEvent::UniqueTokens(report.unique_tokens));
                        progress.on_event(ProgressEvent::Duplicates(report.duplicates));
                        progress.on_event(ProgressEvent::StageItemFinished {
                            completed: report.completed,
                            total: total_buckets,
                            path: bucket_path.clone(),
                        });
                    }
                }));
            }
            let mut result = Ok(());
            for handle in handles {
                let worker = handle
                    .join()
                    .map_err(|_| anyhow::anyhow!("bucket reducer panicked"))
                    .and_then(|worker| worker);
                result = result.and(worker);
            }
            result
        });
        let report = report
            .into_inner()
            .map_err(|_| anyhow::anyhow!("bucket progress lock poisoned"))?;
        stats.unique_tokens += report.unique_tokens;
        stats.duplicates += report.duplicates;
        stats.report_counts(progress);
        reduction?;

        progress.on_event(ProgressEvent::Stage("WritingOutput"));
        ensure_not_canceled(cancel)?;
        let mut out = OutputWriter::for_config(config)?;
        for reduced in report.results.into_iter().flatten() {
            append_reduced_bucket(&reduced.reduced_path, &mut out, cancel)?;
        }
        stats.output_bytes = out.finish_with_cancel(cancel)?;
        Ok(())
    }
}

fn reduce_bucket(
    path: &Path,
    reduced_dir: &Path,
    bucket_index: usize,
    config: &Config,
    max_bytes: usize,
    cancel: &impl CancelCheck,
) -> anyhow::Result<BucketReduceResult> {
    let mut reader = BufReader::with_capacity(IO_BUFFER_BYTES, File::open(path)?);
    let mut line = String::new();
    let mut store = match config.ordering {
        OutputOrdering::UnorderedFast => RamStore::new_unordered(),
        OutputOrdering::PreserveFirstSeen | OutputOrdering::Alphabetical => RamStore::new_stable(),
    };
    let reduced_path = reduced_dir.join(format!("bucket_{bucket_index:04}_reduced.txt"));
    let mut unique_tokens = 0u64;
    let mut processed = 0u64;
    let mut used_bytes = 0usize;

    while read_line_record(&mut reader, &mut line)? {
        if processed % 1024 == 0 {
            ensure_not_canceled(cancel)?;
        }
        if store.insert_counted(&line, unique_tokens, processed - unique_tokens) {
            used_bytes += SET_ENTRY_BYTES + line.len();
            if used_bytes > max_bytes {
                drop(store);
                drop(reader);
                drop(line);
                let (unique_tokens, duplicates) = reduce_large_bucket(
                    path,
                    &reduced_path,
                    reduced_dir,
                    max_bytes,
                    config.ordering == OutputOrdering::PreserveFirstSeen,
                    cancel,
                )?;
                return Ok(BucketReduceResult {
                    reduced_path,
                    unique_tokens,
                    duplicates,
                });
            }
            unique_tokens += 1;
        }
        processed += 1;
    }

    let file = File::create(&reduced_path)?;
    let mut writer = BufWriter::with_capacity(IO_BUFFER_BYTES, file);
    let mut write = |token: &str| -> anyhow::Result<()> {
        ensure_not_canceled(cancel)?;
        write_line(&mut writer, token)?;
        Ok(())
    };
    if config.ordering == OutputOrdering::Alphabetical {
        let mut tokens = store.into_tokens();
        tokens.sort_unstable();
        for token in tokens {
            write(&token)?;
        }
    } else {
        store.try_for_each(write)?;
    }
    writer.flush()?;
    Ok(BucketReduceResult {
        reduced_path,
        unique_tokens,
        duplicates: processed - unique_tokens,
    })
}

fn append_reduced_bucket(
    path: &Path,
    out: &mut OutputWriter,
    cancel: &impl CancelCheck,
) -> anyhow::Result<()> {
    let mut reader = BufReader::with_capacity(IO_BUFFER_BYTES, File::open(path)?);
    let mut line = String::new();
    let mut records = 0u64;
    while read_line_record(&mut reader, &mut line)? {
        if records % 1024 == 0 {
            ensure_not_canceled(cancel)?;
        }
        out.write_token(&line)?;
        records += 1;
    }
    Ok(())
}
