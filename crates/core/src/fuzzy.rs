use crate::{
    cancel::{ensure_not_canceled, CancelCheck},
    config::{Config, OutputOrdering},
    dedupe_ram::RamStore,
    progress::{ProgressEvent, ProgressSink},
    text_line_reader::scan_tokens,
    writer::OutputWriter,
};
use ahash::RandomState;
use hashbrown::HashMap;
use std::fs::File;
use std::time::Instant;

/// Statistics returned by [`fuzzy_dedup_inputs`].
#[derive(Debug, Clone)]
pub struct FuzzyStats {
    /// Total tokens observed across all input files (before exact dedup).
    pub tokens_seen: u64,
    /// Distinct tokens after exact dedup — the number fed into the fuzzy pass.
    pub exact_unique: u64,
    /// Clusters produced by the fuzzy pass — the number of tokens written to
    /// the output file.
    pub clusters_found: u64,
    /// Wall-clock time for the entire operation (both phases).
    pub elapsed: std::time::Duration,
}

// ── Union-Find (path halving + union by rank) ─────────────────────────────────

struct UnionFind {
    parent: Vec<usize>,
    rank: Vec<u8>,
}

impl UnionFind {
    fn new(n: usize) -> Self {
        Self {
            parent: (0..n).collect(),
            rank: vec![0; n],
        }
    }

    /// Path-halving `find` — amortised O(α) per call; avoids recursion.
    fn find(&mut self, mut x: usize) -> usize {
        while self.parent[x] != x {
            // Point x to its grandparent, then follow.
            self.parent[x] = self.parent[self.parent[x]];
            x = self.parent[x];
        }
        x
    }

    /// Union by rank — keeps the tree shallow.
    fn union(&mut self, x: usize, y: usize) {
        let rx = self.find(x);
        let ry = self.find(y);
        if rx == ry {
            return;
        }
        match self.rank[rx].cmp(&self.rank[ry]) {
            std::cmp::Ordering::Less => self.parent[rx] = ry,
            std::cmp::Ordering::Greater => self.parent[ry] = rx,
            std::cmp::Ordering::Equal => {
                self.parent[ry] = rx;
                self.rank[rx] += 1;
            }
        }
    }
}

// ── Bounded Levenshtein distance ──────────────────────────────────────────────

/// Compare only cells within the edit-distance band. Values outside it cannot
/// reach the requested distance and are represented by the capped sentinel.
fn levenshtein_chars(
    a: &[char],
    b: &[char],
    max: usize,
    prev: &mut Vec<usize>,
    curr: &mut Vec<usize>,
    cancel: &impl CancelCheck,
) -> anyhow::Result<usize> {
    let cap = max.saturating_add(1);
    if a.len().abs_diff(b.len()) > max {
        return Ok(cap);
    }
    if a.is_empty() || b.is_empty() {
        return Ok(a.len().max(b.len()));
    }

    prev.resize(b.len() + 1, 0);
    curr.resize(b.len() + 1, 0);
    let initial_end = b.len().min(max);
    for (j, cell) in prev.iter_mut().take(initial_end + 1).enumerate() {
        *cell = j;
    }
    if initial_end < b.len() {
        prev[initial_end + 1] = cap;
    }

    for (row, &a_char) in a.iter().enumerate() {
        let i = row + 1;
        if i % 2_048 == 0 {
            ensure_not_canceled(cancel)?;
        }
        let start = i.saturating_sub(max).max(1);
        let end = i.saturating_add(max).min(b.len());
        curr[start - 1] = if start == 1 { i.min(cap) } else { cap };
        let mut best = curr[start - 1];
        for j in start..=end {
            let sub = usize::from(a_char != b[j - 1]);
            curr[j] = prev[j]
                .saturating_add(1)
                .min(curr[j - 1].saturating_add(1))
                .min(prev[j - 1].saturating_add(sub))
                .min(cap);
            best = best.min(curr[j]);
        }
        if best > max {
            return Ok(cap);
        }
        if end < b.len() {
            curr[end + 1] = cap;
        }
        std::mem::swap(prev, curr);
    }

    Ok(prev[b.len()])
}

#[cfg(test)]
fn levenshtein_bounded(a: &str, b: &str, max: usize) -> usize {
    levenshtein_chars(
        &a.chars().collect::<Vec<_>>(),
        &b.chars().collect::<Vec<_>>(),
        max,
        &mut Vec::new(),
        &mut Vec::new(),
        &crate::NoCancel,
    )
    .unwrap()
}

// ── Public API ────────────────────────────────────────────────────────────────

/// Groups `tokens` into near-duplicate clusters and returns one representative
/// (the **lexicographically smallest** member) per cluster.
///
/// Two tokens end up in the same cluster when their Levenshtein edit distance
/// is ≤ `max_edit`, directly *or* transitively (Union-Find semantics).
///
/// # Output order
///
/// The returned `Vec` is in **unspecified order**; callers that need a specific
/// order should sort afterwards.  [`fuzzy_dedup_inputs`] handles ordering
/// according to `Config::ordering`.
///
/// # Complexity
///
/// Only tokens whose character lengths differ by at most `max_edit` are
/// compared. The worst case is quadratic, so estimated edit work is capped.
///
/// # Cancellation
///
/// Cancellation is checked between phases and periodically during edit work.
pub fn fuzzy_cluster<C: CancelCheck>(
    tokens: &[Box<str>],
    max_edit: usize,
    cancel: &C,
) -> anyhow::Result<Vec<Box<str>>> {
    ensure_not_canceled(cancel)?;
    let n = tokens.len();
    if n == 0 {
        return Ok(Vec::new());
    }

    let mut decoded = Vec::with_capacity(n);
    for (index, token) in tokens.iter().enumerate() {
        if index % 2_048 == 0 {
            ensure_not_canceled(cancel)?;
        }
        decoded.push(token.chars().collect::<Vec<_>>());
    }
    let mut by_length: Vec<_> = (0..n).collect();
    by_length.sort_unstable_by_key(|&index| decoded[index].len());

    const MAX_EDIT_CELLS: usize = 1_000_000_000;
    let mut remaining_work = MAX_EDIT_CELLS;
    let mut uf = UnionFind::new(n);
    let mut comparisons = 0usize;
    let mut prev = Vec::new();
    let mut curr = Vec::new();
    let band = max_edit.saturating_mul(2).saturating_add(1);
    for (position, &i) in by_length.iter().enumerate() {
        for &j in &by_length[position + 1..] {
            let a = &decoded[i];
            let b = &decoded[j];
            if b.len() - a.len() > max_edit {
                break;
            }
            comparisons += 1;
            if comparisons % 8_192 == 0 {
                ensure_not_canceled(cancel)?;
            }
            let estimated_work = a.len().max(1).saturating_mul(b.len().max(1).min(band));
            remaining_work = remaining_work.checked_sub(estimated_work).ok_or_else(|| {
                anyhow::anyhow!(
                    "fuzzy comparison budget exceeded; reduce the vocabulary or edit distance"
                )
            })?;
            if levenshtein_chars(a, b, max_edit, &mut prev, &mut curr, cancel)? <= max_edit {
                uf.union(i, j);
            }
        }
    }
    ensure_not_canceled(cancel)?;

    // For each cluster root collect the index of the lex-smallest token.
    let mut cluster_min: HashMap<usize, usize, RandomState> =
        HashMap::with_capacity_and_hasher(n / 2 + 1, RandomState::new());

    for idx in 0..n {
        if idx % 8_192 == 0 {
            ensure_not_canceled(cancel)?;
        }
        let root = uf.find(idx);
        cluster_min
            .entry(root)
            .and_modify(|best| {
                if tokens[idx] < tokens[*best] {
                    *best = idx;
                }
            })
            .or_insert(idx);
    }

    Ok(cluster_min
        .into_values()
        .map(|idx| tokens[idx].clone())
        .collect())
}

/// Full pipeline: reads `config.inputs`, performs exact deduplication, runs
/// the fuzzy clustering pass, applies output ordering, and writes the result
/// to `config.output`.
///
/// `max_edit` is the Levenshtein distance threshold — typically 1 or 2.
///
/// # Two-phase design
///
/// * **Phase 1 (exact dedup)** — identical tokenisation to the dedup engine;
///   drastically reduces the token count before the expensive fuzzy pass.
/// * **Phase 2 (fuzzy cluster)** — operates on the small exact-unique set,
///   not the full corpus.
///
/// # Zero impact on the core dedup engine
///
/// Runs entirely outside the [`run`] / [`run_with_control`] paths.
///
/// [`run`]: crate::run
/// [`run_with_control`]: crate::run_with_control
pub fn fuzzy_dedup_inputs<P: ProgressSink, C: CancelCheck>(
    config: &Config,
    max_edit: usize,
    progress: &P,
    cancel: &C,
) -> anyhow::Result<FuzzyStats> {
    anyhow::ensure!(
        max_edit >= 1 && max_edit <= 10,
        "max_edit must be between 1 and 10, got {max_edit}"
    );
    config.validate()?;
    config.validate_output_identity(&[])?;
    ensure_not_canceled(cancel)?;

    let started = Instant::now();
    let source = crate::rich_input_resolver::resolve_analysis_inputs(config, progress, cancel)?;
    let config = &source.resolved_config;
    let total_files = config.inputs.len();

    // ── Phase 1: exact dedup ──────────────────────────────────────────────────

    progress.on_event(ProgressEvent::Stage("FuzzyExactDedup"));

    // Use a stable store (preserves insertion order) for PreserveFirstSeen and
    // Alphabetical; unordered for UnorderedFast.
    let mut store = match config.ordering {
        OutputOrdering::UnorderedFast => RamStore::new_unordered(),
        OutputOrdering::PreserveFirstSeen | OutputOrdering::Alphabetical => RamStore::new_stable(),
    };
    store.reserve(16 * 1024);

    let mut tokens_seen: u64 = 0;

    for (idx, path) in config.inputs.iter().enumerate() {
        ensure_not_canceled(cancel)?;
        progress.on_event(ProgressEvent::FileStarted {
            index: idx + 1,
            total: total_files,
        });

        scan_tokens(File::open(path)?, cancel, |raw| {
            tokens_seen += 1;
            if tokens_seen % 8_192 == 0 {
                ensure_not_canceled(cancel)?;
            }
            let token = if config.trim { raw.trim() } else { raw };
            if (config.drop_empty && token.is_empty()) || config.should_drop_by_length(token) {
                return Ok(());
            }
            store.insert(token);
            Ok(())
        })?;

        progress.on_event(ProgressEvent::FileFinished {
            index: idx + 1,
            total: total_files,
        });
    }

    // Materialise as Vec; for a Stable store this preserves insertion order.
    let exact_tokens: Vec<Box<str>> = store.into_tokens();
    let exact_unique = exact_tokens.len() as u64;

    // ── Phase 2: fuzzy clustering ─────────────────────────────────────────────

    progress.on_event(ProgressEvent::Stage("FuzzyClustering"));

    let mut representatives = fuzzy_cluster(&exact_tokens, max_edit, cancel)?;
    let clusters_found = representatives.len() as u64;

    // ── Apply output ordering ─────────────────────────────────────────────────

    match config.ordering {
        OutputOrdering::Alphabetical => {
            representatives.sort_unstable();
        }
        OutputOrdering::PreserveFirstSeen => {
            // Build a position map: token_str → original insertion index.
            // Every representative is guaranteed to be in exact_tokens.
            let mut pos: HashMap<&str, usize, RandomState> =
                HashMap::with_capacity_and_hasher(exact_tokens.len(), RandomState::new());
            for (i, t) in exact_tokens.iter().enumerate() {
                pos.insert(t.as_ref(), i);
            }
            representatives
                .sort_unstable_by_key(|t| pos.get(t.as_ref()).copied().unwrap_or(usize::MAX));
        }
        OutputOrdering::UnorderedFast => {
            // No ordering guarantee required.
        }
    }

    // ── Write output ──────────────────────────────────────────────────────────

    progress.on_event(ProgressEvent::Stage("WritingOutput"));
    ensure_not_canceled(cancel)?;
    let mut writer = OutputWriter::for_config(config)?;
    for token in &representatives {
        ensure_not_canceled(cancel)?;
        writer.write_token(token)?;
    }
    writer.finish_with_cancel(cancel)?;

    Ok(FuzzyStats {
        tokens_seen,
        exact_unique,
        clusters_found,
        elapsed: started.elapsed(),
    })
}

// ── tests ─────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{cancel::NoCancel, config::Config, progress::NoProgress};
    use std::io::Write;
    use tempfile::NamedTempFile;

    // ── helpers ───────────────────────────────────────────────────────────────

    fn write_temp(content: &str) -> NamedTempFile {
        let mut f = NamedTempFile::new().unwrap();
        f.write_all(content.as_bytes()).unwrap();
        f.flush().unwrap();
        f
    }

    fn to_boxed(v: &[&str]) -> Vec<Box<str>> {
        v.iter().map(|s| Box::from(*s)).collect()
    }

    fn sorted_strings(v: Vec<Box<str>>) -> Vec<String> {
        let mut s: Vec<String> = v.into_iter().map(String::from).collect();
        s.sort();
        s
    }

    fn read_output(path: &std::path::Path) -> Vec<String> {
        let content = std::fs::read_to_string(path).unwrap();
        if content.is_empty() {
            vec![]
        } else {
            content.split('\n').map(str::to_string).collect()
        }
    }

    fn cfg_with_output(inputs: Vec<std::path::PathBuf>, output: std::path::PathBuf) -> Config {
        Config {
            inputs,
            output,
            trim: true,
            drop_empty: true,
            ..Config::default()
        }
    }

    // ── levenshtein_bounded ───────────────────────────────────────────────────

    #[test]
    fn lev_identical_strings_is_zero() {
        assert_eq!(levenshtein_bounded("hello", "hello", 3), 0);
    }

    #[test]
    fn lev_empty_a_is_length_of_b() {
        assert_eq!(levenshtein_bounded("", "abc", 5), 3);
    }

    #[test]
    fn lev_single_substitution() {
        assert_eq!(levenshtein_bounded("colour", "color", 2), 1);
    }

    #[test]
    fn lev_capped_when_exceeds_max() {
        assert_eq!(levenshtein_bounded("abcdef", "xyz", 2), 3); // true dist=6, returns max+1=3
    }

    #[test]
    fn lev_length_diff_early_exit() {
        // Length diff = 4 > max = 2 → early exit without DP.
        assert_eq!(levenshtein_bounded("a", "aaaaa", 2), 3);
    }

    #[test]
    fn lev_unicode_chars_count_as_one() {
        // "café" vs "cafe": one substitution (é→e), not multiple bytes.
        assert_eq!(levenshtein_bounded("café", "cafe", 2), 1);
    }

    // ── fuzzy_cluster (pure) ──────────────────────────────────────────────────

    #[test]
    fn edit_band_and_length_candidates_match_the_all_pairs_oracle() {
        fn full_distance(a: &str, b: &str) -> usize {
            let b = b.chars().collect::<Vec<_>>();
            let mut row = (0..=b.len()).collect::<Vec<_>>();
            for (i, a_char) in a.chars().enumerate() {
                let mut diagonal = row[0];
                row[0] = i + 1;
                for (j, &b_char) in b.iter().enumerate() {
                    let prior = row[j + 1];
                    row[j + 1] = (row[j] + 1)
                        .min(prior + 1)
                        .min(diagonal + usize::from(a_char != b_char));
                    diagonal = prior;
                }
            }
            row[b.len()]
        }

        let tokens: Vec<Box<str>> = [
            "", "a", "ab", "abc", "b", "ba", "bac", "c", "café", "cafe", "cafè", "éα", "αé", "é",
            "α", "αα", "🐈", "🐈猫", "猫", "cab", "zzzz", "zzzy", "mmm", "mmmmmm",
        ]
        .into_iter()
        .map(Into::into)
        .collect();
        for max in 0..=4 {
            let mut oracle = UnionFind::new(tokens.len());
            for (i, a) in tokens.iter().enumerate() {
                for (j, b) in tokens.iter().enumerate().skip(i + 1) {
                    let distance = full_distance(a, b);
                    assert_eq!(levenshtein_bounded(a, b, max), distance.min(max + 1));
                    if distance <= max {
                        oracle.union(i, j);
                    }
                }
            }
            let mut representatives = std::collections::BTreeMap::new();
            for (index, token) in tokens.iter().enumerate() {
                representatives
                    .entry(oracle.find(index))
                    .and_modify(|best: &mut &str| *best = (*best).min(token))
                    .or_insert(token);
            }
            let expected = representatives
                .into_values()
                .collect::<std::collections::BTreeSet<_>>();
            let actual = fuzzy_cluster(&tokens, max, &NoCancel).unwrap();
            assert_eq!(
                actual
                    .iter()
                    .map(|token| token.as_ref())
                    .collect::<std::collections::BTreeSet<_>>(),
                expected
            );
        }
    }

    #[test]
    fn empty_tokens_returns_empty() {
        let result = fuzzy_cluster(&[], 1, &NoCancel).unwrap();
        assert!(result.is_empty());
    }

    #[test]
    fn single_token_returns_itself() {
        let tokens = to_boxed(&["hello"]);
        let result = fuzzy_cluster(&tokens, 1, &NoCancel).unwrap();
        assert_eq!(sorted_strings(result), vec!["hello"]);
    }

    #[test]
    fn no_near_duplicates_all_separate() {
        let tokens = to_boxed(&["apple", "mango", "cherry"]);
        let result = fuzzy_cluster(&tokens, 1, &NoCancel).unwrap();
        // All pairwise distances > 1 → each is its own cluster.
        assert_eq!(sorted_strings(result), vec!["apple", "cherry", "mango"]);
    }

    #[test]
    fn one_substitution_clusters_pair() {
        // "colour" / "color": 1 edit → clustered; lex-min is "color".
        let tokens = to_boxed(&["colour", "color"]);
        let result = fuzzy_cluster(&tokens, 1, &NoCancel).unwrap();
        assert_eq!(sorted_strings(result), vec!["color"]);
    }

    #[test]
    fn transitive_clustering_three_tokens() {
        // "abc"↔"abd" (1 edit), "abd"↔"abe" (1 edit) → all three in one cluster.
        // lex-min is "abc".
        let tokens = to_boxed(&["abc", "abd", "abe"]);
        let result = fuzzy_cluster(&tokens, 1, &NoCancel).unwrap();
        assert_eq!(sorted_strings(result), vec!["abc"]);
    }

    #[test]
    fn lex_smallest_is_representative() {
        // "teh" and "the" differ by 2 edits (swap) — within max_edit=2.
        // lex-min: "teh" < "the".
        let tokens = to_boxed(&["the", "teh"]);
        let result = fuzzy_cluster(&tokens, 2, &NoCancel).unwrap();
        assert_eq!(sorted_strings(result), vec!["teh"]);
    }

    #[test]
    fn max_edit_2_clusters_more_aggressively() {
        // "hello" / "helo" (1 edit) / "heo" (2 edits from "hello") → one cluster.
        let tokens = to_boxed(&["hello", "helo", "heo"]);
        let result = fuzzy_cluster(&tokens, 2, &NoCancel).unwrap();
        assert_eq!(sorted_strings(result).len(), 1);
    }

    #[test]
    fn different_clusters_preserved() {
        // "cat"/"hat" (1 edit) cluster together; "dog" is alone.
        let tokens = to_boxed(&["cat", "hat", "dog"]);
        let result = fuzzy_cluster(&tokens, 1, &NoCancel).unwrap();
        let sorted = sorted_strings(result);
        assert_eq!(sorted.len(), 2);
        assert!(sorted.contains(&"cat".to_string()));
        assert!(sorted.contains(&"dog".to_string()));
    }

    #[test]
    fn cancellation_returns_canceled_error() {
        use crate::cancel::CancellationToken;
        let tok = CancellationToken::new();
        tok.cancel();
        // Build a slice large enough to trigger the cancellation check.
        let tokens: Vec<Box<str>> = (0..200u32)
            .map(|i| format!("token{i:04}").into_boxed_str())
            .collect();
        let err = fuzzy_cluster(&tokens, 1, &tok).unwrap_err();
        assert!(crate::cancel::is_canceled_error(&err));
    }

    // ── fuzzy_dedup_inputs (full pipeline) ───────────────────────────────────

    #[test]
    fn pipeline_clusters_typos_and_writes_output() {
        let input = write_temp("colour\ncolor\napple\n");
        let out = NamedTempFile::new().unwrap().into_temp_path();
        let cfg = cfg_with_output(vec![input.path().into()], out.to_path_buf());
        let stats = fuzzy_dedup_inputs(&cfg, 1, &NoProgress, &NoCancel).unwrap();
        assert_eq!(stats.tokens_seen, 3);
        assert_eq!(stats.exact_unique, 3); // all three distinct
        assert_eq!(stats.clusters_found, 2); // "colour"/"color" → 1; "apple" → 1
        let lines = read_output(&out);
        assert_eq!(lines.len(), 2);
        assert!(lines.contains(&"color".to_string()));
        assert!(lines.contains(&"apple".to_string()));
    }

    #[test]
    fn pipeline_exact_duplicates_deduped_before_fuzzy() {
        // "apple" appears 3 times; exact dedup reduces to 1 before fuzzy pass.
        let input = write_temp("apple\napple\napple\n");
        let out = NamedTempFile::new().unwrap().into_temp_path();
        let cfg = cfg_with_output(vec![input.path().into()], out.to_path_buf());
        let stats = fuzzy_dedup_inputs(&cfg, 1, &NoProgress, &NoCancel).unwrap();
        assert_eq!(stats.tokens_seen, 3);
        assert_eq!(stats.exact_unique, 1);
        assert_eq!(stats.clusters_found, 1);
    }

    #[test]
    fn pipeline_empty_input_writes_empty_output() {
        let input = write_temp("");
        let out = NamedTempFile::new().unwrap().into_temp_path();
        let cfg = cfg_with_output(vec![input.path().into()], out.to_path_buf());
        let stats = fuzzy_dedup_inputs(&cfg, 1, &NoProgress, &NoCancel).unwrap();
        assert_eq!(stats.tokens_seen, 0);
        assert_eq!(stats.exact_unique, 0);
        assert_eq!(stats.clusters_found, 0);
        assert!(read_output(&out).is_empty());
    }

    #[test]
    fn pipeline_alphabetical_ordering() {
        let input = write_temp("banana\nbanana\nbarana\napple\n");
        let out = NamedTempFile::new().unwrap().into_temp_path();
        let mut cfg = cfg_with_output(vec![input.path().into()], out.to_path_buf());
        cfg.ordering = OutputOrdering::Alphabetical;
        fuzzy_dedup_inputs(&cfg, 1, &NoProgress, &NoCancel).unwrap();
        let lines = read_output(&out);
        // "banana"/"barana" → cluster rep "banana"; "apple" alone.
        // Alphabetical: ["apple", "banana"]
        assert_eq!(lines, vec!["apple", "banana"]);
    }

    #[test]
    fn pipeline_preserve_first_seen_ordering() {
        // Insertion order: "zzz" first, then "apple"/"appl" cluster.
        let input = write_temp("zzz\napple\nappl\n");
        let out = NamedTempFile::new().unwrap().into_temp_path();
        let mut cfg = cfg_with_output(vec![input.path().into()], out.to_path_buf());
        cfg.ordering = OutputOrdering::PreserveFirstSeen;
        fuzzy_dedup_inputs(&cfg, 1, &NoProgress, &NoCancel).unwrap();
        let lines = read_output(&out);
        // "zzz" seen first → comes first; rep for apple cluster is "appl" (lex-min).
        assert_eq!(lines, vec!["zzz", "appl"]);
    }

    #[test]
    fn pipeline_invalid_max_edit_returns_error() {
        let input = write_temp("hello\n");
        let out = NamedTempFile::new().unwrap().into_temp_path();
        let cfg = cfg_with_output(vec![input.path().into()], out.to_path_buf());
        assert!(fuzzy_dedup_inputs(&cfg, 0, &NoProgress, &NoCancel).is_err());
        assert!(fuzzy_dedup_inputs(&cfg, 11, &NoProgress, &NoCancel).is_err());
    }
}
