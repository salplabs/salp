import { expect, it, vi } from 'vitest'
import { trackLifetimes } from '../../test/lifetimes'
import { provideProjectEditors } from '../../test/projectEditors'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'

const openStructure = vi.hoisted(() => vi.fn())
vi.mock('@salplabs/ide-runtime/browser', async importOriginal => ({
  ...(await importOriginal<object>()),
  openMcstructureSession: openStructure
}))
vi.mock('@salplabs/ide-runtime/browser/shell', async importOriginal => ({
  ...(await importOriginal<object>()),
  formatSource: (await import('../../test/formatSource')).formatSource
}))

const newLifetime = trackLifetimes('reverse')

function setup() {
  const config = { salp: { format: { indent: 2 } } }
  const workspace = createTestProjectWorkspace<unknown>({
    id: 'one',
    session: {},
    fs: { readText: async () => JSON.stringify(config) }
  })
  const { documents, editors } = newLifetime().run(() => provideProjectEditors({ workspace }))
  return { config, documents, services: editors() }
}

it('formats new files with the indent that the project has now', async () => {
  const { config, services } = setup()
  expect(await services.formatText('BP/a.json', '{"a":1}')).toBe('{\n  "a": 1\n}\n')
  config.salp.format.indent = 4
  expect(await services.formatText('BP/a.json', '{"a":1}')).toBe('{\n    "a": 1\n}\n')
})

it('closes a structure that opens after its project ended', async () => {
  const { documents, services } = setup()
  const opening = Promise.withResolvers<{ close(): Promise<void> }>()
  openStructure.mockReturnValueOnce(opening.promise)
  const opened = services.openMcstructureSession(new Uint8Array())
  const closing = documents.dispose()
  const close = vi.fn(async () => {})
  opening.resolve({ close })
  await expect(opened).rejects.toThrow()
  expect(close).toHaveBeenCalledOnce()
  await closing
})
