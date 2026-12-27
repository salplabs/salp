/// <reference types="vite-plus/client" />
import { expect, it } from 'vite-plus/test'
import manifest from '../package.json'
import upstream from '../UPSTREAM.md?raw'

it('pins one upstream @codemirror/lsp-client version across manifest and provenance', () => {
  expect(manifest.name).toBe('@salpland/codemirror-lsp')
  expect(manifest.description).toContain(`@codemirror/lsp-client ${manifest.version}`)
  expect(upstream).toContain(`\`@codemirror/lsp-client\` ${manifest.version}`)
})
