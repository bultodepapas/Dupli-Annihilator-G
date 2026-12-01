use ahash::RandomState;
use anyhow::Context;
use hashbrown::HashSet;
use std::path::Path;

use crate::{
    cancel::{ensure_not_canceled, CancelCheck, NoCancel},
    text_line_reader::scan_tokens,
};

pub struct WordChecker {
    words: HashSet<Box<str>, RandomState>,
}

impl WordChecker {
    pub fn load(path: &Path) -> anyhow::Result<Self> {
        Self::load_with_control(path, &NoCancel)
    }

    pub fn load_with_control(path: &Path, cancel: &impl CancelCheck) -> anyhow::Result<Self> {
        ensure_not_canceled(cancel)?;
        let file = std::fs::File::open(path)
            .with_context(|| format!("cannot open wordlist: {}", path.display()))?;
        let mut words: HashSet<Box<str>, RandomState> = HashSet::with_hasher(RandomState::new());
        scan_tokens(file, cancel, |token| {
            words.get_or_insert_with(token, |token| token.into());
            Ok(())
        })?;
        ensure_not_canceled(cancel)?;
        Ok(Self { words })
    }

    #[inline]
    pub fn contains(&self, word: &str) -> bool {
        self.words.contains(word)
    }

    #[inline]
    pub fn len(&self) -> usize {
        self.words.len()
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.words.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use tempfile::NamedTempFile;

    fn write_temp(content: &str) -> NamedTempFile {
        let mut f = NamedTempFile::new().unwrap();
        f.write_all(content.as_bytes()).unwrap();
        f
    }

    #[test]
    fn test_basic_lookup() {
        let f = write_temp("apple banana cherry\norange");
        let wc = WordChecker::load(f.path()).unwrap();
        assert_eq!(wc.len(), 4);
        assert!(wc.contains("apple"));
        assert!(wc.contains("orange"));
        assert!(!wc.contains("grape"));
    }

    #[test]
    fn test_empty_file() {
        let f = write_temp("");
        let wc = WordChecker::load(f.path()).unwrap();
        assert!(wc.is_empty());
        assert!(!wc.contains("anything"));
    }

    #[test]
    fn test_bom_stripped() {
        let f = write_temp("\u{feff}hello world");
        let wc = WordChecker::load(f.path()).unwrap();
        assert!(wc.contains("hello"));
        assert!(wc.contains("world"));
    }

    #[test]
    fn test_deduplication() {
        let f = write_temp("word word word");
        let wc = WordChecker::load(f.path()).unwrap();
        assert_eq!(wc.len(), 1);
    }
}
