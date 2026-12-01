use crate::cancel::{ensure_not_canceled, CancelCheck};
use crate::token_iter::{is_delim, TokenIter};
use std::io::{BufRead, ErrorKind, Read};

pub(crate) const IO_BUFFER_BYTES: usize = 64 * 1024;
pub(crate) const MAX_TOKEN_BYTES: usize = 16 * 1024 * 1024;

pub(crate) enum TokenEvent<'a> {
    Token(&'a str),
    LineBreak,
}

#[derive(Clone, Copy)]
pub(crate) struct ScanOptions {
    pub(crate) starts_file: bool,
    pub(crate) ends_file: bool,
    pub(crate) track_lines: bool,
}

impl Default for ScanOptions {
    fn default() -> Self {
        Self {
            starts_file: true,
            ends_file: true,
            track_lines: false,
        }
    }
}

pub(crate) fn scan_tokens(
    reader: impl Read,
    cancel: &impl CancelCheck,
    mut visit: impl FnMut(&str) -> anyhow::Result<()>,
) -> anyhow::Result<u64> {
    scan_token_events(reader, cancel, ScanOptions::default(), |event| {
        if let TokenEvent::Token(token) = event {
            visit(token)?;
        }
        Ok(())
    })
}

pub(crate) fn scan_token_events(
    mut reader: impl Read,
    cancel: &impl CancelCheck,
    options: ScanOptions,
    mut visit: impl FnMut(TokenEvent<'_>) -> anyhow::Result<()>,
) -> anyhow::Result<u64> {
    let mut buffer = vec![0; IO_BUFFER_BYTES + 3];
    let mut carry = 0;
    let mut bytes_read = 0;
    let mut first = true;
    let mut skip_partial = !options.starts_file;
    let mut pending = String::new();

    let mut feed = |mut text: &str| -> anyhow::Result<()> {
        if text.is_empty() {
            return Ok(());
        }
        if first {
            first = false;
            if options.starts_file {
                text = text.strip_prefix('\u{feff}').unwrap_or(text);
            }
        }
        if skip_partial {
            let Some((i, delimiter)) = text.char_indices().find(|&(_, c)| is_delim(c)) else {
                return Ok(());
            };
            text = &text[i + delimiter.len_utf8()..];
            skip_partial = false;
        }

        if options.track_lines {
            for line in text.split_inclusive('\n') {
                feed_tokens(line, &mut pending, &mut visit)?;
                if line.ends_with('\n') {
                    visit(TokenEvent::LineBreak)?;
                }
            }
        } else {
            feed_tokens(text, &mut pending, &mut visit)?;
        }
        Ok(())
    };

    loop {
        ensure_not_canceled(cancel)?;
        let read = match reader.read(&mut buffer[carry..carry + IO_BUFFER_BYTES]) {
            Err(error) if error.kind() == ErrorKind::Interrupted => continue,
            result => result?,
        };
        if read == 0 {
            if options.ends_file && carry != 0 {
                feed("\u{fffd}")?;
            }
            break;
        }

        bytes_read += read as u64;
        let end = carry + read;
        let mut rest = &buffer[..end];
        carry = 0;
        while !rest.is_empty() {
            match std::str::from_utf8(rest) {
                Ok(text) => {
                    feed(text)?;
                    break;
                }
                Err(error) => {
                    let (valid, invalid) = rest.split_at(error.valid_up_to());
                    feed(std::str::from_utf8(valid).expect("validated UTF-8 prefix"))?;
                    let Some(invalid_len) = error.error_len() else {
                        carry = invalid.len();
                        break;
                    };
                    feed("\u{fffd}")?;
                    rest = &invalid[invalid_len..];
                }
            }
        }
        buffer.copy_within(end - carry..end, 0);
    }

    ensure_not_canceled(cancel)?;
    if options.ends_file && !pending.is_empty() {
        visit(TokenEvent::Token(&pending))?;
    }
    Ok(bytes_read)
}

fn feed_tokens(
    text: &str,
    pending: &mut String,
    visit: &mut impl FnMut(TokenEvent<'_>) -> anyhow::Result<()>,
) -> anyhow::Result<()> {
    if text.is_empty() {
        return Ok(());
    }

    let end = text.as_ptr() as usize + text.len();
    let is_last_fragment = |token: &str| token.as_ptr() as usize + token.len() == end;
    let mut tokens = TokenIter::new(text);
    let mut first = tokens.next();
    if !pending.is_empty() {
        if let Some(token) = first.filter(|token| token.as_ptr() == text.as_ptr()) {
            anyhow::ensure!(
                pending.len() + token.len() <= MAX_TOKEN_BYTES,
                "token exceeds the {MAX_TOKEN_BYTES} byte limit"
            );
            pending.push_str(token);
            if is_last_fragment(token) {
                return Ok(());
            }
            first = tokens.next();
        }
        visit(TokenEvent::Token(pending))?;
        pending.clear();
    }

    for token in first.into_iter().chain(tokens) {
        if is_last_fragment(token) {
            pending.push_str(token);
        } else {
            visit(TokenEvent::Token(token))?;
        }
    }
    Ok(())
}

pub struct LossyLineReader<R: BufRead> {
    inner: R,
    raw: Vec<u8>,
    first_line: bool,
}

impl<R: BufRead> LossyLineReader<R> {
    pub fn new(inner: R) -> Self {
        Self::with_raw_capacity(inner, 64 * 1024)
    }

    pub fn with_raw_capacity(inner: R, raw_capacity: usize) -> Self {
        Self {
            inner,
            raw: Vec::with_capacity(raw_capacity),
            first_line: true,
        }
    }

    pub fn read_line(&mut self, out: &mut String) -> std::io::Result<usize> {
        self.raw.clear();
        let n = self.inner.read_until(b'\n', &mut self.raw)?;
        out.clear();
        if n == 0 {
            return Ok(0);
        }

        let decoded = String::from_utf8_lossy(&self.raw);
        let text = if self.first_line {
            self.first_line = false;
            decoded.strip_prefix('\u{feff}').unwrap_or(decoded.as_ref())
        } else {
            decoded.as_ref()
        };
        out.push_str(text);
        Ok(n)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::NoCancel;

    struct SmallReads<'a> {
        remaining: &'a [u8],
        limit: usize,
    }

    impl Read for SmallReads<'_> {
        fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
            let len = buffer.len().min(self.limit);
            self.remaining.read(&mut buffer[..len])
        }
    }

    #[test]
    fn chunking_preserves_lossy_utf8_bom_and_delimiters() {
        let bytes =
            b"\xef\xbb\xbfcat,\xc3\xa9toile\xe2\x80\x83\xef\xbb\xbfword;\x0b\xf0\x80bad\xe2\x82";
        let decoded = String::from_utf8_lossy(bytes);
        let expected =
            TokenIter::new(decoded.strip_prefix('\u{feff}').unwrap()).collect::<Vec<_>>();
        for limit in 1..=12 {
            let reader = SmallReads {
                remaining: bytes,
                limit,
            };
            let mut actual = Vec::new();
            let scanned = scan_tokens(reader, &NoCancel, |token| {
                actual.push(token.to_owned());
                Ok(())
            })
            .unwrap();
            assert_eq!(actual, expected, "read limit {limit}");
            assert_eq!(scanned, bytes.len() as u64);
        }
    }

    #[test]
    fn incomplete_sampling_edges_are_not_tokens() {
        let options = ScanOptions {
            starts_file: false,
            ends_file: false,
            track_lines: false,
        };
        let mut tokens = Vec::new();
        let read = scan_token_events(
            "left one\u{2003}two right".as_bytes(),
            &NoCancel,
            options,
            |event| {
                if let TokenEvent::Token(token) = event {
                    tokens.push(token.to_owned());
                }
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(read, "left one\u{2003}two right".len() as u64);
        assert_eq!(tokens, ["one", "two"]);
    }

    #[test]
    fn over_budget_token_returns_a_clear_error() {
        let reader = std::io::repeat(b'x').take(MAX_TOKEN_BYTES as u64 + 1);
        let error = scan_tokens(reader, &NoCancel, |_| {
            panic!("unfinished token was emitted")
        })
        .unwrap_err();
        assert!(error.to_string().contains("token exceeds"));
    }
}
