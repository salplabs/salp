import { FONT_SMOOTHING, GlyphAtlas } from './atlas'
import { installStyle } from '../view/style'
import type { Screen } from './screen'
import { BOX_SIZE, GLYPH_FIELDS, SHADER } from './shader'

/** What all surfaces of the page share: the connection to the GPU, its programs and the glyphs. */
export interface Gpu {
  readonly device: GPUDevice
  readonly format: GPUTextureFormat
  readonly layout: GPUBindGroupLayout
  readonly boxPipeline: GPURenderPipeline
  readonly glyphPipeline: GPURenderPipeline
  readonly atlases: Map<string, GlyphAtlas>
  /** The last one that went out of use. Another editor takes it over, which a new one would delay. */
  spareScreen?: Screen | undefined
}

let shared: Promise<Gpu | null> | undefined
/** What {@link connectGpu} returned, for whoever cannot wait. */
export let connected: Gpu | null = null

/**
 * Connects to the GPU, or returns the connection there is. Null without WebGPU. An application that
 * calls it while it starts has nothing left to wait for when the first editor opens.
 */
export function connectGpu(): Promise<Gpu | null> {
  return (shared ??= connect()
    .catch(error => {
      console.warn('The DOM draws the code editor, because the GPU did not start.', error)
      return null
    })
    .then(gpu => (connected = gpu)))
}

async function connect(): Promise<Gpu | null> {
  if (typeof navigator === 'undefined' || !navigator.gpu) return null
  const adapter = await navigator.gpu.requestAdapter()
  // Without a graphics card, the browser would compute every pixel in software.
  if (!adapter || adapter.info?.isFallbackAdapter) return null
  const device = await adapter.requestDevice()
  void device.lost.then(() => {
    shared = undefined
    connected = null
  })
  const format = navigator.gpu.getPreferredCanvasFormat()
  const { VERTEX, FRAGMENT } = GPUShaderStage
  const layout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: VERTEX | FRAGMENT, buffer: {} },
      { binding: 1, visibility: FRAGMENT, texture: {} },
      { binding: 2, visibility: VERTEX, buffer: {} }
    ]
  })
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] })
  const module = device.createShaderModule({ code: SHADER })
  const blend = { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } as const
  const createPipeline = (
    entryPoint: string,
    arrayStride: number,
    attributes: GPUVertexAttribute[]
  ) =>
    device.createRenderPipelineAsync({
      layout: pipelineLayout,
      vertex: {
        module,
        entryPoint,
        buffers: [{ arrayStride, stepMode: 'instance', attributes }]
      },
      fragment: { module, targets: [{ format, blend: { color: blend, alpha: blend } }] },
      primitive: { topology: 'triangle-strip' }
    })
  const pipelines = Promise.all([
    createPipeline('box', BOX_SIZE, [
      { shaderLocation: 0, offset: 0, format: 'sint16x4' },
      { shaderLocation: 1, offset: 8, format: 'uint32' },
      { shaderLocation: 2, offset: 12, format: 'uint32' }
    ]),
    createPipeline('glyph', GLYPH_FIELDS * 4, [
      { shaderLocation: 0, offset: 0, format: 'sint32' },
      { shaderLocation: 1, offset: 4, format: 'uint32' }
    ])
  ])
  const atlases = new Map<string, GlyphAtlas>()
  // While the GPU compiles its programs, this has nothing else to do.
  prepareGlyphs(device, atlases)
  const [boxPipeline, glyphPipeline] = await pipelines
  return { device, format, layout, boxPipeline, glyphPipeline, atlases }
}

/** The glyphs of the last connection. Fonts that finish loading change them. */
let latest: Gpu['atlases'] | undefined

/** Has the browser load the font of an editor and draw it, which would delay the first one. */
function prepareGlyphs(device: GPUDevice, atlases: Gpu['atlases']): void {
  installStyle()
  const editor = document.createElement('div')
  editor.className = 'salp-code'
  editor.hidden = true
  document.body.append(editor)
  const style = getComputedStyle(editor)
  const atlas = useAtlas(
    { device, atlases },
    style,
    Math.round(parseFloat(style.lineHeight)),
    devicePixelRatio
  )
  editor.remove()
  atlas.prepare()
  releaseAtlas({ atlases }, atlas)
  // Only once, so that lost connections are let go, and glyphs always hear of it before the views.
  if (!latest)
    document.fonts.addEventListener('loadingdone', () => {
      for (const atlas of latest!.values()) atlas.readFont()
    })
  latest = atlases
}

/** The glyphs of a font, for as long as a surface uses them. */
export function useAtlas(
  { device, atlases }: Pick<Gpu, 'device' | 'atlases'>,
  style: CSSStyleDeclaration,
  lineHeight: number,
  scale: number
): GlyphAtlas {
  const { fontSize, fontFamily } = style
  const smoothing = style.getPropertyValue(FONT_SMOOTHING)
  const font = `${parseFloat(fontSize) * scale}px ${fontFamily}`
  const height = Math.round(lineHeight * scale)
  const key = `${height} ${scale} ${smoothing} ${font}`
  let atlas = atlases.get(key)
  if (!atlas) atlases.set(key, (atlas = new GlyphAtlas(device, font, height, scale, smoothing)))
  atlas.users++
  return atlas
}

/** The glyphs that went out of use last are kept, because the next editor likely needs them. */
export function releaseAtlas({ atlases }: Pick<Gpu, 'atlases'>, atlas: GlyphAtlas): void {
  if (--atlas.users) return
  for (const [key, other] of atlases)
    if (!other.users && other !== atlas) {
      other.texture.destroy()
      atlases.delete(key)
    }
}
