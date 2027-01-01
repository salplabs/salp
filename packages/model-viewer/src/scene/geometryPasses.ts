import type { Bone, Euler, Group, Vector3 } from '@salplabs/scene'
import { BoneColumns, type DrawFrame, type DrawPass } from '../animations/renderControllers'
import {
  createEntityTextureMaterial,
  materialDrawing,
  setEntityTextureLayers,
  setEntityTextureLighting,
  setEntityTextureTints,
  type EntityTextureMaterial
} from '../entityTextureMaterial'
import type { MaterialCatalog } from '../materials'
import type { IGeoSchema } from '../schema/model'
import type { ModelTexture as Texture } from './imageCache'
import { BedrockModelInstance } from './bedrockModelInstance'

/** A loaded pass: the geometry and texture layers (bottom first) a render controller draws. */
export type GeometryPass = {
  controller: string
  geometry: IGeoSchema
  textureUrls: readonly string[]
  material: string | null
  /** Where the pass stands beside the model, in model units (a neighbouring block). */
  offset?: readonly [number, number, number]
}

type PassRestPoses = Map<string, { position: Vector3; rotation: Euler }>
type PassBoneLink = {
  bone: Bone
  source: Bone
  rest: { position: Vector3; rotation: Euler }
}

export class GeometryPasses {
  frame?: DrawFrame
  constructor(private readonly body: { getBoneMap(): ReadonlyMap<string, Bone> }) {}

  relink() {
    for (const pass of this.drawn.values()) pass.links = this.linkPassBones(pass)
  }

  clear() {
    this.passGeneration++
    this.frame = undefined
    for (const pass of this.drawn.values()) this.disposePass(pass)
    this.drawn.clear()
  }

  async replace(
    passes: readonly GeometryPass[],
    root: Group,
    catalog: MaterialCatalog,
    loadTexture: (url: string) => Promise<Texture>
  ): Promise<void> {
    const generation = ++this.passGeneration
    const wanted = new Map(passes.map(pass => [pass.controller, pass]))
    for (const [controller, drawn] of this.drawn)
      if (!wanted.has(controller)) {
        this.disposePass(drawn)
        this.drawn.delete(controller)
      }
    await Promise.all(
      Array.from(wanted.values(), async request => {
        const { controller, geometry, textureUrls, material: name, offset } = request
        const key = JSON.stringify({ controller, geometry, textureUrls, material: name, offset })
        const existing = this.drawn.get(controller)
        if (existing?.key === key) return
        // Build from the same snapshot even if the editor mutates geometry during decode.
        const pass = JSON.parse(key) as GeometryPass
        const loaded = await Promise.all(
          pass.textureUrls.map(url => loadTexture(url).catch(() => null))
        )
        if (generation !== this.passGeneration) {
          for (const texture of loaded) texture?.dispose?.()
          return
        }
        if (existing) {
          this.disposePass(existing)
          this.drawn.delete(pass.controller)
        }
        const [texture, ...overlays] = loaded
        if (!texture) {
          for (const overlay of overlays) overlay?.dispose?.()
          return
        }
        const layers = overlays.filter((entry): entry is Texture => !!entry)
        const blend = materialDrawing(pass.material ?? 'entity_alphatest', catalog)
        const material = createEntityTextureMaterial(texture, blend.mode, blend)
        if (layers.length) setEntityTextureLayers(material, layers)
        // A geometry declaring no texture size maps onto its own texture, as the main model does.
        const image = texture.image as { width?: number; height?: number } | undefined
        const description = pass.geometry.description
        const sized =
          (description?.texture_width ?? 0) > 0 && (description?.texture_height ?? 0) > 0
            ? pass.geometry
            : image?.width && image.height && image.width > 1
              ? {
                  ...pass.geometry,
                  description: {
                    ...description,
                    texture_width: image.width,
                    texture_height: image.height
                  }
                }
              : pass.geometry
        const instance = new BedrockModelInstance(sized as IGeoSchema, () => ({
          material,
          key: 'pass',
          alphaMode: blend.mode
        }))
        const rest: PassRestPoses = new Map()
        for (const [name, bone] of instance.boneMap)
          rest.set(name.toLowerCase(), {
            position: bone.position.clone(),
            rotation: bone.rotation.clone()
          })
        instance.setPickable(false)
        if (pass.offset) instance.root.position.set(...pass.offset)
        root.add(instance.root)
        this.drawn.set(pass.controller, {
          key,
          instance,
          material,
          textures: [texture, ...layers],
          rest,
          columns: new BoneColumns([...instance.boneMap.keys()]),
          indices: Uint32Array.from(instance.boneMap.keys(), name => instance.boneIndex(name)!),
          links: this.linkPassBones({ instance, rest })
        })
        const frame = this.frame
        const current = frame?.passes.find(entry => entry.controller === pass.controller)
        if (frame && current) this.apply(frame, current)
      })
    )
    if (generation === this.passGeneration) this.pose()
  }
  private passGeneration = 0
  readonly drawn = new Map<
    string,
    {
      key: string
      instance: BedrockModelInstance
      material: EntityTextureMaterial
      textures: Texture[]
      rest: PassRestPoses
      columns: BoneColumns
      indices: Uint32Array
      /** Its bones that follow one of this model's; relinked when those are rebuilt. */
      links: PassBoneLink[]
    }
  >()

  /** Pair a pass's bones with this model's bones of the same names. */
  private linkPassBones(pass: {
    instance: BedrockModelInstance
    rest: PassRestPoses
  }): PassBoneLink[] {
    const sources = new Map<string, Bone>()
    for (const [name, bone] of this.body.getBoneMap()) sources.set(name.toLowerCase(), bone)
    const links: PassBoneLink[] = []
    for (const [name, bone] of pass.instance.boneMap) {
      const source = sources.get(name.toLowerCase())
      const rest = pass.rest.get(name.toLowerCase())
      if (source && rest) links.push({ bone, source, rest })
    }
    return links
  }

  private disposePass(pass: {
    instance: BedrockModelInstance
    material: EntityTextureMaterial
    textures: readonly Texture[]
  }) {
    pass.instance.dispose()
    pass.material.dispose()
    for (const texture of pass.textures) texture.dispose?.()
  }

  /** Pose each pass's bones as this model's bones of the same names moved from rest. */
  pose() {
    for (const pass of this.drawn.values())
      for (const { bone, source, rest } of pass.links) {
        const restPosition = source.userData.defaultPosition as [number, number, number] | undefined
        const restRotation = source.userData.defaultRotation as [number, number, number] | undefined
        bone.position.set(
          rest.position.x + source.position.x - (restPosition?.[0] ?? source.position.x),
          rest.position.y + source.position.y - (restPosition?.[1] ?? source.position.y),
          rest.position.z + source.position.z - (restPosition?.[2] ?? source.position.z)
        )
        bone.rotation.set(
          rest.rotation.x + source.rotation.x - (restRotation?.[0] ?? source.rotation.x),
          rest.rotation.y + source.rotation.y - (restRotation?.[1] ?? source.rotation.y),
          rest.rotation.z + source.rotation.z - (restRotation?.[2] ?? source.rotation.z)
        )
        bone.scale.copy(source.scale)
      }
  }

  apply(frame: DrawFrame, pass: DrawPass) {
    const drawn = this.drawn.get(pass.controller)
    if (!drawn) return
    pass.show(drawn.columns)
    for (let i = 0; i < drawn.indices.length; i++)
      drawn.instance.setBoneVisibleByIndex(drawn.indices[i]!, !!drawn.columns.shown[i])
    setEntityTextureTints(drawn.material, frame.color, frame.overlay)
    setEntityTextureLighting(drawn.material, pass.lighting)
  }
}
