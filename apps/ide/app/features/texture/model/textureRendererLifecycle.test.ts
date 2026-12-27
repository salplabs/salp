import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTextureSetRenderer } from './textureSetRenderer'

const state = vi.hoisted(() => ({
  geometries: [] as Array<{ args: unknown[]; disposed: boolean }>,
  textures: [] as Array<{
    texture: { flipY: boolean }
    image: { data: Uint8Array | Uint8ClampedArray; width: number; height: number }
    disposed: boolean
  }>,
  materials: [] as Array<{ uniforms: Record<string, { value: unknown }>; disposed: boolean }>,
  rendererDisposed: 0,
  controlsDisposed: 0
}))

// Keep real math and module initialization; replace only renderer-owned resources.
vi.mock('three', async importOriginal => {
  const actual = await importOriginal<typeof import('three')>()
  class WebGLRenderer {
    outputColorSpace = ''
    setClearColor() {}
    setPixelRatio() {}
    setSize() {}
    render() {}
    dispose() {
      state.rendererDisposed++
    }
  }

  class Scene {
    children: unknown[] = []
    add(...objects: unknown[]) {
      this.children.push(...objects)
    }
    clear() {
      this.children = []
    }
  }

  class PerspectiveCamera {
    position = new actual.Vector3(0, 0, 2.8)
    zoom = 1
    constructor(
      public fov: number,
      public aspect: number
    ) {}
    updateProjectionMatrix() {}
  }

  class DataTexture {
    image: { data: Uint8Array | Uint8ClampedArray; width: number; height: number }
    needsUpdate = false
    flipY = false
    constructor(data: Uint8Array | Uint8ClampedArray, width: number, height: number) {
      this.image = { data, width, height }
      state.textures.push({ texture: this, image: this.image, disposed: false })
    }

    dispose() {
      const entry = state.textures.find(candidate => candidate.image === this.image)
      if (entry) entry.disposed = true
    }
  }

  class BoxGeometry {
    constructor(...args: unknown[]) {
      state.geometries.push({ args, disposed: false })
    }

    dispose() {
      const entry = state.geometries.at(-1)
      if (entry) entry.disposed = true
    }
  }

  class ShaderMaterial {
    disposed = false
    constructor(public options: { uniforms: Record<string, { value: unknown }> }) {
      this.uniforms = options.uniforms
      state.materials.push(this)
    }

    uniforms: Record<string, { value: unknown }>
    dispose() {
      this.disposed = true
    }
  }

  class MeshStandardMaterial {
    disposed = false
    dispose() {
      this.disposed = true
    }
  }

  class Mesh {
    constructor(
      public geometry: unknown,
      public materials: unknown[]
    ) {}
  }

  class Light {
    position = new actual.Vector3()
    constructor(
      public color: number,
      public intensity: number
    ) {}
  }

  return {
    ...actual,
    WebGLRenderer,
    Scene,
    PerspectiveCamera,
    DataTexture,
    BoxGeometry,
    ShaderMaterial,
    MeshStandardMaterial,
    Mesh,
    HemisphereLight: Light,
    DirectionalLight: Light
  }
})

vi.mock('three/examples/jsm/controls/OrbitControls.js', () => ({
  OrbitControls: class {
    target = new (class {
      x = 0
      y = 0
      z = 0
      set(x: number, y: number, z: number) {
        this.x = x
        this.y = y
        this.z = z
        return this
      }

      clone() {
        return Object.assign(Object.create(Object.getPrototypeOf(this)), this)
      }
      copy(value: { x: number; y: number; z: number }) {
        this.x = value.x
        this.y = value.y
        this.z = value.z
        return this
      }
    })()

    enableDamping = false
    dampingFactor = 0
    constructor(
      public camera: unknown,
      public canvas: unknown
    ) {}
    update() {}
    dispose() {
      state.controlsDisposed++
    }
  }
}))

function image(width: number, height: number): { width: number; height: number; data: Uint8Array } {
  return { width, height, data: new Uint8Array(width * height * 4) }
}

describe('texture renderer lifecycle', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { devicePixelRatio: 1 })
    state.geometries.length = 0
    state.textures.length = 0
    state.materials.length = 0
    state.rendererDisposed = 0
    state.controlsDisposed = 0
  })

  afterEach(() => vi.unstubAllGlobals())

  it('uses the height gradient unless a normal is supplied', () => {
    const renderer = createTextureSetRenderer({} as HTMLCanvasElement)
    const heightmap = { imageData: image(8, 8) }
    renderer.update({ heightmap })
    const uniforms = state.materials[0]!.uniforms
    expect(uniforms.hasHeightMap?.value).toBe(1)
    expect(uniforms.hasNormalMap?.value).toBe(0)
    expect(uniforms.normalUniform?.value).toMatchObject({ w: 0 })
    renderer.update({ heightmap, normal: { uniform: [127, 127, 255] } })
    expect(uniforms.normalUniform?.value).toMatchObject({ w: 1 })
    renderer.update({ heightmap })
    expect(uniforms.normalUniform?.value).toMatchObject({ w: 0 })
    renderer.dispose()
  })

  it('preserves camera state while geometry and frame textures update', () => {
    const renderer = createTextureSetRenderer({} as HTMLCanvasElement)
    renderer.update({ color: { imageData: image(2, 2) } })
    renderer.camera.position.set(1.2, -0.4, 4.5)
    renderer.camera.zoom = 1.7
    renderer.controls.target.set(0.3, 0.2, -0.1)

    renderer.update({ color: { imageData: image(4, 2) } })

    expect(renderer.camera.position).toMatchObject({ x: 1.2, y: -0.4, z: 4.5 })
    expect(renderer.camera.zoom).toBe(1.7)
    expect(renderer.controls.target).toMatchObject({ x: 0.3, y: 0.2, z: -0.1 })
  })

  it('reuses same-sized textures and geometry and updates lighting incrementally', () => {
    const renderer = createTextureSetRenderer({} as HTMLCanvasElement)
    renderer.update({ color: { imageData: image(2, 2) } })
    expect(state.materials[0]?.uniforms.lightIntensity?.value).toBe(1.35)
    const geometryCount = state.geometries.length
    const textureCount = state.textures.length
    const materialCount = state.materials.length

    renderer.update({ color: { imageData: image(2, 2) } })
    renderer.setLighting(99)

    expect(state.geometries).toHaveLength(geometryCount)
    expect(state.textures).toHaveLength(textureCount)
    expect(state.materials).toHaveLength(materialCount)
    expect(state.materials[0]?.uniforms.lightIntensity?.value).toBe(3)
    expect(state.geometries[0]?.args[2]).toBe(0.04)

    renderer.setLighting(-10)
    expect(state.materials[0]?.uniforms.lightIntensity?.value).toBe(0.05)
  })

  it('uploads only the maps whose pixels changed and never writes into them', () => {
    const renderer = createTextureSetRenderer({} as HTMLCanvasElement)
    const color = image(2, 2)
    const normal = image(2, 2)
    renderer.update({ color: { imageData: color }, normal: { imageData: normal } })
    const map = (name: string) =>
      state.materials[0]!.uniforms[name]!.value as {
        image: { data: Uint8Array }
        needsUpdate: boolean
      }
    const [colorMap, normalMap] = [map('colorMap'), map('normalMap')]
    colorMap.needsUpdate = normalMap.needsUpdate = false

    const painted = image(2, 2)
    painted.data.fill(200)
    renderer.update({
      color: { imageData: painted },
      normal: { imageData: normal }
    })
    expect(map('colorMap')).toBe(colorMap)
    expect(colorMap.needsUpdate).toBe(true)
    expect(colorMap.image.data).toBe(painted.data)
    expect(normalMap.needsUpdate).toBe(false)
    expect(color.data.every(value => value === 0)).toBe(true)
  })

  it('updates uniform layers without a texture of their own', () => {
    const renderer = createTextureSetRenderer({} as HTMLCanvasElement)
    renderer.update({ color: { imageData: image(2, 2) }, roughness: { imageData: image(2, 2) } })
    renderer.update({ color: { imageData: image(2, 2) }, roughness: { uniform: 51 } })
    const uniforms = state.materials[0]!.uniforms
    expect(uniforms.hasRoughnessMap?.value).toBe(0)
    expect(uniforms.roughnessUniform?.value).toMatchObject({ x: 0.2, y: 0.2, z: 0.2, w: 1 })
    // The dropped image's texture is freed.
    expect(state.textures.filter(entry => entry.disposed)).toHaveLength(1)
  })

  it('keeps color_unlit separate from the lit material path', () => {
    const renderer = createTextureSetRenderer({} as HTMLCanvasElement)
    renderer.update({ color_unlit: { uniform: '#336699' } })

    expect(state.materials[0]?.uniforms.isUnlitColor?.value).toBe(1)
    expect(state.materials[0]?.uniforms.hasColorMap?.value).toBe(0)
  })

  it('can disable height relief for restricted texture-object previews', () => {
    const renderer = createTextureSetRenderer({} as HTMLCanvasElement, { heightmapEnabled: false })
    renderer.update({ color: { imageData: image(2, 2) }, heightmap: { imageData: image(2, 2) } })

    expect(state.materials[0]?.uniforms.hasHeightMap?.value).toBe(0)
  })

  it('uploads top-down ImageData with the correct vertical orientation', () => {
    const renderer = createTextureSetRenderer({} as HTMLCanvasElement)
    renderer.update({
      color: { imageData: image(2, 2) },
      normal: { imageData: image(2, 2) },
      heightmap: { imageData: image(2, 2) },
      mer: { imageData: image(2, 2) },
      mers: { imageData: image(2, 2) }
    })

    expect(state.textures.every(entry => entry.texture.flipY)).toBe(true)
    renderer.dispose()
  })

  it('disposes renderer-owned resources', () => {
    const renderer = createTextureSetRenderer({} as HTMLCanvasElement)
    renderer.update({ color: { imageData: image(2, 2) } })
    renderer.dispose()

    expect(state.rendererDisposed).toBeGreaterThan(0)
    expect(state.controlsDisposed).toBeGreaterThan(0)
    expect(state.materials[0]?.disposed).toBe(true)
    expect(state.textures.every(texture => texture.disposed)).toBe(true)
  })
})
