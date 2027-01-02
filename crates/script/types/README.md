# Script and build types

`build.d.ts` declares `@salplabs/build`: the build-hook helpers, `Collection`,
`resolveRelative`, and the `Loader`, `Transformer`, `Finalizer`, and `Rule`
types.

`script.d.ts` provides ambient globals for Script API pack scripts (`console`
and `import.meta.glob` / `import.meta.globEager`).

`crates/typescript` writes both to `salp/.local/types` of a project, so they
change only with a new version of Salp.

Rule ranges are JavaScript string offsets into the original source; Salp
converts them to byte ranges before reporting or fixing a finding.
