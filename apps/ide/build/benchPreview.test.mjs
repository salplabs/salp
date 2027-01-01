import { existsSync } from 'node:fs'
import { mkdtempDisposable, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vite-plus/test'
import { build, preview } from 'vite-plus'
import { withPreviews } from '../bench/preview.mjs'

vi.mock('vite-plus', () => ({ build: vi.fn(), preview: vi.fn() }))

test('a failed benchmark build leaves no temporary output', async () => {
  build.mockRejectedValueOnce(new Error('build failed'))
  await expect(withPreviews({}, vi.fn())).rejects.toThrow('build failed')
  const { outDir } = build.mock.calls[0][0].build
  try {
    expect(existsSync(outDir)).toBe(false)
  } finally {
    await rm(outDir, { recursive: true, force: true })
  }
})

test('a failed comparison closes the other preview and keeps supplied builds', async () => {
  await using before = await mkdtempDisposable(join(tmpdir(), 'bench-before-'))
  await using after = await mkdtempDisposable(join(tmpdir(), 'bench-after-'))
  const close = vi.fn()
  preview.mockResolvedValueOnce({ close }).mockRejectedValueOnce(new Error('preview failed'))
  const builds = { against: before.path, dist: after.path }
  await expect(withPreviews(builds, vi.fn())).rejects.toThrow('preview failed')
  expect(close).toHaveBeenCalledOnce()
  expect(existsSync(before.path)).toBe(true)
  expect(existsSync(after.path)).toBe(true)
})

test('the preview serves compressed WASM and keeps the build until measurement ends', async () => {
  const close = vi.fn()
  preview.mockImplementationOnce(async ({ plugins }) => {
    expect(plugins.some(plugin => plugin.name === 'salp-web-wasm-preview')).toBe(true)
    return { close }
  })
  const folder = await withPreviews({}, async ([server], [folder]) => {
    expect(server.close).not.toHaveBeenCalled()
    expect(existsSync(folder)).toBe(true)
    return folder
  })
  expect(close).toHaveBeenCalledOnce()
  expect(existsSync(folder)).toBe(false)
})
