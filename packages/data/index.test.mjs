import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished, test } from 'vite-plus/test'
import { dataDirectory } from './index.mjs'

test('the link must lead to the pinned commit or the local folder', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'salp-data-')))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const commit = '0'.repeat(40)
  const link = join(root, 'packages/data/source')
  for (const path of ['packages/data', 'mine', commit])
    mkdirSync(join(root, path), { recursive: true })
  writeFileSync(join(root, 'data.json'), JSON.stringify({ commit }))
  assert.throws(() => dataDirectory(root), /cargo bedrock-data/)
  symlinkSync(join(root, commit), link, 'junction')
  assert.equal(dataDirectory(root), join(root, commit))
  writeFileSync(join(root, 'data.local.json'), JSON.stringify({ path: './mine' }))
  assert.throws(() => dataDirectory(root), /cargo bedrock-data/)
  rmSync(link)
  symlinkSync(join(root, 'mine'), link, 'junction')
  assert.equal(dataDirectory(root), join(root, 'mine'))
})
