import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'vite-plus/test'

const workflows = new URL('../workflows/', import.meta.url)
for (const file of readdirSync(workflows).filter(name => name.endsWith('.yml'))) {
  const yaml = readFileSync(new URL(file, workflows), 'utf8')
  for (const job of yaml.split(/^jobs:\s*$/m)[1].split(/(?=^  [\w-]+:\s*$)/m)) {
    const name = file + ' ' + job.trim().split('\n')[0]
    if (
      /verify\.mjs .*--area (tools|architecture|ide|desktop)|packages\/salp-wasm package/.test(job)
    )
      test(name + ' installs the workspace before checking its packages', () => {
        assert.ok(
          /pnpm install --frozen-lockfile\s*$/m.test(job) ||
            (job.includes('uses: ./.github/actions/setup') && !job.includes('install:'))
        )
      })
    if (job.includes('windows-') && job.includes('release.mjs set-version'))
      test(name + ' fetches long paths before Cargo updates the lockfile', () => {
        assert.match(
          job,
          /rustup show[^]*rust-cache@[^]*fetch-crates\.mjs[^]*release\.mjs set-version/
        )
      })
  }
}

test('retrying a nightly can reuse the release after a failed channel upload', () => {
  const nightly = readFileSync(new URL('nightly.yml', workflows), 'utf8')
  assert.match(
    nightly,
    /gh release view "\$TAG"[^]*isDraft[^]*if .*!= false[^]*gh release create "\$TAG"[^]*fi\n[^]*publish-channel\.mjs/
  )
})
