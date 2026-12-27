import { afterEach, expect, it, vi } from 'vite-plus/test'
import { IdeFeatureCatalog } from '~/workbench/editor/ideFeatureCatalog'
import {
  captureProjectCapabilities,
  GIT_CAPABILITY_TIMEOUT,
  probeAgentRendering
} from './projectCapabilities'
import { executeIdeTool, scopeAgentWorkspace, type AgentWorkspace } from './tools'

const ready = { state: 'ready' as const }
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('captures cold registered toolkit IDs without loading implementations and reports missing Git', async () => {
  const load = vi.fn(async () => ({ agentToolkits: [] }))
  const catalog = new IdeFeatureCatalog([{ id: 'custom', agentToolkitIds: ['custom'], load }])
  const capabilities = await captureProjectCapabilities({
    toolkitIds: catalog.listAgentToolkitIds(),
    featureKinds: ['entity'],
    analysis: ready,
    native: false,
    knowledge: true,
    rendering: () => ({ rendering: ready, gpu: { state: 'unavailable' } })
  })
  expect(load).not.toHaveBeenCalled()
  expect(capabilities.toolkits).toEqual([{ id: 'custom', state: 'ready' }])
  expect(capabilities.git.state).toBe('unavailable')
  catalog.dispose()
})

it('reports whether vanilla bases are available beside the feature kinds', async () => {
  const capture = (vanillaFeatures?: () => Promise<boolean>) =>
    captureProjectCapabilities({
      toolkitIds: [],
      featureKinds: ['entity', 'entity', 'block'],
      ...(vanillaFeatures ? { vanillaFeatures } : {}),
      analysis: ready,
      native: false,
      knowledge: true,
      rendering: () => ({ rendering: ready, gpu: ready })
    })
  expect((await capture(async () => true)).features).toEqual({
    state: 'ready',
    ids: ['entity', 'block'],
    vanilla: ready
  })
  expect((await capture(async () => false)).features.vanilla).toEqual({
    state: 'unavailable',
    reason: expect.stringContaining('copies project features only')
  })
  expect((await capture()).features.vanilla.state).toBe('unavailable')
  expect(
    (
      await capture(async () => {
        throw new Error('offline')
      })
    ).features.vanilla.state
  ).toBe('unknown')
})

it('bounds slow Git readiness and preserves explicit unavailable and pending states', async () => {
  vi.useFakeTimers()
  const pending = captureProjectCapabilities({
    toolkitIds: [],
    featureKinds: [],
    analysis: { state: 'pending' },
    native: true,
    knowledge: true,
    git: () => new Promise(() => {}),
    rendering: () => ({ rendering: ready, gpu: { state: 'unknown' } })
  })
  await vi.advanceTimersByTimeAsync(GIT_CAPABILITY_TIMEOUT)
  expect((await pending).git.state).toBe('pending')
  expect((await pending).analysis.state).toBe('pending')
})

it('probes 1px contexts and immediately releases WebGL resources even when release is unavailable', () => {
  const loseContext = vi.fn()
  const canvases: { width: number; height: number }[] = []
  let release = true
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      width: number
      height: number
      constructor(width: number, height: number) {
        this.width = width
        this.height = height
        canvases.push(this)
      }
      getContext(kind: string) {
        return kind === '2d' ? {} : { getExtension: () => (release ? { loseContext } : null) }
      }
    }
  )
  expect(probeAgentRendering()).toEqual({ rendering: ready, gpu: ready })
  expect(loseContext).toHaveBeenCalledOnce()
  expect(canvases.every(canvas => canvas.width === 0 && canvas.height === 0)).toBe(true)
  release = false
  expect(probeAgentRendering().gpu.state).toBe('unknown')
})

it('caches one scoped admission snapshot and rejects unavailable tools before project reads/writes', async () => {
  const captured = await captureProjectCapabilities({
    toolkitIds: [],
    featureKinds: [],
    analysis: { state: 'pending' },
    native: false,
    knowledge: false,
    rendering: () => ({ rendering: { state: 'unavailable' }, gpu: { state: 'unavailable' } })
  })
  const workspace = {
    capabilities: vi.fn(async () => captured),
    diagnostics: vi.fn(),
    readText: vi.fn()
  } as unknown as AgentWorkspace
  let current = true
  const scoped = scopeAgentWorkspace(workspace, () => current)
  await scoped.capabilities!()
  const denied = await executeIdeTool(scoped, 'ReadLints', {})
  expect(denied).toMatchObject({ ok: false, output: expect.stringContaining('pending') })
  expect(workspace.capabilities).toHaveBeenCalledOnce()
  expect(workspace.diagnostics).not.toHaveBeenCalled()
  const report = await executeIdeTool(scoped, 'GetCapabilities', {})
  expect(JSON.parse(report.output).captured).toBe(true)
  current = false
  await expect(scoped.capabilities!()).rejects.toThrow('project changed')
})
