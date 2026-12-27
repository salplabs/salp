The search probe exercises the production matcher and retained service actor.
It preserves every match, full line preview, absolute UTF-16 navigation column,
result order, and replacement behavior. Each comparison checks hashes of every
returned field. Timings use uninstrumented optimized builds; no timing assertions
are part of the tests.

The matching fix advances a UTF-16 cursor through each line once. The session fix
lets the sidebar explicitly supersede older interactive queries. The optional
wire flag defaults to independent searches, so Agent tools and other callers
retain complete results. Sidebar calls assign a per-session intent generation before
asynchronous overlay preparation; the service rejects older/equal intents before
cancelling current work, including when desktop RPC delivery reverses their order.
Callers that omit this optional generation retain admission-order behavior.
Obsolete sidebar rejections are ignored by the existing request/revision guard.
Replacement planning uses its own route.

Full previews remain the Copy Line payload. Their allocation and serialized
response sizes are unchanged. Directory membership and metadata are still
rechecked so external same-revision additions/deletions remain visible.

Measurements were collected on Apple M6, macOS 27.0.1, rustc 1.99.0
(b940084d7, 2026-09-28), aarch64-apple-darwin. Both executables use release
optimization, LTO disabled, 16 codegen units, and identical fixtures/harnesses.
Concurrent compiler activity is recorded in each raw sample; this machine was
shared with other validation work. Alternating pairs reduce ordering effects.

Reproduce with these environment variables for both revisions:

```
export CARGO_TARGET_DIR=target/search-next
export CARGO_BUILD_JOBS=2
export CARGO_PROFILE_RELEASE_LTO=false
export CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16
```

Build `cargo build --offline --release -p salp_workspace --example
search_interactivity_probe` and `cargo build --offline --release -p salp_service
--no-default-features --features native --example search_session_probe` on the
baseline and candidate, preserving the executable after each build. The baseline
uses 5c2bd61e search implementations and the same optional DTO field needed by the
final harness; its behavior ignores supersession. The session harness uses an
identical wire envelope on both revisions.

```
node benchmarks/project-search/compare.mjs BASELINE_MATCHER CANDIDATE_MATCHER --output matcher.jsonl
node benchmarks/project-search/compare.mjs BASELINE_SESSION CANDIDATE_SESSION --session --output delayed.jsonl
node benchmarks/project-search/compare.mjs BASELINE_SESSION CANDIDATE_SESSION --session --native-root NATIVE_FIXTURE --pairs 15 --output native.jsonl
```

The matcher cases use 10,000 ordinary one-line JSON documents and minified Unicode
JSON lines of 256 KiB/~256 hits and 1 MiB/~129 hits. The session fixture has 10,000 files
`BP/e-{index}.json`, each containing `{"value":"needle"}`. Three queries start at
0, 300 and 600 ms. Default session mode injects an asynchronous 1 ms metadata delay
into MemFs to model slow browser/network filesystem work. It is a synthetic I/O
model, not a browser end-to-end measurement. Passing a native fixture root uses
NativeFs with no injected delay.

`matcher-paired.jsonl` contains 5 alternating pairs, 5 timed samples per process after
2 warm-ups. `session-final-delayed-paired.jsonl` contains 5 pairs; the final native
control has 15 pairs. Final summary values are medians. Earlier session raw files
retain the initial prototype and stream-layout experiment for comparison; they
are not measurements of the final opt-in implementation.


| Production path | Baseline median | Candidate median | Interpretation |
| --- | ---: | ---: | --- |
| Matcher, 10,000 ordinary JSON files | 1.888 ms | 1.583 ms | 16.1% faster |
| Matcher, minified 256 KiB Unicode JSON | 36.830 ms | 1.096 ms | 97.0% faster |
| Matcher, minified 1 MiB Unicode JSON | 68.440 ms | 2.557 ms | 96.3% faster |
| Latest query, synthetic asynchronous metadata model | 4267.626 ms | 1604.322 ms | 62.4% faster |
| Latest query, real native filesystem control | 77.818 ms | 76.512 ms | Neutral within variation; no speedup claimed |

All five matcher pairs improve for each fixture; all five final delayed-I/O
pairs improve. The delayed model's median metadata calls fall from 30,003 to
13,745 and obsolete queries return `cancelled`; the latest query retains all
10,000 matches. Native queries finish before the next starts and perform the
same filesystem work on both versions. `summary.json` includes compiler-load
ranges and medians from the complete raw observations.
