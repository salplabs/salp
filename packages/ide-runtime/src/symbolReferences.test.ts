import { expect, it, vi } from 'vite-plus/test'
import type { LanguageQueryResult, SymbolReferencePage } from '@salpland/protocol'
import { requestSymbolReferences } from './symbolReferences'
const page: SymbolReferencePage = {
  symbol: 'demo:cow',
  kind: 'typed',
  hits: [],
  revision: 8,
  offset: 0,
  total: 0,
  nextOffset: null,
  complete: true,
  coverage: 'Partial project index'
}
it('uses the typed query transport for browser and native sessions without document notifications', async () => {
  const query = vi.fn(async (): Promise<LanguageQueryResult> => ({
    type: 'symbolReferences',
    page
  }))
  const request = {
    path: 'BP/entities/cow.json',
    position: { line: 0, character: 10 },
    allowTextFallback: false,
    offset: 0,
    limit: 50,
    expectedRevision: 8
  }
  expect(await requestSymbolReferences({ ready: Promise.resolve(), query }, request)).toBe(page)
  expect(query).toHaveBeenCalledWith({ type: 'symbolReferences', ...request })
})
it('cancels before readiness and rejects incompatible query results', async () => {
  const controller = new AbortController(),
    query = vi.fn()
  controller.abort()
  await expect(
    requestSymbolReferences(
      { ready: new Promise(() => {}), query },
      {
        path: 'a.json',
        position: { line: 0, character: 0 },
        allowTextFallback: false,
        offset: 0,
        limit: 50
      },
      controller.signal
    )
  ).rejects.toThrow('aborted')
  expect(query).not.toHaveBeenCalled()
  query.mockResolvedValue({ type: 'featureGroups', groups: [] })
  await expect(
    requestSymbolReferences(
      { ready: Promise.resolve(), query },
      {
        path: 'a.json',
        position: { line: 0, character: 0 },
        allowTextFallback: false,
        offset: 0,
        limit: 50
      }
    )
  ).rejects.toThrow('answered with featureGroups')
})
