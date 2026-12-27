# CodeMirror LSP facade provenance

This package started from `@codemirror/lsp-client` 6.2.5 (MIT), published by
the CodeMirror project: <https://github.com/codemirror/lsp-client>.

Salp keeps the source in-tree because its browser and desktop transports need
canonical multi-view documents, cancellation/reconnect guarantees, retained
diagnostics, richer workspace edits, folding adapters, and completion behavior
that is not part of the upstream 6.2.5 surface.

Requests are registered before initialization, looked up by request ID, and
cancelled promises reject immediately. Connection generations isolate queued
requests and notifications across reconnects, including reuse of one transport.
The runtime queue may synthesize a standard JSON-RPC cancellation response for
work that has not reached the server; late replies after cancellation are ignored.

Preserve the completion range adapters, atomic snippet edits, diagnostic
snapshot mappings, and hover/signature cancellation when updating upstream code.
`snippet.ts` replaces `@codemirror/autocomplete`'s single-session `snippet()`
with nested LSP snippet sessions; upstream snippet application must keep routing
through it.

`salpCompletion.ts` captures the private state-effect type emitted by
`@codemirror/autocomplete`'s public `startCompletion` command. CodeMirror keeps
`CompletionContext.explicit` set across later automatic refreshes, so exact
effect identity is needed to distinguish an explicit restart from diagnostics
or another boolean-valued effect. The completion UI regressions cover both
paths and must pass when updating `@codemirror/autocomplete`.

Completion options share their apply handler while keeping each result's mapping
on immutable option metadata. Edit ranges, snippets and commands are prepared
only when an item is accepted. Preserve the speculative/discarded state and
branched-result tests; a shared mutable mapping would corrupt older snapshots.

`panelHandlers.ts` exposes optional host presentation hooks for definition
choices, reference lists, and LSP messages. The IDE installs these through its
CodeMirror extension and renders them with Salp's Solid UI. Standalone
clients without hooks retain the upstream panels. Reference hooks own their
workspace mapping until dismissal; files loaded while resolving references are
added without replacing existing mapping snapshots. Stale requests must not reopen a panel after
the editor changes documents.

When rebasing:

1. Diff upstream `src/` against this directory rather than copying generated
   `dist/` output.
2. Preserve Salp-specific tests and the public package name
   `@salpland/codemirror-lsp`.
3. Run `pnpm check`, the package tests, the IDE tests, and both TypeScript
   typechecks.
4. Update the pinned version in this file and in `package.json` (version and
   description) in the same change.

Lint rejects `@ts-nocheck` in `src/`, and `src/upstream.test.ts` rejects package
name reversion and a provenance-version mismatch.
