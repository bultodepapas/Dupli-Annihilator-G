use crate::{
    cancel::{ensure_not_canceled, CancelCheck},
    config::Config,
    progress::{ProgressEvent, ProgressSink},
    stats::Stats,
    text_line_reader::{scan_tokens, IO_BUFFER_BYTES},
    writer::OutputWriter,
};
use std::cmp::{Ordering, Reverse};
use std::collections::BinaryHeap;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};

const MERGE_FAN_IN: usize = 16;
const PARALLEL_BUCKET_MERGE_FAN_IN: usize = 3;

#[derive(Clone, Copy)]
enum Order {
    Text,
    TextWithOrdinal,
    Ordinal,
}

impl Order {
    fn compare(self, left: &Record, right: &Record) -> Ordering {
        match self {
            Self::Text => left.text.cmp(&right.text),
            Self::TextWithOrdinal => left
                .text
                .cmp(&right.text)
                .then_with(|| left.ordinal.cmp(&right.ordinal)),
            Self::Ordinal => left.ordinal.cmp(&right.ordinal),
        }
    }

    fn has_ordinal(self) -> bool {
        !matches!(self, Self::Text)
    }

    fn same_key(self, left: &Record, right: &Record) -> bool {
        match self {
            Self::Text | Self::TextWithOrdinal => left.text == right.text,
            Self::Ordinal => left.ordinal == right.ordinal,
        }
    }
}

#[derive(Default)]
struct Record {
    text: String,
    ordinal: u64,
}

impl Record {
    fn read(&mut self, reader: &mut impl BufRead, order: Order) -> io::Result<bool> {
        if reader.fill_buf()?.is_empty() {
            return Ok(false);
        }
        if order.has_ordinal() {
            let mut ordinal = [0; 8];
            reader.read_exact(&mut ordinal)?;
            self.ordinal = u64::from_le_bytes(ordinal);
        }
        self.text.clear();
        reader.read_line(&mut self.text)?;
        if self.text.pop() != Some('\n') {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "incomplete external sort record",
            ));
        }
        Ok(true)
    }

    fn write(&self, writer: &mut impl Write, order: Order) -> io::Result<()> {
        if order.has_ordinal() {
            writer.write_all(&self.ordinal.to_le_bytes())?;
        }
        write_line(writer, &self.text)
    }
}

pub(crate) fn write_line(writer: &mut impl Write, token: &str) -> io::Result<()> {
    writer.write_all(token.as_bytes())?;
    writer.write_all(b"\n")
}

#[derive(Clone)]
struct Run {
    path: PathBuf,
    max_token_bytes: usize,
}

struct Runs<'a> {
    directory: &'a Path,
    order: Order,
    byte_limit: usize,
    buffered_bytes: usize,
    max_token_bytes: usize,
    buffer: Vec<Record>,
    files: Vec<Run>,
    next_file: usize,
    duplicates: u64,
}

impl<'a> Runs<'a> {
    fn new(directory: &'a Path, order: Order, byte_limit: usize) -> Self {
        Self {
            directory,
            order,
            byte_limit,
            buffered_bytes: 0,
            max_token_bytes: 0,
            buffer: Vec::new(),
            files: Vec::new(),
            next_file: 0,
            duplicates: 0,
        }
    }

    fn push(&mut self, text: &str, ordinal: u64, cancel: &impl CancelCheck) -> anyhow::Result<()> {
        // Account for the owned text and geometric growth of the record vector.
        let size = text.len() + 2 * std::mem::size_of::<Record>();
        if !self.buffer.is_empty() && self.buffered_bytes.saturating_add(size) > self.byte_limit {
            self.flush(cancel)?;
        }
        self.buffered_bytes += size;
        self.max_token_bytes = self.max_token_bytes.max(text.len());
        self.buffer.push(Record {
            text: text.into(),
            ordinal,
        });
        Ok(())
    }

    fn next_path(&mut self) -> PathBuf {
        let path = self
            .directory
            .join(format!("run_{:08}.bin", self.next_file));
        self.next_file += 1;
        path
    }

    fn flush(&mut self, cancel: &impl CancelCheck) -> anyhow::Result<()> {
        if self.buffer.is_empty() {
            return Ok(());
        }
        ensure_not_canceled(cancel)?;
        self.buffer
            .sort_unstable_by(|a, b| self.order.compare(a, b));
        let before = self.buffer.len();
        self.buffer.dedup_by(|a, b| self.order.same_key(a, b));
        self.duplicates += (before - self.buffer.len()) as u64;

        let path = self.next_path();
        let mut writer = BufWriter::with_capacity(IO_BUFFER_BYTES, File::create(&path)?);
        for (index, record) in self.buffer.iter().enumerate() {
            if index % 1024 == 0 {
                ensure_not_canceled(cancel)?;
            }
            record.write(&mut writer, self.order)?;
        }
        writer.flush()?;
        self.files.push(Run {
            path,
            max_token_bytes: self.max_token_bytes,
        });
        self.buffer.clear();
        self.buffered_bytes = 0;
        self.max_token_bytes = 0;
        Ok(())
    }

    fn prepare_merge(
        &mut self,
        max_fan_in: usize,
        cancel: &impl CancelCheck,
    ) -> anyhow::Result<()> {
        self.flush(cancel)?;
        self.buffer = Vec::new();
        let max_token = self
            .files
            .iter()
            .map(|run| run.max_token_bytes)
            .max()
            .unwrap_or_default();
        let fan_in = (self.byte_limit / (max_token + IO_BUFFER_BYTES)).clamp(2, max_fan_in);
        while self.files.len() > fan_in {
            let files = std::mem::take(&mut self.files);
            for batch in files.chunks(fan_in) {
                ensure_not_canceled(cancel)?;
                if batch.len() == 1 {
                    self.files.push(batch[0].clone());
                    continue;
                }
                let path = self.next_path();
                let mut writer = BufWriter::with_capacity(IO_BUFFER_BYTES, File::create(&path)?);
                let order = self.order;
                merge(batch, order, cancel, &mut self.duplicates, |record| {
                    record.write(&mut writer, order)?;
                    Ok(())
                })?;
                writer.flush()?;
                self.files.push(Run {
                    path,
                    max_token_bytes: batch
                        .iter()
                        .map(|run| run.max_token_bytes)
                        .max()
                        .unwrap_or_default(),
                });
                for run in batch {
                    fs::remove_file(&run.path)?;
                }
            }
        }
        Ok(())
    }

    fn visit(
        &self,
        cancel: &impl CancelCheck,
        duplicates: &mut u64,
        visit: impl FnMut(&Record) -> anyhow::Result<()>,
    ) -> anyhow::Result<()> {
        merge(&self.files, self.order, cancel, duplicates, visit)
    }
}

struct MergeItem {
    record: Record,
    run_id: usize,
    order: Order,
}

impl Ord for MergeItem {
    fn cmp(&self, other: &Self) -> Ordering {
        self.order
            .compare(&self.record, &other.record)
            .then_with(|| self.run_id.cmp(&other.run_id))
    }
}

impl PartialOrd for MergeItem {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl PartialEq for MergeItem {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other) == Ordering::Equal
    }
}

impl Eq for MergeItem {}

fn merge(
    runs: &[Run],
    order: Order,
    cancel: &impl CancelCheck,
    duplicates: &mut u64,
    mut visit: impl FnMut(&Record) -> anyhow::Result<()>,
) -> anyhow::Result<()> {
    ensure_not_canceled(cancel)?;
    let mut readers = Vec::with_capacity(runs.len());
    let mut heap = BinaryHeap::with_capacity(runs.len());
    for (run_id, run) in runs.iter().enumerate() {
        let mut reader = BufReader::with_capacity(IO_BUFFER_BYTES, File::open(&run.path)?);
        let mut record = Record::default();
        if record.read(&mut reader, order)? {
            heap.push(Reverse(MergeItem {
                record,
                run_id,
                order,
            }));
        }
        readers.push(reader);
    }

    let mut previous = Record::default();
    let mut has_previous = false;
    let mut merged = 0u64;
    while let Some(Reverse(mut item)) = heap.pop() {
        if merged % 1024 == 0 {
            ensure_not_canceled(cancel)?;
        }
        merged += 1;
        if has_previous && order.same_key(&previous, &item.record) {
            *duplicates += 1;
        } else {
            visit(&item.record)?;
            std::mem::swap(&mut previous, &mut item.record);
            has_previous = true;
        }
        if item.record.read(&mut readers[item.run_id], order)? {
            heap.push(Reverse(item));
        }
    }
    ensure_not_canceled(cancel)
}

pub fn external_sort_global<P: ProgressSink>(
    config: &Config,
    progress: &P,
    stats: &mut Stats,
    temp_dir: &Path,
    cancel: &impl CancelCheck,
) -> anyhow::Result<()> {
    progress.on_event(ProgressEvent::Stage("GeneratingRuns"));
    let mut runs = Runs::new(temp_dir, Order::Text, config.disk_run_bytes);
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
                stats.duplicates = runs.duplicates;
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
            runs.push(token, 0, cancel)
        });
        stats.duplicates = runs.duplicates;
        stats.report_counts(progress);
        scan?;
        progress.on_event(ProgressEvent::FileFinished {
            index: index + 1,
            total: config.inputs.len(),
        });
    }

    progress.on_event(ProgressEvent::Stage("MergingRuns"));
    let prepared = runs.prepare_merge(MERGE_FAN_IN, cancel);
    stats.duplicates = runs.duplicates;
    stats.report_counts(progress);
    prepared?;
    ensure_not_canceled(cancel)?;
    let mut out = OutputWriter::for_config(config)?;
    let merged = runs.visit(cancel, &mut stats.duplicates, |record| {
        stats.unique_tokens += 1;
        if stats.unique_tokens % 100_000 == 0 {
            progress.on_event(ProgressEvent::UniqueTokens(stats.unique_tokens));
        }
        out.write_token(&record.text)?;
        Ok(())
    });
    stats.report_counts(progress);
    merged?;
    stats.output_bytes = out.finish_with_cancel(cancel)?;
    Ok(())
}

/// Reduce an oversized bucket with bounded runs and keep first encounter order
/// when the bucket strategy promises it.
pub(crate) fn reduce_large_bucket(
    source: &Path,
    destination: &Path,
    directory: &Path,
    byte_limit: usize,
    preserve_first_seen: bool,
    cancel: &impl CancelCheck,
) -> anyhow::Result<(u64, u64)> {
    let order = if preserve_first_seen {
        Order::TextWithOrdinal
    } else {
        Order::Text
    };
    let temp = tempfile::tempdir_in(directory)?;
    let mut by_text = Runs::new(temp.path(), order, byte_limit);
    let mut reader = BufReader::with_capacity(IO_BUFFER_BYTES, File::open(source)?);
    let mut line = String::new();
    let mut total = 0u64;
    while read_line_record(&mut reader, &mut line)? {
        if total % 1024 == 0 {
            ensure_not_canceled(cancel)?;
        }
        by_text.push(&line, total, cancel)?;
        total += 1;
    }
    drop(reader);
    drop(line);
    by_text.prepare_merge(PARALLEL_BUCKET_MERGE_FAN_IN, cancel)?;

    let mut result = BufWriter::with_capacity(IO_BUFFER_BYTES, File::create(destination)?);
    let mut unique = 0;
    let mut duplicates = 0;
    if preserve_first_seen {
        let temp = tempfile::tempdir_in(directory)?;
        let mut by_ordinal = Runs::new(temp.path(), Order::Ordinal, byte_limit);
        by_text.visit(cancel, &mut duplicates, |record| {
            by_ordinal.push(&record.text, record.ordinal, cancel)
        })?;
        by_ordinal.prepare_merge(PARALLEL_BUCKET_MERGE_FAN_IN, cancel)?;
        by_ordinal.visit(cancel, &mut duplicates, |record| {
            unique += 1;
            write_line(&mut result, &record.text)?;
            Ok(())
        })?;
    } else {
        by_text.visit(cancel, &mut duplicates, |record| {
            unique += 1;
            write_line(&mut result, &record.text)?;
            Ok(())
        })?;
    }
    result.flush()?;
    Ok((unique, total - unique))
}

pub(crate) fn read_line_record(reader: &mut impl BufRead, line: &mut String) -> io::Result<bool> {
    line.clear();
    if reader.read_line(line)? == 0 {
        return Ok(false);
    }
    if line.pop() != Some('\n') {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "incomplete bucket record",
        ));
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::NoCancel;

    #[test]
    fn bounded_merge_deduplicates_across_multiple_passes() {
        let dir = tempfile::tempdir().unwrap();
        let mut runs = Runs::new(dir.path(), Order::Text, 200);
        for _ in 0..3 {
            for index in (0..80).rev() {
                runs.push(&format!("token{index:03}"), 0, &NoCancel)
                    .unwrap();
            }
        }
        runs.prepare_merge(MERGE_FAN_IN, &NoCancel).unwrap();
        assert_eq!(runs.files.len(), 2);
        let mut actual = Vec::new();
        let mut final_duplicates = 0;
        runs.visit(&NoCancel, &mut final_duplicates, |record| {
            actual.push(record.text.clone());
            Ok(())
        })
        .unwrap();
        assert_eq!(runs.duplicates + final_duplicates, 160);
        let expected = (0..80)
            .map(|index| format!("token{index:03}"))
            .collect::<Vec<_>>();
        assert_eq!(actual, expected);
    }

    #[test]
    fn oversized_bucket_retains_first_seen_order_and_bom_tokens() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source.txt");
        let destination = dir.path().join("reduced.txt");
        fs::write(&source, "\u{feff}alpha\nbeta\nalpha\nbeta\ngamma\nalpha\n").unwrap();
        let counts =
            reduce_large_bucket(&source, &destination, dir.path(), 70, true, &NoCancel).unwrap();
        assert_eq!(counts, (4, 2));
        assert_eq!(
            fs::read_to_string(destination).unwrap(),
            "\u{feff}alpha\nbeta\nalpha\ngamma\n"
        );
    }
}
