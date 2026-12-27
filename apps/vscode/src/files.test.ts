import { onTestFinished, test } from 'vite-plus/test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile, readFile, symlink, rm, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { inside, installFolder, extensionInfo } from './files'

test('pack explorer limits resources to children of the project', () => {
  const root = join(tmpdir(), 'reef')
  assert(inside(root, join(root, 'RP')))
  assert(!inside(root, root))
  assert(!inside(root, join(root, '../reef-copy')))
})

test('install from a local folder excludes dependencies and never replaces an existing extension', async () => {
  const root = await mkdtemp(join(tmpdir(), 'salp-install-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'demo')
  await mkdir(join(source, 'node_modules'), { recursive: true })
  const write = (id: string) =>
    writeFile(join(source, 'manifest.json'), JSON.stringify({ name: 'Demo', id, version: '1.0.0' }))
  await write('../escape')
  await assert.rejects(extensionInfo(source))
  await write('demo')
  await writeFile(join(source, 'loader.ts'), 'original')
  await installFolder(root, source, 'demo')
  const dest = join(root, 'salp/extensions/demo')
  assert.deepEqual((await readdir(dest)).sort(), ['loader.ts', 'manifest.json'])
  await writeFile(join(source, 'loader.ts'), 'changed')
  await assert.rejects(installFolder(root, source, 'demo'), /already/)
  assert.equal(await readFile(join(dest, 'loader.ts'), 'utf8'), 'original')
})

test('refuses linked sources and project extension directories', async () => {
  const root = await mkdtemp(join(tmpdir(), 'salp-links-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'demo')
  await mkdir(source)
  await writeFile(join(source, 'manifest.json'), '{"id":"demo","name":"Demo","version":"1"}')
  const other = join(root, 'other')
  await mkdir(other)
  await symlink(other, join(source, 'link'), 'junction')
  await assert.rejects(installFolder(root, source, 'demo'), /symbolic/)
  await rm(join(root, 'salp/extensions'), { recursive: true })
  await symlink(other, join(root, 'salp/extensions'), 'junction')
  await assert.rejects(installFolder(root, source, 'demo'), /Linked/)
  assert.deepEqual(await readdir(other), [])
})
