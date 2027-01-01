/**
 * The compiler's output, pinned against the reference implementation it
 * replaced (before the table layout): identical vertices, indices, faces,
 * elements, bones and locators for every golden geometry. Digests are
 * SHA-256 prefixes of each field's canonical JSON.
 */
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vite-plus/test'
import { goldenGeometries } from '../../bench/goldenGeometries'
import { compileBedrockGeometry, elementBounds } from './geometryCompiler'
import {
  ELEMENT_CUBE,
  FACE_DIRECTIONS,
  POLYGON_DIRECTION,
  type CompiledBedrockGeometry
} from './types'

const REFERENCE: Record<string, Record<string, string>> = {
  'per-face uv': {
    textureSize: '0d1c054da3114540',
    positions: '310a30c38e03f0b9',
    normals: '09e4174c55c0dd06',
    uvs: '4cd0af2d15f853dc',
    indices: '02bd21ddbe7d37ef',
    boneIndices: '54f65952ad8d24e1',
    bones: '6b288933fa97f77f',
    cubeFaces: '84b4463058605b17',
    elements: '3f121efa60391ad3',
    polygons: '4f53cda18c2baa0c',
    locators: '4f53cda18c2baa0c',
    bounds: '99544c7dda6e4795',
    diagnostics: '4f53cda18c2baa0c'
  },
  'box uv, mirror, inflate, cube pivot': {
    textureSize: 'de57d94daac36d4a',
    positions: '541bf360d26c19a4',
    normals: '9f42008e64d19758',
    uvs: '65a4be08e0120ca3',
    indices: 'ca19d2d8abc11f62',
    boneIndices: 'a961be0c6cc37438',
    bones: '9531f91431ae5143',
    cubeFaces: '86dc7072a19e184d',
    elements: '7c101a1bff11d4a1',
    polygons: '4f53cda18c2baa0c',
    locators: 'effdce65e952d636',
    bounds: '34d71e26f159c78d',
    diagnostics: '4f53cda18c2baa0c'
  },
  'poly mesh': {
    textureSize: '00409fb2a70ec122',
    positions: '9f83f6ddf420bac8',
    normals: '05ccee50540a8448',
    uvs: '2229f4c1d1529075',
    indices: '2c4b7edd860308e5',
    boneIndices: '975498ea1728d94e',
    bones: '35ab427d2b600ee6',
    cubeFaces: '7e9a33aad3854abe',
    elements: 'f633760edf2c9063',
    polygons: 'e2ef4d5896fed769',
    locators: '4f53cda18c2baa0c',
    bounds: '0ebf2c05cd9a41f6',
    diagnostics: 'c364f6cc1403fe9b'
  },
  diagnostics: {
    textureSize: '00409fb2a70ec122',
    positions: 'bd9e7e676376761f',
    normals: 'c97864db17d31dc8',
    uvs: 'f8895417260c2fdc',
    indices: '02bd21ddbe7d37ef',
    boneIndices: '433b4130acfde2c6',
    bones: '67d1d3f10630b895',
    cubeFaces: '5c555c25eb8996c2',
    elements: 'f46cea688dde631f',
    polygons: '4f53cda18c2baa0c',
    locators: '4f53cda18c2baa0c',
    bounds: '80d54676b984dcfb',
    diagnostics: '7f7b2b69120ed2ea'
  },
  'legacy bind pose': {
    textureSize: '0d1c054da3114540',
    positions: 'c57c08b77a91ed57',
    normals: '8723572d028c4ecc',
    uvs: 'aaa7760a15305c6d',
    indices: 'e014923c09cad7f9',
    boneIndices: 'c0f17be733e87a69',
    bones: '29eee6c40fe53d32',
    cubeFaces: '7e9a33aad3854abe',
    elements: '4ddac78d2a6416cb',
    polygons: '4f53cda18c2baa0c',
    locators: '4f53cda18c2baa0c',
    bounds: '2a73511f12acdafb',
    diagnostics: '4f53cda18c2baa0c'
  },
  'rig 100 cubes': {
    textureSize: 'de57d94daac36d4a',
    positions: '35a120916d2b2542',
    normals: '922f1de16c8e350b',
    uvs: 'b181c3d5112997a7',
    indices: 'e1ca8f62c0c5e46a',
    boneIndices: '760e917ef9dfeca0',
    bones: 'a05fb28fde99d9b2',
    cubeFaces: '786bafb1d8491138',
    elements: '027b41cb4072b4f7',
    polygons: '4f53cda18c2baa0c',
    locators: '4f53cda18c2baa0c',
    bounds: 'f650bf290827d5ff',
    diagnostics: '4f53cda18c2baa0c'
  },
  'rig 1000 cubes': {
    textureSize: 'de57d94daac36d4a',
    positions: '5ffbe1e5dc05bf77',
    normals: '0fcb6cd352ecc33a',
    uvs: '05de3b8fe035875f',
    indices: '70f5bd988ca43bb9',
    boneIndices: '8ba375936dd9392b',
    bones: '48612bf9aa5a077a',
    cubeFaces: 'f6738782684a3e81',
    elements: '3d780601d2e96eee',
    polygons: '4f53cda18c2baa0c',
    locators: '4f53cda18c2baa0c',
    bounds: '311dd666db502bdc',
    diagnostics: '4f53cda18c2baa0c'
  }
}

/** Each field in the shape the reference implementation emitted. */
function canonical(compiled: CompiledBedrockGeometry) {
  const { faces, elements } = compiled
  const cubeFaces: unknown[] = []
  const polygons = new Map<number, [number, number, number, number]>()
  for (let face = 0; face < faces.count; face++) {
    if (faces.direction[face] === POLYGON_DIRECTION) {
      const element = faces.element[face]!
      const entry = polygons.get(element)
      if (entry) entry[3] += faces.indexCount[face]!
      else
        polygons.set(element, [
          faces.bone[face]!,
          element,
          faces.indexStart[face]!,
          faces.indexCount[face]!
        ])
      continue
    }
    cubeFaces.push([
      faces.bone[face],
      elements.cube[faces.element[face]!],
      FACE_DIRECTIONS[faces.direction[face]!],
      faces.vertexStart[face],
      faces.indexStart[face],
      compiled.materialInstances[faces.material[face]!],
      faces.uvRotation[face]! * 90,
      faces.element[face]
    ])
  }
  return {
    textureSize: compiled.textureSize,
    positions: Array.from(compiled.positions),
    normals: Array.from(compiled.normals),
    uvs: Array.from(compiled.uvs),
    indices: Array.from(compiled.indices),
    boneIndices: Array.from(compiled.boneIndices),
    bones: compiled.bones,
    cubeFaces,
    elements: Array.from({ length: elements.count }, (_, element) => [
      elements.kind[element] === ELEMENT_CUBE ? 'cube' : 'poly-mesh',
      elements.bone[element],
      elements.kind[element] === ELEMENT_CUBE ? elements.cube[element] : null,
      elementBounds(elements.bounds, element * 6)
    ]),
    polygons: [...polygons.values()],
    locators: compiled.locators,
    bounds: compiled.bounds,
    diagnostics: compiled.diagnostics
  }
}

const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16)

describe('compileBedrockGeometry golden output', () => {
  for (const [name, source] of Object.entries(goldenGeometries))
    it(`matches the reference for ${name}`, () => {
      const fields = canonical(compileBedrockGeometry(source))
      expect(
        Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, digest(value)]))
      ).toEqual(REFERENCE[name])
    })
})
