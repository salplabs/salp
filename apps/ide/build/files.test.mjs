import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished, test } from 'vite-plus/test'
import { readUtf8, walkFiles } from './files.mjs'

test('walkFiles sorts absolute regular-file paths without following directory symlinks', () => {
  const root = mkdtempSync(join(tmpdir(), 'salp-file-inventory-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'nested'))
  writeFileSync(join(root, 'z.txt'), 'z')
  writeFileSync(join(root, 'nested/a.txt'), 'a')
  symlinkSync(join(root, 'z.txt'), join(root, 'nested/linked.txt'))
  symlinkSync(root, join(root, 'nested/cycle'))
  assert.deepEqual(walkFiles(root), [
    join(root, 'nested/a.txt'),
    join(root, 'nested/linked.txt'),
    join(root, 'z.txt')
  ])
  assert.deepEqual(walkFiles(join(root, 'missing')), [])
})

test('readUtf8 rejects damaged encodings and preserves an authored leading BOM', () => {
  const root = mkdtempSync(join(tmpdir(), 'salp-utf8-audit-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const path = join(root, 'source.json')
  writeFileSync(path, Buffer.from([0xff]))
  assert.throws(() => readUtf8(path), TypeError)
  writeFileSync(path, '\uFEFF{}')
  assert.equal(readUtf8(path), '\uFEFF{}')
})
