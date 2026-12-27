import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import { attach, selection } from '../src/release.mjs'

const env = {
  GITHUB_EVENT_NAME: 'push',
  GITHUB_REF: 'refs/tags/v1.2.3',
  GITHUB_SHA: 'abc',
  GITHUB_REPOSITORY: 'ada/blocks',
  INPUT_EXPORTS: JSON.stringify([
    { file: 'a.mcaddon', id: '12' },
    { file: 'b.mcworld', id: '14' }
  ])
}
const dirs = []
afterEach(() => dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })))
const release = {
  id: 42,
  tag_name: 'v1.2.3',
  html_url: 'https://github.com/ada/blocks/releases/tag/v1.2.3'
}
function fixture(releases = [], assets = []) {
  const dir = mkdtempSync(join(tmpdir(), 'salp-release-'))
  dirs.push(dir)
  for (const name of ['a.mcaddon', 'b.mcworld', 'unrelated.mcpack'])
    writeFileSync(join(dir, name), name)
  const api = {
    paginate: vi.fn(async path => (path.endsWith('/assets') ? assets : releases)),
    get: vi.fn(async () => ({ sha: 'abc' })),
    request: vi.fn(async (method, path) =>
      path.endsWith('/releases') ? release : { browser_download_url: path }
    )
  }
  return { api, run: () => attach(api, { ...env, INPUT_DIRECTORY: dir }) }
}

it('only selects exact Minecraft artifact IDs from a version tag push', () => {
  expect(selection(env).ids).toBe('12,14')
  for (const change of [
    { GITHUB_EVENT_NAME: 'pull_request' },
    { SALP_TAG_DELETED: 'true' },
    { GITHUB_REF: 'refs/heads/v1.2.3' },
    { GITHUB_REF: 'refs/tags/vnext' },
    { GITHUB_REF: 'refs/tags/v1.2.65536' },
    { INPUT_EXPORTS: '[]' },
    ...['../a.mcpack', 'a.html', 'a.zip'].map(file => ({
      INPUT_EXPORTS: JSON.stringify([{ file, id: '1' }])
    })),
    ...['1,2', [12], '9007199254740993'].map(id => ({
      INPUT_EXPORTS: JSON.stringify([{ file: 'a.mcpack', id }])
    }))
  ])
    expect(() => selection({ ...env, ...change })).toThrow()
})

it('creates only a draft and attaches only the two selected exports', async () => {
  const { api, run } = fixture()
  await run()
  expect(api.get).toHaveBeenCalledWith('/repos/ada/blocks/commits/tags/v1.2.3')
  expect(api.request.mock.calls[0]).toEqual([
    'POST',
    '/repos/ada/blocks/releases',
    { tag_name: 'v1.2.3', draft: true }
  ])
  expect(
    api.request.mock.calls.slice(1).map(([method, path, bytes]) => [method, path, bytes.toString()])
  ).toEqual(
    ['a.mcaddon', 'b.mcworld'].map(name => [
      'POST',
      `https://uploads.github.com/repos/ada/blocks/releases/42/assets?name=${name}`,
      name
    ])
  )
})
it('resumes an existing release without changing identical assets or metadata', async () => {
  const digest = 'sha256:' + createHash('sha256').update('a.mcaddon').digest('hex')
  const { api, run } = fixture([release], [{ name: 'a.mcaddon', digest }])
  await run()
  expect(api.request).toHaveBeenCalledTimes(1)
  expect(api.request.mock.calls[0][1]).toContain('name=b.mcworld')
})
it('fails before writing on collisions, immutable releases, missing downloads or a moved tag', async () => {
  for (const { api, run } of [
    fixture([release], [{ name: 'b.mcworld', digest: 'different' }]),
    fixture([{ ...release, immutable: true }]),
    fixture([release, release])
  ]) {
    await expect(run()).rejects.toThrow()
    expect(api.request).not.toHaveBeenCalled()
  }
  const { api, run } = fixture()
  api.get.mockResolvedValue({ sha: 'moved' })
  await expect(run()).rejects.toThrow(/moved/)
  expect(api.request).not.toHaveBeenCalled()
  await expect(
    attach(api, { ...env, INPUT_DIRECTORY: join(tmpdir(), 'salp-missing-release-directory') })
  ).rejects.toThrow(/Missing/)
  expect(api.request).not.toHaveBeenCalled()
})
