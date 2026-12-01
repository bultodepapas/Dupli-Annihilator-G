use crate::cancel::{ensure_not_canceled, CancelCheck};
use anyhow::{bail, Context};
use quick_xml::{encoding::DecodingReader, escape::resolve_html5_entity, events::Event, Reader};
use std::io::{BufWriter, Write};
use std::path::Path;
use tempfile::NamedTempFile;

pub fn is_epub(path: &Path) -> bool {
    path.extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("epub"))
}

/// Extract visible XHTML and SVG spine content in reading order.
pub fn epub_to_temp_text<C: CancelCheck>(path: &Path, cancel: &C) -> anyhow::Result<NamedTempFile> {
    ensure_not_canceled(cancel)?;
    let mut doc = epub::doc::EpubDoc::new(path)
        .with_context(|| format!("failed to open EPUB '{}'", path.display()))?;
    let spine: Vec<_> = doc.spine.iter().map(|s| s.idref.clone()).collect();
    if spine.is_empty() {
        bail!("EPUB '{}' has no spine entries", path.display());
    }
    let mut tmp = NamedTempFile::new().context("failed to create EPUB text temporary file")?;
    let mut writer = BufWriter::with_capacity(256 * 1024, tmp.as_file_mut());
    for id in spine {
        ensure_not_canceled(cancel)?;
        let (content, mime) = doc
            .get_resource(&id)
            .with_context(|| format!("missing EPUB spine resource '{id}' in {}", path.display()))?;
        match mime.as_str() {
            "application/xhtml+xml" | "text/html" | "image/svg+xml" => {
                write_chapter(&content, &mut writer, cancel).with_context(|| {
                    format!("reading EPUB chapter '{id}' in {}", path.display())
                })?;
            }
            _ => bail!(
                "unsupported EPUB spine format '{mime}' for '{id}' in {}",
                path.display()
            ),
        }
        writer.write_all(b"\n")?;
    }
    writer.flush()?;
    drop(writer);
    Ok(tmp)
}

fn block(name: &str) -> bool {
    matches!(
        name,
        "address"
            | "article"
            | "aside"
            | "blockquote"
            | "br"
            | "caption"
            | "dd"
            | "div"
            | "dl"
            | "dt"
            | "figcaption"
            | "figure"
            | "footer"
            | "h1"
            | "h2"
            | "h3"
            | "h4"
            | "h5"
            | "h6"
            | "header"
            | "hr"
            | "li"
            | "main"
            | "nav"
            | "ol"
            | "p"
            | "pre"
            | "section"
            | "table"
            | "td"
            | "th"
            | "tr"
            | "ul"
            | "text"
    )
}

fn write_chapter<C: CancelCheck>(
    bytes: &[u8],
    out: &mut impl Write,
    cancel: &C,
) -> anyhow::Result<()> {
    let mut reader = Reader::from_reader(DecodingReader::new(bytes));
    reader.config_mut().expand_empty_elements = true;
    let mut buf = Vec::new();
    let mut depth = 0;
    let mut visible_root = None;
    let mut found_content = false;
    let mut hidden = None;
    loop {
        ensure_not_canceled(cancel)?;
        buf.clear();
        let visible = visible_root.is_some() && hidden.is_none();
        match reader.read_event_into(&mut buf)? {
            Event::Start(tag) => {
                depth += 1;
                let name = tag.local_name();
                let name = name.as_ref();
                if visible_root.is_none() && (name == "body" || (depth == 1 && name == "svg")) {
                    visible_root = Some(depth);
                    found_content = true;
                }
                if hidden.is_none()
                    && matches!(
                        name,
                        "head" | "script" | "style" | "template" | "metadata" | "defs" | "case"
                    )
                {
                    hidden = Some(depth);
                } else if visible && block(name) {
                    out.write_all(b"\n")?;
                }
            }
            Event::End(tag) => {
                if visible && block(tag.local_name().as_ref()) {
                    out.write_all(b"\n")?;
                }
                if hidden == Some(depth) {
                    hidden = None;
                }
                if visible_root == Some(depth) {
                    visible_root = None;
                }
                depth -= 1;
            }
            Event::Text(text) if visible => out.write_all(text.as_bytes())?,
            Event::CData(text) if visible => out.write_all(text.as_bytes())?,
            Event::GeneralRef(entity) if visible => {
                if let Some(c) = entity.resolve_char_ref()? {
                    write!(out, "{c}")?;
                } else if let Some(text) = resolve_html5_entity(&entity) {
                    out.write_all(text.as_bytes())?;
                } else {
                    write!(out, "&{};", &*entity)?;
                }
            }
            Event::Eof if depth != 0 => bail!("incomplete EPUB chapter"),
            Event::Eof if !found_content => bail!("EPUB chapter has no XHTML body or SVG root"),
            Event::Eof => break,
            _ => {}
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_visible_nodes_and_preserves_inline_words() {
        let html = "<html><head><title>ignore</title></head><body><p>co<em>op</em> caf&#233;&nbsp;&amp;</p><script>ignore</script><div>next&copy;</div></body></html>";
        let mut out = Vec::new();
        write_chapter(html.as_bytes(), &mut out, &crate::NoCancel).unwrap();
        assert_eq!(
            String::from_utf8(out)
                .unwrap()
                .split_whitespace()
                .collect::<Vec<_>>(),
            ["coop", "café", "&", "next©"]
        );
    }
}
