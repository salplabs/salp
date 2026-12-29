import mob from '../../../../apps/site/content/guides/custom-mob/pack/RP/models/entity/overbite.geo.json'
import mobSkin from '../../../../apps/site/content/guides/custom-mob/pack/RP/textures/entity/overbite.png'
import sword from '../../../../apps/site/content/guides/custom-sword/model.geo.json'
import swordSkin from '../../../../apps/site/content/guides/custom-sword/pack/RP/textures/items/snaggletooth.png'
import chest from '../../../../apps/site/content/guides/existing-addon/model.geo.json'
import chestSkin from '../../../../apps/site/content/guides/existing-addon/model.png'
import { BedrockModelInstance } from '../../../model-viewer/lib/scene/BedrockModelInstance'
import { createEntityTextureMaterial } from '../../../model-viewer/lib/entityTextureMaterial'

// Each row of the source list gets its own material. All instances retain
// their individual world transforms, bone animation and visibility state.
export async function populate(scene, rigs, bones, count) {
  const sources = [
    [mob, mobSkin],
    [sword, swordSkin],
    [chest, chestSkin]
  ]
  const materials = []
  const columns = Math.ceil(Math.sqrt(count * 1.7))
  const step = 206 / columns
  let cubes = 0
  for (const [file, url] of sources) {
    const source = file['minecraft:geometry'][0]
    const img = new Image()
    img.src = url
    await img.decode()
    const texture = { image: img, version: 0 }
    const binding = { material: createEntityTextureMaterial(texture, 'cutout'), key: 'skin' }
    materials.push(binding.material)
    const resolve = () => binding
    const pool = new Map()
    const size = source.bones.reduce((n, b) => n + (b.cubes?.length ?? 0), 0)
    for (let i = 0; i < count; i += sources.length) {
      const index = i + materials.length - 1
      if (index >= count) break
      const rig = new BedrockModelInstance(source, resolve, false, pool)
      const root = rig.root
      root.position.set(
        ((index % columns) - columns / 2 + 0.5) * step,
        (Math.floor(index / columns) - Math.ceil(count / columns) / 2) * step,
        0
      )
      root.scale.setScalar(step / 42)
      scene.add(root)
      rigs.push(rig)
      for (const bone of rig.boneMap.values()) bones.push(bone)
      cubes += size
    }
  }
  return {
    cubes,
    dispose() {
      for (const material of materials) material.dispose()
    }
  }
}
