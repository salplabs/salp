# Build hook types

`extension.d.ts` declares `@salp/build`: the helpers a hook imports and the
`Loader`, `Transformer` and `Rule` types. `salp extension create` copies it
into a new extension as `salp.extension.d.ts`.

Rule ranges are JavaScript string offsets into the original source; Salp
converts them to byte ranges before reporting or fixing a finding.
