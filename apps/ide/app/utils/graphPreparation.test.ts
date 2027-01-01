// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vite-plus/test'

const catena = vi.hoisted(() => ({ prepareGraph: vi.fn() }))
vi.mock('@salplabs/catena', async importOriginal => ({
  ...(await importOriginal<object>()),
  prepareGraph: catena.prepareGraph
}))

beforeEach(() => {
  vi.resetModules()
  catena.prepareGraph.mockReset().mockResolvedValue(undefined)
})

it('prepares graphs once, for the font of the canvas, when the first canvas loads', async () => {
  await Promise.all([
    import('../../solid/features/flowFeature'),
    import('../../solid/features/modelFeature'),
    import('../../solid/features/dialogueFeature')
  ])
  expect(catena.prepareGraph).not.toHaveBeenCalled()

  await import('~/features/flow/flowPane')
  const { flowTheme } = await import('~/features/flow/flowTheme')
  expect(catena.prepareGraph.mock.calls).toEqual([[flowTheme(document.body).font, true]])

  await import('../../solid/features/dialogue/dialogueCanvas')
  expect(catena.prepareGraph).toHaveBeenCalledOnce()
})

it('prepares graphs when the scene map of a dialogue is the first', async () => {
  await import('../../solid/features/dialogue/dialogueCanvas')
  expect(catena.prepareGraph).toHaveBeenCalledOnce()
})

it('does nothing for the canvas of a model, whose code loads with every model', async () => {
  await import('~/features/model/controllerCanvas')
  expect(catena.prepareGraph).not.toHaveBeenCalled()
})

it('leaves the GPU alone when the user does not want it', async () => {
  const { updatePreference } = await import('./idePreferences')
  updatePreference('editorGpuRendering', false)
  try {
    const { prepareGraphs } = await import('./graphPreparation')
    prepareGraphs()
    expect(catena.prepareGraph).toHaveBeenCalledExactlyOnceWith(expect.any(String), false)
  } finally {
    updatePreference('editorGpuRendering', true)
  }
})

it.each([
  ['fails', () => Promise.reject(new Error('no device'))],
  [
    'throws',
    () => {
      throw new Error('no canvas')
    }
  ]
])('keeps quiet when it %s, and the canvas draws as before', async (_name, fail) => {
  catena.prepareGraph.mockImplementation(fail)
  const { prepareGraphs } = await import('./graphPreparation')
  expect(prepareGraphs).not.toThrow()
  // A rejection that nobody handles fails the run.
  await new Promise(resolve => setTimeout(resolve))
  expect(catena.prepareGraph).toHaveBeenCalledOnce()
})
