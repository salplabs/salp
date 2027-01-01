import type { AgentWorkspace } from '../changes/workspace'
import type { ToolResult } from '@salplabs/agent-host/toolBroker'
import {
  VisualPreviewError,
  type AgentVisualHost,
  type GeometrySources,
  type ModelInspection,
  type PreviewFrame,
  type PreviewView
} from './visualToolkit'
import { parseJsonc } from './jsonc'
import { projectPath } from '../projectPaths'
import { captureTextRevision } from './toolSnapshots'

const fail = (output: string): ToolResult => ({ ok: false, output })
const VIEWS: readonly PreviewView[] = ['front', 'back', 'left', 'right', 'top', 'isometric']
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
function boundedInt(value: unknown, fallback: number, max: number) {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > max)
    throw new Error(`Expected an integer from 0 to ${max}.`)
  return value
}
function timesOf(value: unknown, maximum = 30): number[] {
  const times = value === undefined ? [0] : value
  if (
    !Array.isArray(times) ||
    !times.length ||
    times.length > 4 ||
    times.some(
      time => typeof time !== 'number' || !Number.isFinite(time) || time < 0 || time > maximum
    )
  )
    throw new Error(`times must contain 1–4 finite seconds from 0 to ${maximum}.`)
  return [...new Set(times as number[])].sort((a, b) => a - b)
}

/** Re-read captured effective sources before publishing; edits during GPU/async work retire the preview. */
class VisualSources {
  private texts = new Map<string, string>()
  private revisions = new Map<string, string | undefined>()
  private binaries = new Map<string, Uint8Array>()
  constructor(
    private readonly workspace: AgentWorkspace,
    private readonly host: AgentVisualHost
  ) {}
  current = () => this.host.isCurrent() && (this.workspace.isCurrent?.() ?? true)
  async json(raw: unknown): Promise<{ path: string; value: Record<string, unknown> }> {
    const path = typeof raw === 'string' ? projectPath(raw) : null
    if (!path || !/\.jsonc?$/i.test(path))
      throw new Error('path must be a project-relative JSON/JSONC file.')
    const source = await this.workspace.readText(path)
    if (source === null) throw new Error(`File not found: ${path}`)
    if (source.length > 2_000_000)
      throw new Error('Visual inspection supports source files up to 2 MB.')
    this.texts.set(path, source)
    this.revisions.set(path, this.host.revision?.(path))
    return { path, value: record(parseJsonc(source)) }
  }
  /** Layered lookups whose project files are captured like the preview's own source. */
  linked(): GeometrySources | undefined {
    const layered = this.host.geometrySources
    return (
      layered && {
        ...layered,
        readText: async path => {
          const text = await layered.readText(path)
          // Vanilla text differs from (or is missing in) the project and cannot change meanwhile.
          if ((await this.workspace.readText(path)) === text) {
            this.texts.set(path, text)
            this.revisions.set(path, this.host.revision?.(path))
          }
          return text
        }
      }
    )
  }
  async texture(raw: unknown): Promise<ImageData | undefined> {
    if (raw === undefined) return undefined
    const path = typeof raw === 'string' ? projectPath(raw) : null
    if (!path || !/\.(?:png|tga)$/i.test(path))
      throw new Error('texture must be a project-relative PNG/TGA path.')
    const bytes = await (this.host.readBytes?.(path) ?? this.workspace.readBytes?.(path))
    if (!bytes) throw new Error(`Texture not found: ${path}`)
    if (bytes.length > 8_000_000) throw new Error('Preview textures must be smaller than 8 MB.')
    this.binaries.set(path, new Uint8Array(bytes))
    this.revisions.set(path, this.host.revision?.(path))
    const image = await this.host.decode(path, bytes)
    if (image.width > 2048 || image.height > 2048)
      throw new Error('Preview textures support at most 2048 pixels per side.')
    return image
  }
  async verify() {
    if (!this.current()) throw new Error('The preview request was retired.')
    for (const [path, source] of this.texts)
      if ((await this.workspace.readText(path)) !== source)
        throw new VisualPreviewError(
          'SOURCE_CHANGED',
          `${path} changed during inspection. Retry to capture current sources.`
        )
    for (const [path, source] of this.binaries) {
      const current = await (this.host.readBytes?.(path) ?? this.workspace.readBytes?.(path))
      if (
        !current ||
        current.length !== source.length ||
        current.some((byte, index) => byte !== source[index])
      )
        throw new VisualPreviewError(
          'SOURCE_CHANGED',
          `${path} changed during inspection. Retry to capture current sources.`
        )
    }
    for (const [path, revision] of this.revisions)
      if (this.host.revision?.(path) !== revision)
        throw new VisualPreviewError(
          'SOURCE_CHANGED',
          `${path} changed during inspection. Retry to capture current sources.`
        )
    if (!this.current()) throw new Error('The preview request was retired.')
  }
  paths() {
    return [...this.texts.keys(), ...this.binaries.keys()]
  }
  snapshot(path: string) {
    const source = this.texts.get(path)
    return source === undefined ? undefined : captureTextRevision(this.workspace, path, source)
  }
}

async function images(
  host: AgentVisualHost,
  frames: readonly PreviewFrame[]
): Promise<ToolResult['images']> {
  for (const cell of [256, 192, 128]) {
    const data = await host.render(frames, cell)
    if (data.length <= 700_000) return [{ mimeType: 'image/png', data }]
  }
  throw new Error('Preview image exceeds the bounded result budget; request fewer frames.')
}
function summary(model: ModelInspection) {
  return {
    identifier: model.identifier,
    bounds: model.bounds,
    textureSize: model.textureSize,
    materials: model.materials
  }
}

async function inspectModelImpl(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolResult> {
  const host = await workspace.visuals?.('model')
  if (host?.toolkit.id !== 'model') return fail('Model inspection is unavailable in this project.')
  const sources = new VisualSources(workspace, host)
  const source = await sources.json(input.path)
  const model = host.toolkit.inspect(
    source.value,
    typeof input.geometry_id === 'string' ? input.geometry_id : undefined
  )
  const limit = Math.max(1, boundedInt(input.limit, 40, 40))
  const bones = boundedInt(input.bone_offset, 0, 1_000_000),
    faces = boundedInt(input.face_offset, 0, 1_000_000)
  const report = {
    ...summary(model),
    sourcePaths: sources.paths(),
    coordinateSystem: 'viewer basis, X reflected from Bedrock; UVs in logical texels',
    boneOffset: bones,
    faceOffset: faces,
    bones: model.bones.slice(bones, bones + limit),
    boneTotal: model.bones.length,
    nextBoneOffset: bones + limit < model.bones.length ? bones + limit : null,
    faces: model.faces.slice(faces, faces + limit),
    faceTotal: model.faces.length,
    nextFaceOffset: faces + limit < model.faces.length ? faces + limit : null,
    diagnostics: model.diagnostics.slice(0, 20),
    diagnosticTotal: model.diagnostics.length,
    coverage:
      'Explicit geometry source; material names are inspected, gameplay render controllers and linked texture aliases are not resolved.'
  }
  const output = JSON.stringify(report, null, 2)
  if (output.length > 75_000)
    return fail('Inspection page exceeds the result budget. Reduce limit or narrow the source.')
  await sources.verify()
  const revision = sources.snapshot(source.path)
  return {
    ok: true,
    output,
    ...(revision
      ? { data: { version: 1, revisions: [{ path: source.path, after: revision }] } }
      : {})
  }
}

/** A scenario of query numbers; undefined when absent, null when malformed. */
function scenarioOf(value: unknown): Record<string, number> | undefined | null {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const entries = Object.entries(value as Record<string, unknown>)
  if (
    entries.length > 64 ||
    entries.some(([, number]) => typeof number !== 'number' || !Number.isFinite(number))
  )
    return null
  return Object.fromEntries(
    entries.map(([name, number]) => [name.replace(/^(?:query|q)\./i, ''), number as number])
  )
}

async function viewModelImpl(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolResult> {
  const times = timesOf(input.times)
  const views = input.views ?? ['isometric']
  if (
    !Array.isArray(views) ||
    !views.length ||
    views.some(view => !VIEWS.includes(view as PreviewView)) ||
    times.length * views.length > 4
  )
    return fail(
      'Request at most four time/view frames using front, back, left, right, top or isometric.'
    )
  const host = await workspace.visuals?.('model')
  if (host?.toolkit.id !== 'model') return fail('Model previews are unavailable in this project.')
  const sources = new VisualSources(workspace, host)
  const [source, texture, animation] = await Promise.all([
    sources.json(input.path),
    sources.texture(input.texture),
    input.animation_path === undefined ? undefined : sources.json(input.animation_path)
  ])
  const identifier = typeof input.geometry_id === 'string' ? input.geometry_id : undefined
  const model = host.toolkit.inspect(source.value, identifier)
  const scenario = scenarioOf(input.scenario)
  if (scenario === null) return fail('scenario maps query names to numbers.')
  const entityPath = input.entity_path
  if (entityPath !== undefined && (typeof entityPath !== 'string' || !host.geometrySources))
    return fail('entity_path must name a client entity or attachable file in this project.')
  const frames = await host.toolkit.render({
    value: source.value,
    identifier,
    texture,
    animation: animation?.value,
    animationId: typeof input.animation_id === 'string' ? input.animation_id : undefined,
    times,
    views: views as PreviewView[],
    isCurrent: sources.current,
    ...(host.geometrySources ? { geometrySources: host.geometrySources } : {}),
    ...(entityPath ? { entityPath, scenario } : {})
  })
  const rendered = await images(host, frames)
  await sources.verify()
  return {
    ok: true,
    output: JSON.stringify({
      ...summary(model),
      sourcePaths: sources.paths(),
      times,
      views,
      texture: input.texture ?? 'Untextured neutral material',
      framing: 'Each frame is independently fitted to its visible bounds.',
      ...(entityPath ? { entity: entityPath, scenario } : {}),
      coverage: entityPath
        ? "The entity's scripts, animation controllers and render controller part visibility run as in the studio's Play dock under the scenario (unset queries read 0); textures come from texture, not the render controllers. GPU pixels are not guaranteed identical across devices."
        : 'Isolated canonical geometry/animation engine; editor preview Molang defaults, no gameplay controllers, audio, particle events or material alias resolution. GPU pixels are not guaranteed identical across devices.'
    }),
    images: rendered
  }
}

async function previewParticleImpl(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolResult> {
  const times = timesOf(input.times, 5),
    seed = boundedInt(input.seed, 0, 0xffffffff)
  if (
    input.variables !== undefined &&
    (!input.variables || typeof input.variables !== 'object' || Array.isArray(input.variables))
  )
    return fail('variables must be a map of named finite numeric values.')
  const variables = record(input.variables)
  if (
    Object.keys(variables).length > 32 ||
    Object.entries(variables).some(
      ([key, value]) =>
        !/^[a-z_][a-z0-9_]*$/i.test(key) || typeof value !== 'number' || !Number.isFinite(value)
    )
  )
    return fail('variables supports at most 32 named finite numeric values.')
  const host = await workspace.visuals?.('particle')
  if (host?.toolkit.id !== 'particle')
    return fail('Particle previews are unavailable in this project.')
  const sources = new VisualSources(workspace, host)
  const source = await sources.json(input.path)
  if (!source.value.particle_effect) return fail('No particle_effect definition found.')
  const texture = await sources.texture(input.texture)
  const result = await host.toolkit.preview({
    value: source.value,
    path: source.path,
    texture,
    times,
    seed,
    variables: variables as Record<string, number>,
    isCurrent: sources.current,
    sources: sources.linked()
  })
  const rendered = await images(host, result.frames)
  await sources.verify()
  const revision = sources.snapshot(source.path)
  return {
    ok: true,
    ...(revision
      ? { data: { version: 1, revisions: [{ path: source.path, after: revision }] } }
      : {}),
    output: JSON.stringify({
      sourcePaths: sources.paths(),
      recipe: result.recipe,
      times,
      seed,
      variables,
      counts: result.counts,
      diagnostics: result.diagnostics,
      diagnosticTotal: result.diagnosticTotal ?? result.diagnostics.length,
      maxParticles: 256,
      fixedStep: 1 / 60,
      framing: 'Each frame independently fitted; explicit texture override or white fallback.',
      coverage:
        'Seeded runtime with linked effects and flat ground at height 0; no other blocks, so ending inside or outside blocks never happens, and no sound. maxParticles applies to each effect. Molang uses supplied variables and preview query defaults. Simulation is repeatable in this runtime; GPU pixels may differ between devices.'
    }),
    images: rendered
  }
}

async function visualResult(
  work: () => Promise<ToolResult>,
  preview: boolean
): Promise<ToolResult> {
  try {
    const result = await work()
    const report = result.ok ? JSON.parse(result.output) : null
    const completeness = preview
      ? {
          complete: result.ok,
          returned: result.images?.length ?? 0,
          total: result.ok ? 1 : undefined
        }
      : report
        ? {
            complete:
              report.boneOffset === 0 &&
              report.faceOffset === 0 &&
              report.nextBoneOffset === null &&
              report.nextFaceOffset === null &&
              report.diagnosticTotal <= 20,
            returned: report.bones.length + report.faces.length,
            total: report.boneTotal + report.faceTotal,
            reason:
              'Explicit geometry only; page with bone_offset/face_offset. At most 20 compiler diagnostics are shown; diagnosticTotal discloses any cap.'
          }
        : { complete: false }
    const enriched: ToolResult & { data: unknown } = {
      ...result,
      data: {
        ...result.data,
        version: 1,
        completeness,
        ...(preview
          ? { checks: [{ kind: 'preview', state: result.ok ? 'passed' : 'unavailable' }] }
          : {}),
        ...(!result.ok ? { error: { code: 'UNSUPPORTED_PREVIEW', retryable: false } } : {})
      }
    }
    return enriched
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const code = error instanceof VisualPreviewError ? error.code : 'PREVIEW_FAILED'
    const result: ToolResult & { data: unknown } = {
      ok: false,
      output: message,
      data: {
        version: 1,
        error: { code, retryable: code === 'SOURCE_CHANGED' },
        ...(preview
          ? {
              checks: [
                {
                  kind: 'preview',
                  state: code === 'PREVIEW_UNAVAILABLE' ? 'unavailable' : 'failed',
                  message
                }
              ]
            }
          : {})
      }
    }
    return result
  }
}
export const inspectModel = (workspace: AgentWorkspace, input: Record<string, unknown>) =>
  visualResult(() => inspectModelImpl(workspace, input), false)
export const viewModel = (workspace: AgentWorkspace, input: Record<string, unknown>) =>
  visualResult(() => viewModelImpl(workspace, input), true)
export const previewParticle = (workspace: AgentWorkspace, input: Record<string, unknown>) =>
  visualResult(() => previewParticleImpl(workspace, input), true)
