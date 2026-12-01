use dedupe_core::{
    fuzzy_dedup_inputs, ngram_extract, run, set_op, token_frequency, Config, DiskAlphabeticalMode,
    Mode, NoCancel, NoProgress, OutputOrdering, SetOp,
};
use std::{
    fs,
    path::{Path, PathBuf},
};

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/public")
        .join(name)
}

#[test]
fn mixed_public_documents_match_in_ram_and_external_sort() {
    let dir = tempfile::tempdir().unwrap();
    let mut config = Config {
        inputs: ["alice.txt", "minimal-document.pdf", "hefty-water.epub"]
            .map(fixture)
            .into(),
        output: dir.path().join("words"),
        mode: Mode::Ram,
        ordering: OutputOrdering::Alphabetical,
        ..Config::default()
    };
    let ram = run(&config, NoProgress).unwrap();
    assert!(ram.failed_pdfs.is_empty());
    let words = fs::read_to_string(&config.output).unwrap();
    for word in ["Alice", "consetetur", "Hefty", "⟶"] {
        assert!(words.lines().any(|token| token == word), "missing {word}");
    }
    assert!(!words.lines().any(|token| token == "font-family"));
    config.mode = Mode::Disk;
    config.disk_alphabetical_mode = DiskAlphabeticalMode::GlobalPerfect;
    let disk = run(&config, NoProgress).unwrap();
    assert_eq!(
        (disk.tokens_seen, disk.unique_tokens),
        (ram.tokens_seen, ram.unique_tokens)
    );
    assert_eq!(words, fs::read_to_string(&config.output).unwrap());
}

#[test]
fn analyses_use_document_text_on_both_sides() {
    let dir = tempfile::tempdir().unwrap();
    let pdf = fixture("minimal-document.pdf");
    let epub = fixture("hefty-water.epub");
    let config = Config {
        inputs: vec![pdf.clone()],
        output: dir.path().join("results"),
        ..Config::default()
    };
    let counts = token_frequency(&config, &NoProgress, &NoCancel).unwrap();
    assert!(counts
        .iter()
        .any(|(token, count)| token.as_ref() == "Lorem" && *count == 4));
    ngram_extract(2, &config, &NoProgress, &NoCancel).unwrap();
    assert!(fs::read_to_string(&config.output)
        .unwrap()
        .contains("Lorem ipsum"));
    fuzzy_dedup_inputs(
        &Config {
            inputs: vec![epub.clone()],
            ..config.clone()
        },
        1,
        &NoProgress,
        &NoCancel,
    )
    .unwrap();
    assert!(fs::read_to_string(&config.output)
        .unwrap()
        .lines()
        .any(|w| w == "Hefty"));
    let needles = dir.path().join("needles.txt");
    fs::write(&needles, "consetetur Hefty absent").unwrap();
    set_op(
        &[pdf, epub],
        SetOp::Intersect,
        &Config {
            inputs: vec![needles],
            ..config.clone()
        },
        &NoProgress,
        &NoCancel,
    )
    .unwrap();
    assert_eq!(
        fs::read_to_string(config.output).unwrap(),
        "consetetur\nHefty"
    );
}

#[test]
fn unreadable_inputs_preserve_destination_and_empty_text_can_succeed() {
    let dir = tempfile::tempdir().unwrap();
    let bad = dir.path().join("missing.epub");
    let config = Config {
        inputs: vec![bad.clone()],
        output: dir.path().join("saved"),
        ..Config::default()
    };
    fs::write(&config.output, "prior output").unwrap();
    assert!(run(&config, NoProgress)
        .unwrap_err()
        .to_string()
        .contains("missing.epub"));
    let mixed = Config {
        inputs: vec![fixture("minimal-document.pdf"), bad],
        ..config.clone()
    };
    assert!(ngram_extract(2, &mixed, &NoProgress, &NoCancel).is_err());
    assert_eq!(fs::read(&config.output).unwrap(), b"prior output");
    let empty = dir.path().join("empty.txt");
    fs::write(&empty, []).unwrap();
    assert_eq!(
        run(
            &Config {
                inputs: vec![empty],
                ..config.clone()
            },
            NoProgress
        )
        .unwrap()
        .tokens_seen,
        0
    );
    assert_eq!(fs::read(config.output).unwrap(), b"");
}

#[test]
fn missing_epub_spine_resource_is_reported_before_publication() {
    let dir = tempfile::tempdir().unwrap();
    let damaged = dir.path().join("book.epub");
    let mut original =
        zip::ZipArchive::new(fs::File::open(fixture("hefty-water.epub")).unwrap()).unwrap();
    let mut copy = zip::ZipWriter::new(fs::File::create(&damaged).unwrap());
    for index in 0..original.len() {
        let entry = original.by_index(index).unwrap();
        if !entry.name().unwrap().ends_with("heftywater.xhtml") {
            copy.raw_copy_file(entry).unwrap();
        }
    }
    copy.finish().unwrap();
    let config = Config {
        inputs: vec![damaged],
        output: dir.path().join("words"),
        ..Config::default()
    };
    let message = run(&config, NoProgress).unwrap_err().to_string();
    assert!(message.contains("missing EPUB spine resource"), "{message}");
    assert!(!config.output.exists());
}
