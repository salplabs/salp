# Project search

`compare.mjs` runs two builds of the same search probe in turns and checks that both find the same.

```sh
cargo build --release -p salp_workspace --example search_interactivity_probe
node benchmarks/project-search/compare.mjs BASELINE CANDIDATE --output matcher.jsonl
```

Build the probe once per version and keep the executables. `search_session_probe` in `salp_service` measures a whole session instead, with three searches that overtake each other. It needs `--session`, and takes a folder with `--native-root` to read real files.
