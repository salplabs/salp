import { expect, it, vi } from 'vite-plus/test'

import { classifyBedrockFile } from './bedrockCatalog'

const classify = vi.hoisted(() => vi.fn<(files: { path: string }[]) => Promise<unknown>>())
vi.mock('./webAdapter', () => ({ classifyWebBedrockFiles: classify }))

it('shares one request between the files asked for in a tick', async () => {
  classify.mockImplementation(async files => files.map(file => `kind of ${file.path}`))
  expect(
    await Promise.all([classifyBedrockFile('a.json'), classifyBedrockFile('b.json', '{}')])
  ).toEqual(['kind of a.json', 'kind of b.json'])
  expect(classify).toHaveBeenCalledExactlyOnceWith([
    { path: 'a.json', source: '' },
    { path: 'b.json', source: '{}' }
  ])
})

it('fails only the files of the failed request', async () => {
  classify.mockRejectedValueOnce(new Error('starting')).mockResolvedValueOnce(['geometry'])
  await expect(classifyBedrockFile('a.json')).rejects.toThrow('starting')
  await expect(classifyBedrockFile('a.json')).resolves.toBe('geometry')
})
