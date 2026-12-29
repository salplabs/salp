/**
 * A client entity's render controllers, evaluated every frame in the entity's
 * Molang scope: which controllers draw the default geometry, which parts they
 * show, the material each part is drawn with, the texture of the body layer,
 * and the colour and overlay tints. `part_visibility` and `materials` rules
 * apply in order, so a later matching rule wins.
 */
import { Molang, type MolangEnvironment } from '@salpland/molang'

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value)

export type Rgba = [number, number, number, number]

/** How the scene's light reaches what a controller draws. */
type RenderLighting = {
  /** `ignore_lighting`: every side draws at full brightness. */
  ignore: boolean
  /** `light_color_multiplier`: scales the light. */
  multiplier: number
}

const DEFAULT_LIGHTING: RenderLighting = { ignore: false, multiplier: 1 }

/**
 * A controller that draws a geometry other than the default one (a sheep's
 * wool, a llama's decor): drawn as its own mesh, posed by the default
 * geometry's bones of the same names.
 */
export type RenderPass = {
  /** The render controller's identifier. */
  controller: string
  /** The geometry's identifier, as the definition names it (`geometry.sheep.sheared`). */
  geometry: string
  /** Texture layers, bottom first, as the definition names them. */
  textures: string[]
  material: string | null
  lighting: RenderLighting
  /** Bones of this geometry the controller hides. */
  hiddenBones: (bones: readonly string[]) => string[]
}

/** What the render controllers draw this frame. */
export type RenderFrame = {
  /** Bones no drawing controller shows; none when every bone would hide. */
  hiddenBones: string[]
  /** The definition's material (`blaze_body`) for each bone a rule names. */
  boneMaterials: Map<string, string>
  /** The material the body (`*`) is drawn with, or null when unknown. */
  material: string | null
  /** The body texture as the definition names it (`textures/entity/pig`). */
  texture: string | null
  /**
   * Every texture layer the body controller draws, bottom first, as the
   * definition names them; the material decides how they combine. Layers
   * that pick nothing are left out.
   */
  textures: string[]
  /** Multiplies the drawn colour (sheep wool); null when white. */
  color: Rgba | null
  /** Mixed over the drawn colour by its alpha (hurt, fire, overlay_color); null when none. */
  overlay: Rgba | null
  /**
   * `uv_anim` as `[offsetU, offsetV, scaleU, scaleV]` in texture units, V
   * down; null when the body controller does not animate its UVs.
   */
  uvAnim: [number, number, number, number] | null
  lighting: RenderLighting
  /** Controllers drawing other geometries, in the order the definition lists them. */
  passes: RenderPass[]
}

/** Owned by a viewport. Public snapshots never retain these writable columns. */
export class BoneColumns {
  // Draw results are borrowed. A snapshot gets its own columns in frame().
  fixed?: { owner: RenderControllerRuntime; normal: DrawFrame; hurt: DrawFrame }
  readonly shown: Uint8Array
  readonly materials: (string | undefined)[]
  constructor(readonly names: readonly string[]) {
    this.shown = new Uint8Array(names.length)
    this.materials = new Array(names.length)
  }
}
export type DrawFrame = Omit<RenderFrame, 'hiddenBones' | 'boneMaterials' | 'passes'> & {
  passes: DrawPass[]
}
export type DrawPass = RenderPass & { show: (columns: BoneColumns) => void }

/** The engine's red flash for a hurt entity when a controller names none. */
const DEFAULT_HURT: Rgba = [1, 0, 0, 0.5]

/** `Texture.base` → `base`: resource names as Molang reads them, lowercase. */
const RESOURCE_PATTERN = /^\s*(geometry|texture|material)\.([\w.]+)\s*$/i

/** An expression compiled once, read every frame; undefined when absent or broken. */
type Evaluate = () => unknown

/** Compile `expression` in `scope`, the environment `molang` was created with. */
function compile(molang: Molang, scope: MolangEnvironment, expression: unknown): Evaluate {
  if (typeof expression === 'number' || typeof expression === 'boolean') return () => expression
  if (typeof expression !== 'string' || !expression.trim()) return () => undefined
  try {
    const program = molang.compile(expression)
    return () => program.run(scope)
  } catch {
    return () => undefined
  }
}

/** A condition: a broken one reads as `broken` (a part it guards stays shown). */
function compileCondition(
  molang: Molang,
  scope: MolangEnvironment,
  expression: unknown,
  broken: boolean
): () => boolean {
  if (expression === undefined || expression === '') return () => true
  const evaluate = compile(molang, scope, expression)
  return () => {
    const value = evaluate()
    return value === undefined ? broken : !!value
  }
}

/** A number, or `fallback` when the expression gives none. */
function compileNumber(
  molang: Molang,
  scope: MolangEnvironment,
  expression: unknown,
  fallback: number
): () => number {
  const evaluate = compile(molang, scope, expression)
  return () => {
    const value = evaluate()
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback
  }
}

/** Resource names: `texture.base` evaluates to `'base'`. */
const resourceNames = () =>
  new Proxy(
    {},
    { get: (_target, key) => (typeof key === 'string' ? key.toLowerCase() : undefined) }
  )

/** An `arrays` entry as Molang indexes it: resource names, indices clamped. */
function resourceArray(entries: unknown[], kind: string): MolangEnvironment {
  const names = entries.map(entry => {
    const match = typeof entry === 'string' ? RESOURCE_PATTERN.exec(entry) : null
    return match && match[1]!.toLowerCase() === kind ? match[2]!.toLowerCase() : null
  })
  return new Proxy(names, {
    get: (target, key) => {
      if (typeof key !== 'string' || !/^-?\d+$/.test(key)) return Reflect.get(target, key)
      return target[Math.max(0, Math.min(target.length - 1, Number(key)))] ?? null
    }
  }) as unknown as MolangEnvironment
}

const GROUPS = { geometry: 'geometries', texture: 'textures', material: 'materials' } as const
type Kind = keyof typeof GROUPS

/** A bone pattern (`leg*`) as a case-insensitive matcher. */
export function patternMatcher(pattern: string): RegExp {
  return new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`, 'i')
}

/** One `part_visibility` or `materials` entry: what it gives the bones its pattern matches. */
type PartRule<Value> = {
  pattern: string
  matcher: RegExp
  value: () => Value
  /** Indices of the bones the pattern matches, for the bones last drawn. */
  matches: number[]
}

function partRules<Value>(
  rules: unknown,
  value: (expression: unknown) => () => Value
): PartRule<Value>[] {
  return (Array.isArray(rules) ? rules : []).filter(isObject).flatMap(rule =>
    Object.entries(rule).map(([pattern, expression]) => ({
      pattern,
      matcher: patternMatcher(pattern),
      value: value(expression),
      matches: []
    }))
  )
}

/** One render controller, its Molang and rules compiled once in the entity's scope. */
class ControllerRenderer {
  literal = true
  /** The geometry name this controller draws now (`default`), or null. */
  readonly geometryName: () => string | null
  readonly color: () => Rgba | null
  readonly hurtColor: () => Rgba | null
  readonly fireColor: () => Rgba | null
  readonly overlayColor: () => Rgba | null
  /** `uv_anim`'s offset and scale, each a pair of Molang or numbers; null when absent. */
  readonly uvAnim: () => [number, number, number, number] | null
  readonly lighting: () => RenderLighting
  private readonly textureLayers: (() => string | null)[]
  private readonly visibility: PartRule<boolean>[]
  private readonly materials: PartRule<string | null>[]
  /** The bones the rules' `matches` were computed for. */
  private matchedBones: readonly string[] = []
  private visible = new Uint8Array(0)

  constructor(controller: Json, scope: MolangEnvironment) {
    const conditions = new Molang(scope, { useCache: true })
    /** Compiles expressions that pick a resource name (`base`), or null. */
    const picker = (kind: Kind) => {
      const declared = isObject(controller.arrays) ? controller.arrays[GROUPS[kind]] : undefined
      const array: MolangEnvironment = {}
      for (const [name, entries] of Object.entries(isObject(declared) ? declared : {})) {
        const key = /^array\.(\w+)$/i.exec(name.trim())?.[1]
        if (key && Array.isArray(entries)) array[key.toLowerCase()] = resourceArray(entries, kind)
      }
      const pickerScope = { ...scope, array, [kind]: resourceNames() as MolangEnvironment }
      const molang = new Molang(pickerScope, { useCache: true })
      return (expression: unknown) => {
        // Plain resource references are invariant. Only arrays and expressions
        // need the Molang environment on subsequent frames.
        const literal = typeof expression === 'string' ? RESOURCE_PATTERN.exec(expression) : null
        if (literal && literal[1]!.toLowerCase() === kind && /^[a-z_]\w*$/i.test(literal[2]!)) {
          const name = literal[2]!.toLowerCase()
          return () => name
        }
        this.literal = false
        const evaluate = compile(molang, pickerScope, expression)
        return () => {
          const value = evaluate()
          return typeof value === 'string' ? value : null
        }
      }
    }
    const number = (expression: unknown, fallback: number) =>
      compileNumber(conditions, scope, expression, fallback)
    const rgba = (color: unknown, fallbackAlpha: number): (() => Rgba | null) => {
      if (!isObject(color)) return () => null
      const [r, g, b] = [number(color.r, 1), number(color.g, 1), number(color.b, 1)]
      const a = number(color.a, fallbackAlpha)
      return () => [r(), g(), b(), a()]
    }

    this.geometryName = picker('geometry')(
      typeof controller.geometry === 'string' ? controller.geometry : 'Geometry.default'
    )
    const layers = Array.isArray(controller.textures) ? controller.textures : []
    this.textureLayers = (layers.length ? layers : ['Texture.default'])
      .filter(layer => typeof layer === 'string')
      .map(picker('texture'))
    this.visibility = partRules(controller.part_visibility, condition =>
      compileCondition(conditions, scope, condition, true)
    )
    this.materials = partRules(controller.materials, picker('material'))

    if (
      this.visibility.length ||
      controller.color != null ||
      controller.is_hurt_color != null ||
      controller.on_fire_color != null ||
      controller.overlay_color != null ||
      controller.uv_anim != null ||
      controller.light_color_multiplier != null
    )
      this.literal = false
    this.color = rgba(controller.color, 1)
    this.hurtColor = rgba(controller.is_hurt_color, 0.5)
    this.fireColor = rgba(controller.on_fire_color, 0.5)
    this.overlayColor = rgba(controller.overlay_color, 0)

    const ignore = controller.ignore_lighting === true
    const multiplier = number(controller.light_color_multiplier, 1)
    this.lighting = () => ({ ignore, multiplier: Math.max(0, multiplier()) })

    const anim = controller.uv_anim
    if (isObject(anim)) {
      const offset = Array.isArray(anim.offset) ? (anim.offset as unknown[]) : []
      const scale = Array.isArray(anim.scale) ? (anim.scale as unknown[]) : []
      const [offsetU, offsetV] = [number(offset[0], 0), number(offset[1], 0)]
      const [scaleU, scaleV] = [number(scale[0], 1), number(scale[1], 1)]
      this.uvAnim = () => [offsetU(), offsetV(), scaleU(), scaleV()]
    } else this.uvAnim = () => null
  }

  /** Texture layers, bottom first, by the definition's paths. */
  texturePaths(textures: ReadonlyMap<string, unknown>): string[] {
    const paths: string[] = []
    for (let i = 0; i < this.textureLayers.length; i++) {
      const path = textures.get(this.textureLayers[i]!() ?? '')
      if (typeof path === 'string') paths.push(path)
    }
    return paths
  }

  /** Match every rule's pattern against `bones`, which rarely change between frames. */
  private matchBones(bones: readonly string[]) {
    if (bones === this.matchedBones) return
    this.matchedBones = bones
    if (this.visibility.length) this.visible = new Uint8Array(bones.length)
    for (const rule of [...this.visibility, ...this.materials]) {
      rule.matches.length = 0
      for (let i = 0; i < bones.length; i++) if (rule.matcher.test(bones[i]!)) rule.matches.push(i)
    }
  }

  /** Set `shown[index]` for every bone this controller shows; all without `part_visibility`. */
  markShown(bones: readonly string[], shown: Uint8Array) {
    this.matchBones(bones)
    if (!this.visibility.length) {
      shown.fill(1)
      return
    }
    const visible = this.visible.fill(1)
    for (const rule of this.visibility) {
      const value = rule.value() ? 1 : 0
      for (const index of rule.matches) visible[index] = value
    }
    for (let index = 0; index < visible.length; index++) shown[index]! |= visible[index]!
  }

  readonly hiddenBones = (names: readonly string[]) => {
    const columns = new BoneColumns([...names])
    this.show(columns)
    return hidden(columns)
  }

  readonly show = (columns: BoneColumns) => {
    columns.fixed = undefined
    if (!this.visibility.length) {
      columns.shown.fill(1)
      return
    }
    this.markShown(columns.names, columns.shown.fill(0))
    if (!columns.shown.includes(1)) columns.shown.fill(1)
  }

  /** The material name of the body (`*`) and of each bone; a later rule wins. */
  materialNames(
    bones: readonly string[],
    names: (string | undefined)[],
    definitions: ReadonlyMap<string, unknown>
  ) {
    this.matchBones(bones)
    let body: string | null = null

    for (const rule of this.materials) {
      const name = rule.value()
      if (!name) continue
      if (rule.pattern === '*') body = name
      const material = definitions.get(name)
      const value = typeof material === 'string' ? material : undefined
      if (rule.matches.length === names.length) names.fill(value)
      else for (let j = 0; j < rule.matches.length; j++) names[rule.matches[j]!] = value
    }
    return body
  }

  /** The body's (`*`) material name. */
  bodyMaterialName(): string | null {
    let body: string | null = null
    for (const rule of this.materials) if (rule.pattern === '*') body = rule.value() || body
    return body
  }
}

function hidden(columns: BoneColumns) {
  return columns.names.filter((_, index) => !columns.shown[index])
}

/** A definition's entries by resource name, which Molang reads in lowercase. */
function resourcesByName(entries: unknown): Map<string, unknown> {
  const map = new Map<string, unknown>()
  for (const [key, value] of Object.entries(isObject(entries) ? entries : {})) {
    const name = key.toLowerCase()
    if (!map.has(name)) map.set(name, value)
  }
  return map
}

export class RenderControllerRuntime {
  #literal = true
  /** The controllers the definition lists, each with the condition it draws under. */
  private readonly listed: { id: string; renderer: ControllerRenderer; draws: () => boolean }[]
  private readonly materials: ReadonlyMap<string, unknown>
  private readonly textures: ReadonlyMap<string, unknown>
  private readonly geometries: ReadonlyMap<string, unknown>
  private readonly defaultMaterial: string | null
  private readonly hurtTime: () => number
  private readonly onFire: () => number

  /** `scope` is the entity's Molang environment: its `query` and `variable`. */
  constructor(
    description: unknown,
    controllers: Record<string, unknown>,
    scope: MolangEnvironment
  ) {
    const definition = isObject(description) ? description : {}
    const molang = new Molang(scope, { useCache: true })
    const renderers = new Map<string, ControllerRenderer>()
    for (const [id, controller] of Object.entries(controllers))
      if (isObject(controller)) renderers.set(id, new ControllerRenderer(controller, scope))

    // `["a", {"b": "condition"}]`
    const entries = Array.isArray(definition.render_controllers)
      ? definition.render_controllers
      : []
    this.listed = entries
      .flatMap((entry): [string, unknown][] =>
        typeof entry === 'string' ? [[entry, true]] : isObject(entry) ? Object.entries(entry) : []
      )
      .flatMap(([id, condition]) => {
        const renderer = renderers.get(id)
        if (condition !== true || !renderer?.literal) this.#literal = false
        const draws = compileCondition(molang, scope, condition, false)
        return renderer ? [{ id, renderer, draws }] : []
      })

    this.materials = resourcesByName(definition.materials)
    this.textures = resourcesByName(definition.textures)
    this.geometries = resourcesByName(definition.geometry)
    const material = isObject(definition.materials) ? definition.materials.default : undefined
    this.defaultMaterial = typeof material === 'string' ? material : null
    this.hurtTime = compileNumber(molang, scope, 'query.hurt_time', 0)
    this.onFire = compileNumber(molang, scope, 'query.is_on_fire', 0)
  }

  private definedMaterial(name: string | null | undefined): string | null {
    const material = name ? this.materials.get(name) : undefined
    return typeof material === 'string' ? material : null
  }

  /** What the controllers draw now, for a model with `bones`. */
  frame(bones: readonly string[]): RenderFrame {
    const columns = new BoneColumns([...bones])
    const frame = this.draw(columns)
    const boneMaterials = new Map<string, string>()
    columns.materials.forEach((value, i) => {
      if (value !== undefined) boneMaterials.set(bones[i]!, value)
    })
    return { ...frame, hiddenBones: hidden(columns), boneMaterials }
  }

  private readonly active: ControllerRenderer[] = []
  private readonly other: { id: string; renderer: ControllerRenderer; geometry: string }[] = []
  draw(columns: BoneColumns): DrawFrame {
    // An unconditional list of literal passes cannot change its mesh,
    // texture or bone selection. Still evaluate both query hooks in the
    // original order, including their short-circuit behavior.
    const fixed = columns.fixed
    if (fixed?.owner === this) {
      if (this.hurtTime() > 0) return fixed.hurt
      this.onFire()
      return fixed.normal
    }
    columns.fixed = undefined
    const { active, other } = this
    active.length = other.length = 0
    for (const entry of this.listed) {
      if (!entry.draws()) continue
      const geometry = entry.renderer.geometryName()
      if (geometry === 'default') active.push(entry.renderer)
      else if (geometry) other.push({ id: entry.id, renderer: entry.renderer, geometry })
    }
    const body = active[0]
    columns.materials.fill(undefined)
    const material =
      this.definedMaterial(body?.materialNames(columns.names, columns.materials, this.materials)) ??
      this.defaultMaterial

    const defaultPath = this.textures.get('default')
    const textures = body
      ? body.texturePaths(this.textures)
      : typeof defaultPath === 'string'
        ? [defaultPath]
        : []

    const passes: DrawPass[] = []
    for (const { id, renderer, geometry: name } of other) {
      const geometry = this.geometries.get(name)
      if (typeof geometry !== 'string') continue
      passes.push({
        controller: id,
        geometry,
        textures: renderer.texturePaths(this.textures),
        material: this.definedMaterial(renderer.bodyMaterialName()) ?? material,
        lighting: renderer.lighting(),
        show: renderer.show,
        hiddenBones: renderer.hiddenBones
      })
    }

    const overlay =
      this.hurtTime() > 0
        ? (body?.hurtColor() ?? DEFAULT_HURT)
        : this.onFire() > 0
          ? (body?.fireColor() ?? null)
          : (body?.overlayColor() ?? null)

    // A projectile before its first tick can hide everything. Show its authored pose.
    columns.shown.fill(0)
    for (const renderer of active) renderer.markShown(columns.names, columns.shown)
    if (!columns.shown.includes(1)) columns.shown.fill(1)
    const result = {
      material,
      texture: textures[0] ?? null,
      textures,
      color: body?.color() ?? null,
      overlay: overlay && overlay[3] > 0 ? overlay : null,
      uvAnim: body?.uvAnim() ?? null,
      lighting: body?.lighting() ?? DEFAULT_LIGHTING,
      passes
    }

    if (this.#literal)
      columns.fixed = {
        owner: this,
        normal: { ...result, overlay: null },
        hurt: { ...result, overlay: DEFAULT_HURT }
      }
    return result
  }
}
