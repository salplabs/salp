/**
 * Compiled tables read as plain records, for inspection and tools (the agent
 * toolkit, tests). Renderers read the tables directly; these allocate one
 * object per row.
 */
import { elementBounds } from './geometryCompiler'
import {
  ELEMENT_CUBE,
  FACE_DIRECTIONS,
  POLYGON_DIRECTION,
  type BedrockFace,
  type CompiledBedrockGeometry,
  type CompiledBounds
} from './types'

export type CompiledFaceRecord = {
  index: number
  boneIndex: number
  /** The cube's index in its bone; null for a poly-mesh polygon. */
  cubeIndex: number | null
  elementIndex: number
  /** Null for a poly-mesh polygon. */
  direction: BedrockFace | null
  vertexStart: number
  vertexCount: number
  indexStart: number
  indexCount: number
  materialInstance: string | null
  uvRotation: 0 | 90 | 180 | 270
}

export type CompiledElementRecord = {
  index: number
  kind: 'cube' | 'poly-mesh'
  boneIndex: number
  cubeIndex: number | null
  firstFace: number
  faceCount: number
  bounds: CompiledBounds
}

export function compiledFace(geometry: CompiledBedrockGeometry, face: number): CompiledFaceRecord {
  const { faces, elements } = geometry
  const element = faces.element[face]!
  const direction = faces.direction[face]!
  return {
    index: face,
    boneIndex: faces.bone[face]!,
    cubeIndex: elements.kind[element] === ELEMENT_CUBE ? elements.cube[element]! : null,
    elementIndex: element,
    direction: direction === POLYGON_DIRECTION ? null : FACE_DIRECTIONS[direction]!,
    vertexStart: faces.vertexStart[face]!,
    vertexCount: faces.vertexCount[face]!,
    indexStart: faces.indexStart[face]!,
    indexCount: faces.indexCount[face]!,
    materialInstance: geometry.materialInstances[faces.material[face]!] ?? null,
    uvRotation: (faces.uvRotation[face]! * 90) as CompiledFaceRecord['uvRotation']
  }
}

/** Every face, polygons included unless `cubesOnly`. */
export function compiledFaces(
  geometry: CompiledBedrockGeometry,
  { cubesOnly = false } = {}
): CompiledFaceRecord[] {
  const records: CompiledFaceRecord[] = []
  for (let face = 0; face < geometry.faces.count; face++)
    if (!cubesOnly || geometry.faces.direction[face] !== POLYGON_DIRECTION)
      records.push(compiledFace(geometry, face))
  return records
}

export function compiledElements(geometry: CompiledBedrockGeometry): CompiledElementRecord[] {
  const { elements } = geometry
  return Array.from({ length: elements.count }, (_, index) => ({
    index,
    kind: elements.kind[index] === ELEMENT_CUBE ? 'cube' : 'poly-mesh',
    boneIndex: elements.bone[index]!,
    cubeIndex: elements.kind[index] === ELEMENT_CUBE ? elements.cube[index]! : null,
    firstFace: elements.firstFace[index]!,
    faceCount: elements.faceCount[index]!,
    bounds: elementBounds(elements.bounds, index * 6)
  }))
}
