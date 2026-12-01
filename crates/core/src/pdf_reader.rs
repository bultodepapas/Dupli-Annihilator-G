use crate::cancel::{ensure_not_canceled, CancelCheck};
use anyhow::Context;
use pdf_extract::{
    output_doc, Document, MediaBox, OutputDev, OutputError, PlainTextOutput, Transform,
};
use std::cell::Cell;
use std::io::{self, BufWriter, Write};
use std::path::Path;
use tempfile::NamedTempFile;

pub fn is_pdf(path: &Path) -> bool {
    path.extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"))
}

/// The parser visits the page tree once. A shared boundary flag lets the next
/// write insert a separator without allocating an intermediate page string.
struct PageWriter<'a, W> {
    output: W,
    boundary: &'a Cell<bool>,
}

impl<W: Write> Write for PageWriter<'_, W> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if self.boundary.replace(false) {
            self.output.write_all(b"\n")?;
        }
        self.output.write(bytes)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.output.flush()
    }
}

struct TextPages<'a, C> {
    text: PlainTextOutput<&'a mut dyn Write>,
    boundary: &'a Cell<bool>,
    cancel: &'a C,
}

impl<C: CancelCheck> OutputDev for TextPages<'_, C> {
    fn begin_page(
        &mut self,
        n: u32,
        media: &MediaBox,
        art: Option<(f64, f64, f64, f64)>,
    ) -> Result<(), OutputError> {
        if self.cancel.is_canceled() {
            return Err(io::Error::new(io::ErrorKind::Interrupted, "job canceled").into());
        }
        self.text.begin_page(n, media, art)
    }

    fn end_page(&mut self) -> Result<(), OutputError> {
        self.boundary.set(true);
        self.text.end_page()
    }

    fn output_character(
        &mut self,
        transform: &Transform,
        width: f64,
        spacing: f64,
        size: f64,
        value: &str,
    ) -> Result<(), OutputError> {
        self.text
            .output_character(transform, width, spacing, size, value)
    }

    fn begin_word(&mut self) -> Result<(), OutputError> {
        self.text.begin_word()
    }
    fn end_word(&mut self) -> Result<(), OutputError> {
        self.text.end_word()
    }
    fn end_line(&mut self) -> Result<(), OutputError> {
        self.text.end_line()
    }
}

pub fn pdf_to_temp_text<C: CancelCheck>(path: &Path, cancel: &C) -> anyhow::Result<NamedTempFile> {
    ensure_not_canceled(cancel)?;
    let mut doc =
        Document::load(path).with_context(|| format!("failed to open PDF '{}'", path.display()))?;
    if doc.is_encrypted() {
        doc.decrypt("")
            .with_context(|| format!("failed to decrypt PDF '{}'", path.display()))?;
    }
    let mut tmp = NamedTempFile::new().context("failed to create PDF text temporary file")?;
    {
        let boundary = Cell::new(false);
        let mut writer = PageWriter {
            output: BufWriter::with_capacity(256 * 1024, tmp.as_file_mut()),
            boundary: &boundary,
        };
        let mut pages = TextPages {
            text: PlainTextOutput::new(&mut writer as &mut dyn Write),
            boundary: &boundary,
            cancel,
        };
        let result = output_doc(&doc, &mut pages);
        ensure_not_canceled(cancel)?;
        result.with_context(|| format!("failed to extract PDF '{}'", path.display()))?;
        if boundary.get() {
            writer.output.write_all(b"\n")?;
        }
        writer.flush()?;
    }
    Ok(tmp)
}
