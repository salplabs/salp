import type { TextureToolkit } from './textureToolkit'
import type { StructureToolkit } from './structureToolkit'

export type PreviewView = 'front' | 'back' | 'left' | 'right' | 'top' | 'isometric'
export type PreviewFrame = { image: ImageData; label: string }
export type ModelInspection = {
  identifier: string
  identifiers: string[]
  bounds: { min: number[]; max: number[] }
  textureSize: number[]
  bones: {
    name: string
    parent: string | null
    cubes: number
    pivot: number[]
    rotation: number[]
  }[]
  faces: { bone: string; cube: number; direction: string; material: string | null; uv: number[] }[]
  materials: string[]
  diagnostics: { code: string; message: string }[]
}
/** Layered lookups for files a preview needs besides its own: legacy parent geometries, linked effects. */
export type GeometrySources = {
  /** Buffer → project → vanilla; `__vanilla__/` paths read vanilla. */
  readText(path: string): Promise<string>
  requestLightningFind(params: {
    fileType: string
    cacheKey: string
    matches: string[]
    fetchAll?: boolean
  }): Promise<string[]>
}

export type ModelToolkit = {
  id: 'model'
  inspect(value: unknown, identifier?: string): ModelInspection
  render(input: {
    value: unknown
    identifier?: string
    texture?: ImageData
    animation?: unknown
    animationId?: string
    times: readonly number[]
    views: readonly PreviewView[]
    isCurrent(): boolean
    /** Where parents the geometry names but lacks are found (vanilla's sheep base). */
    geometrySources?: GeometrySources
    /** A client entity or attachable file to run, as the Play dock does. */
    entityPath?: string
    /** Query values the entity runs under (`is_moving: 1`). */
    scenario?: Record<string, number>
  }): Promise<PreviewFrame[]>
}
/** The effect as the Particle Studio's Recipe reads it. */
export type ParticleRecipeReport = {
  identifier: string | null
  texture: string | null
  material: string | null
  /** One line per section that is authored. */
  sections: Record<string, string>
  events: {
    name: string
    defined: boolean
    when: string[]
    does: string[]
  }[]
  /** Effects its events start, with the file of each one that was found. */
  linked: { effect: string; path: string | null }[]
  curves: { name: string; type: string; input: string | null }[]
  /** Kept in the file, but not part of any section. */
  unknownComponents: string[]
}
export type ParticleToolkit = {
  id: 'particle'
  preview(input: {
    value: Record<string, unknown>
    path: string
    texture?: ImageData
    times: readonly number[]
    seed: number
    variables: Record<string, number>
    isCurrent(): boolean
    /** Where the effects its events start are found. */
    sources?: GeometrySources
  }): Promise<{
    frames: PreviewFrame[]
    /** Particles alive at each time, linked effects included. */
    counts: number[]
    recipe: ParticleRecipeReport
    diagnostics: { code: string; message: string }[]
    diagnosticTotal?: number
  }>
}
export type AgentToolkit = TextureToolkit | ModelToolkit | ParticleToolkit | StructureToolkit

export type AgentVisualHost = {
  toolkit: AgentToolkit
  geometrySources?: GeometrySources
  /** The layered index's world block library, for structure tools. */
  requestWorldBlocks?(): Promise<import('@salplabs/ide-runtime/browser').WorldBlocks>
  readBytes?(path: string): Promise<Uint8Array | null>
  revision?(path: string): string
  decode(path: string, bytes: Uint8Array): Promise<ImageData>
  render(frames: readonly PreviewFrame[], cell: number): Promise<string>
  isCurrent(): boolean
}

export class VisualPreviewError extends Error {
  constructor(
    readonly code: 'PREVIEW_UNAVAILABLE' | 'SOURCE_CHANGED' | 'UNSUPPORTED_PREVIEW',
    message: string
  ) {
    super(message)
  }
}
