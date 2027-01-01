import type { AgentProjectCapabilities, CapabilityStatus } from '@salplabs/agent-host/capabilities'

/** A tiny bounded probe; it never imports or activates a studio or retains GPU resources. */
export function probeAgentRendering(): Pick<AgentProjectCapabilities, 'rendering' | 'gpu'> {
  const unavailable = (reason: string): CapabilityStatus => ({ state: 'unavailable', reason })
  const make = () => {
    try {
      return typeof OffscreenCanvas !== 'undefined'
        ? new OffscreenCanvas(1, 1)
        : typeof document !== 'undefined'
          ? Object.assign(document.createElement('canvas'), { width: 1, height: 1 })
          : null
    } catch {
      return null
    }
  }
  let rendering: CapabilityStatus = unavailable('Canvas2D is unavailable.')
  let gpu: CapabilityStatus = unavailable('WebGL2 is unavailable.')
  const canvas = make()
  try {
    if (canvas?.getContext('2d')) rendering = { state: 'ready' }
  } catch {
    /* An unsupported canvas remains unavailable. */
  } finally {
    if (canvas) {
      canvas.width = 0
      canvas.height = 0
    }
  }
  const gpuCanvas = make()
  let gl: WebGL2RenderingContext | null = null
  try {
    gl = gpuCanvas?.getContext('webgl2', {
      antialias: false,
      preserveDrawingBuffer: false
    }) as WebGL2RenderingContext | null
    if (gl) gpu = { state: 'ready' }
  } catch {
    /* The isolated renderer will not be advertised. */
  } finally {
    if (gl) {
      try {
        const lose = gl.getExtension('WEBGL_lose_context')
        if (lose) lose.loseContext()
        else
          gpu = {
            state: 'unknown',
            reason: 'The GPU probe cannot guarantee immediate context release.'
          }
      } catch {
        gpu = { state: 'unknown', reason: 'The GPU probe could not release its context cleanly.' }
      }
    }
    if (gpuCanvas) {
      gpuCanvas.width = 0
      gpuCanvas.height = 0
    }
  }
  return { rendering, gpu }
}

export const GIT_CAPABILITY_TIMEOUT = 1000
export async function captureProjectCapabilities(input: {
  toolkitIds: readonly string[]
  /** Feature kinds Create Feature can copy. */
  featureKinds: readonly string[]
  /** Whether a vanilla release is downloaded to copy from. */
  vanillaFeatures?: () => Promise<boolean>
  analysis: CapabilityStatus
  native: boolean
  knowledge: boolean
  git?: () => Promise<{ available: boolean; isRepository: boolean; message: string | null }>
  rendering?: () => Pick<AgentProjectCapabilities, 'rendering' | 'gpu'>
}): Promise<AgentProjectCapabilities> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let git: CapabilityStatus = { state: 'unavailable', reason: 'This project has no Git host.' }
  try {
    if (input.git)
      git = await Promise.race([
        input.git().then((status): CapabilityStatus =>
          status.available && status.isRepository
            ? { state: 'ready' }
            : {
                state: 'unavailable',
                reason: (status.message ?? 'Git or a repository is unavailable.').slice(0, 512)
              }
        ),
        new Promise<CapabilityStatus>(resolve => {
          timer = setTimeout(
            () =>
              resolve({
                state: 'pending',
                reason: 'Git status did not finish during capability admission.'
              }),
            GIT_CAPABILITY_TIMEOUT
          )
        })
      ])
  } catch {
    git = { state: 'unavailable', reason: 'Git status is unavailable.' }
  } finally {
    clearTimeout(timer)
  }
  let vanilla: CapabilityStatus = {
    state: 'unavailable',
    reason: 'No vanilla release is downloaded; CreateFeature copies project features only.'
  }
  let vanillaTimer: ReturnType<typeof setTimeout> | undefined
  try {
    if (input.vanillaFeatures) {
      const available = await Promise.race([
        input.vanillaFeatures(),
        new Promise<'pending'>(resolve => {
          vanillaTimer = setTimeout(() => resolve('pending'), GIT_CAPABILITY_TIMEOUT)
        })
      ])
      if (available === 'pending')
        vanilla = { state: 'pending', reason: 'Vanilla packs did not answer during admission.' }
      else if (available) vanilla = { state: 'ready' }
    }
  } catch {
    vanilla = { state: 'unknown', reason: 'Vanilla packs could not be checked.' }
  } finally {
    clearTimeout(vanillaTimer)
  }
  return {
    version: 1,
    project: { state: 'ready' },
    analysis: { ...input.analysis },
    knowledge: input.knowledge
      ? { state: 'ready' }
      : { state: 'unavailable', reason: 'No external knowledge transport is available.' },
    features: {
      state: input.featureKinds.length ? 'ready' : 'unavailable',
      ids: [...new Set(input.featureKinds)],
      vanilla
    },
    // Registered means demand-loadable, not already imported or allocated.
    toolkits: [...new Set(input.toolkitIds)].map(id => ({ id, state: 'ready' as const })),
    git,
    native: { state: input.native ? 'ready' : 'unavailable' },
    ...(input.rendering ?? probeAgentRendering)()
  }
}
