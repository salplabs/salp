import { expect, it, vi } from 'vite-plus/test'

import { classifyBedrockFile } from './bedrockCatalog'

const classify = vi.hoisted(() => vi.fn())
vi.mock('./languageOps', () => ({ statelessLanguageService: () => ({ request: classify }) }))

it('shares one request between the files asked for in a tick', async () => {
  classify.mockImplementation(async ({ request }) => ({
    kinds: request.files.map((file: { path: string }) => `kind of ${file.path}`)
  }))
  expect(
    await Promise.all([classifyBedrockFile('a.json'), classifyBedrockFile('b.json', '{}')])
  ).toEqual(['kind of a.json', 'kind of b.json'])
  expect(classify).toHaveBeenCalledExactlyOnceWith(
    {
      domain: 'language',
      request: {
        type: 'classifyFiles',
        files: [
          { path: 'a.json', source: '' },
          { path: 'b.json', source: '{}' }
        ]
      }
    },
    undefined
  )
})

it('fails only the files of the failed request', async () => {
  classify
    .mockRejectedValueOnce(new Error('starting'))
    .mockResolvedValueOnce({ kinds: ['geometry'] })
  await expect(classifyBedrockFile('a.json')).rejects.toThrow('starting')
  await expect(classifyBedrockFile('a.json')).resolves.toBe('geometry')
})
