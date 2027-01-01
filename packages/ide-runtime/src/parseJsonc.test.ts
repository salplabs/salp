import { afterEach, expect, it, vi } from 'vite-plus/test'
import { isJsonView, jsonTransfer } from '@salplabs/protocol'
import { jsonBufferFixtures } from '../../protocol/src/fixtures/jsonBufferFixtures'
import { formatSource, parseJsonc } from './parseJsonc'

const runtime = vi.hoisted(() => ({
  kind: 'browser',
  request: vi.fn(),
  ensure: vi.fn()
}))
vi.mock('./runtimeKind', () => ({ detectRuntimeKind: () => runtime.kind }))
vi.mock('./nativeInvoke', () => ({
  nativeInvoke: async (_cmd: string, request: unknown) => runtime.request(request)
}))
vi.mock('./serviceFrames', () => ({
  encodeRequestFrame: (value: unknown) => value,
  decodeResponseFrame: (response: unknown) => ({ domain: 'language', response })
}))
vi.mock('./nativeProtocol', () => ({ ensureNativeProtocol: runtime.ensure }))
vi.mock('./languageOps', () => ({
  statelessLanguageService: () => ({ request: runtime.request })
}))
afterEach(() => vi.clearAllMocks())

it.each(['browser', 'tauri'])(
  'opens the Rust JSON arena lazily on %s without materializing a value response',
  async kind => {
    runtime.kind = kind
    const fixture = jsonBufferFixtures['ascii.jsonc']!
    runtime.request.mockResolvedValue({ type: 'jsonBuffer', buffer: fixture.bytes })
    const value = (await parseJsonc(fixture.source)) as Record<string, unknown>
    expect(isJsonView(value)).toBe(true)
    expect(jsonTransfer(value)?.bytes).toBe(fixture.bytes)
    expect(value['minecraft:entity']).toEqual(
      (fixture.expected as Record<string, unknown>)['minecraft:entity']
    )
    expect(runtime.ensure).toHaveBeenCalledTimes(kind === 'tauri' ? 1 : 0)
    if (kind === 'tauri') expect(runtime.ensure).toHaveBeenCalledWith(['language'])
    expect(runtime.request.mock.calls.at(-1)?.[0]).toEqual({
      domain: 'language',
      request: { type: 'parseJsonc', source: fixture.source }
    })
  }
)

it.each(['browser', 'tauri'])('formats with the project config on %s', async kind => {
  runtime.kind = kind
  runtime.request.mockResolvedValueOnce({ type: 'formatted', text: '{}\n' })
  await expect(formatSource({ path: 'a.json', source: '{ }', config: '{}' })).resolves.toBe('{}\n')
  expect(runtime.request.mock.calls.at(-1)?.[0]).toEqual({
    domain: 'language',
    request: { type: 'formatSource', path: 'a.json', source: '{ }', config: '{}' }
  })
  expect(runtime.ensure).toHaveBeenCalledTimes(kind === 'tauri' ? 1 : 0)
  runtime.request.mockResolvedValueOnce({ type: 'formatted' })
  await expect(formatSource({ path: 'a.lang', source: '' })).resolves.toBeNull()
})
