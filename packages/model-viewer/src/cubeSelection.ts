import { Bone, BoxGeometry, Group, MathUtils, Mesh, MeshBasicMaterial } from '@salplabs/scene'
import { type IGeoSchema } from './schema/model'
import {
  bedrockToViewerCubeOrigin,
  bedrockToViewerPosition,
  bedrockToViewerRotation
} from './core/math'

type CubeSelectionProxy = {
  key: string
  outer: Group
  pivot: Group
  mesh: Mesh
  size: [number, number, number]
}

/** Only the cube being edited needs a scene object for the transform handles. */
export class CubeSelection {
  private proxy?: CubeSelectionProxy
  select(
    geometryData: IGeoSchema,
    bones: ReadonlyMap<string, Bone>,
    boneName: string,
    cubeIndex: number
  ) {
    const key = `${boneName}:${cubeIndex}`
    if (this.proxy?.key === key) return this.proxy
    this.clear()
    const boneData = geometryData.bones?.find(entry => entry.name === boneName)
    const cube = boneData?.cubes?.[cubeIndex]
    const bone = bones.get(boneName)
    if (!cube || !bone) return null
    const size = (cube.size ?? [0, 0, 0]) as [number, number, number]
    const inflate = cube.inflate ?? boneData?.inflate ?? 0
    const origin = bedrockToViewerCubeOrigin(
      (cube.origin ?? [0, 0, 0]) as [number, number, number],
      size
    )
    const center: [number, number, number] = [
      origin[0] + size[0] / 2,
      origin[1] + size[1] / 2,
      origin[2] + size[2] / 2
    ]
    const bonePivot = bedrockToViewerPosition(
      (boneData?.pivot ?? [0, 0, 0]) as [number, number, number]
    )
    const pivot = cube.pivot ? bedrockToViewerPosition(cube.pivot) : center
    const outer = new Group()
    outer.name = `#bone.${boneName}#cube.${cubeIndex}`
    // Bone joints sit at their viewer-space pivots; keep the proxy bone-local.
    outer.position.set(center[0] - bonePivot[0], center[1] - bonePivot[1], center[2] - bonePivot[2])
    const pivotGroup = new Group()
    pivotGroup.position.set(pivot[0] - center[0], pivot[1] - center[1], pivot[2] - center[2])
    pivotGroup.rotation.order = 'ZYX'
    const [rx, ry, rz] = bedrockToViewerRotation(cube.rotation ?? [0, 0, 0])
    pivotGroup.rotation.set(MathUtils.degToRad(rx), MathUtils.degToRad(ry), MathUtils.degToRad(rz))
    const geometry = new BoxGeometry(
      Math.max(0.001, size[0] + inflate * 2),
      Math.max(0.001, size[1] + inflate * 2),
      Math.max(0.001, size[2] + inflate * 2)
    )
    const mesh = new Mesh(geometry, new MeshBasicMaterial({ visible: false }))
    mesh.position.set(center[0] - pivot[0], center[1] - pivot[1], center[2] - pivot[2])
    pivotGroup.add(mesh)
    outer.add(pivotGroup)
    bone.add(outer)
    this.proxy = { key, outer, pivot: pivotGroup, mesh, size: [...size] }
    return this.proxy
  }

  clear() {
    const proxy = this.proxy
    if (!proxy) return
    proxy.outer.removeFromParent()
    proxy.mesh.geometry.dispose()
    const material = proxy.mesh.material
    if (Array.isArray(material)) material.forEach(entry => entry.dispose())
    else material.dispose()
    this.proxy = undefined
  }
}
