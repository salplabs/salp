import { Bone, Group, MathUtils, Vector3 } from '@salplabs/scene'
import { type CompiledBedrockGeometry } from './core/types'
import { locatorScaleCompensation } from './core/math'

export class ModelLocators {
  private readonly names = new Map<string, Group>()
  private targets: Group[] = []
  get(name: string) {
    return this.names.get(name)
  }
  get all(): readonly Group[] {
    return this.targets
  }
  clear() {
    for (const locator of this.targets) locator.removeFromParent()
    this.names.clear()
    this.targets = []
  }
  install(compiled: CompiledBedrockGeometry, bones: ReadonlyMap<string, Bone>) {
    const targets = this.targets
    let stable = targets.length === compiled.locators.length
    if (stable) {
      for (let i = 0; i < targets.length; i++) {
        const { boneIndex, name } = compiled.locators[i]!
        const data = targets[i]!.userData
        if (data.boneName !== compiled.bones[boneIndex]!.name || data.locatorName !== name) {
          stable = false
          break
        }
      }
    }
    if (!stable) {
      for (const locator of targets) locator.removeFromParent()
      targets.length = 0
      this.names.clear()
    }
    for (let i = 0; i < compiled.locators.length; i++) {
      const data = compiled.locators[i]!
      let locator = targets[i]
      if (!locator) {
        const boneName = compiled.bones[data.boneIndex]!.name
        locator = new Group()
        locator.name = `#pivot.${boneName}#locator.${data.name}`
        locator.rotation.order = 'ZYX'
        locator.userData.boneName = boneName
        locator.userData.locatorName = data.name
        bones.get(boneName)!.add(locator)
        targets.push(locator)
        this.names.set(`${boneName}:${data.name}`, locator)
        if (!this.names.has(data.name)) this.names.set(data.name, locator)
      }
      locator.position.fromArray(data.offset)
      const [x, y, z] = data.rotation
      locator.rotation.set(MathUtils.degToRad(x), MathUtils.degToRad(y), MathUtils.degToRad(z))
      locator.userData.ignoreInheritedScale = data.ignoreInheritedScale
    }
  }

  private readonly scaleScratch = new Vector3()
  compensateScale() {
    for (const locator of this.targets) {
      if (!locator.userData.ignoreInheritedScale) {
        locator.scale.set(1, 1, 1)
        continue
      }
      const parent = locator.parent
      if (!parent) continue
      const scale = parent.getWorldScale(this.scaleScratch)
      locator.scale.set(
        locatorScaleCompensation(scale.x),
        locatorScaleCompensation(scale.y),
        locatorScaleCompensation(scale.z)
      )
    }
  }
}
