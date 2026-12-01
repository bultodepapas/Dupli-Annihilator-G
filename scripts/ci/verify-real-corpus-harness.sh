#!/usr/bin/env bash
set -euo pipefail

pwsh -NoProfile -File scripts/bench/run-real-corpus.ps1 -ListScenarios

if [ -d testfiles ]; then
  pwsh -NoProfile -File scripts/bench/run-real-corpus.ps1 -ValidateCorpus -RequireCorpus
else
  echo "testfiles/ not present in this checkout; skipping corpus validation."
fi

if [[ $# -gt 0 ]]; then
  cli="$1"
  scratch="$(mktemp -d)"
  trap 'rm -rf "$scratch"' EXIT
  mkdir -p "$scratch/scripts/bench" "$scratch/apps/cli" "$scratch/testfiles"
  cp scripts/bench/{run-real-corpus.ps1,TokenFingerprint.cs} "$scratch/scripts/bench/"
  cp apps/cli/Cargo.toml "$scratch/apps/cli/"
  cp crates/core/tests/fixtures/public/alice.txt "$scratch/testfiles/spanish.txt"
  cp crates/core/tests/fixtures/public/hefty-water.epub "$scratch/testfiles/La metamorfosis.epub"
  harness="$scratch/scripts/bench/run-real-corpus.ps1"
  pwsh -NoProfile -File "$harness" -Suite smoke-real -CliPath "$cli" -RequireCorpus

  printf 'one two three\n' > "$scratch/testfiles/Test1.csv"
  printf 'five five repeated\n' > "$scratch/testfiles/Test2.csv"
  printf 'two three four\n' > "$scratch/testfiles/Test3.csv"
  if pwsh -NoProfile -File "$harness" -Suite bench-real-core -OutputDir negative -CliPath "$cli" > "$scratch/negative.log" 2>&1; then
    echo "Expected duplicate input to fail the unique-corpus validation" >&2
    exit 1
  fi
  node -e '
    const checks = require(process.argv[1]);
    if (!checks.some(c => c.check === "unique_equals_tokens_seen" && c.passed === false)) process.exit(1);
    if (!checks.filter(c => c.check === "token_content_parity").every(c => c.passed)) process.exit(1);
  ' "$scratch/negative/latest-validations.json"
fi
