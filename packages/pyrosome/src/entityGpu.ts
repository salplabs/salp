import { surfacePipeline } from './pipeline'
import { corners, masks, refresh, entityFragment, EntityUniforms } from './entityUniforms'
import type { EntityImage, EntityMesh, EntityPass } from './entity'
import { createBillboardSurface } from './gpu'
import { gpuGround } from './ground'
import { perDevice, paintTexture, spriteTexture } from './device'
import { createTarget } from './target'
// Source-over layers can only increase alpha. Prove coverage from the
// uploaded base pixels, and invalidate that proof before the next draw.
function covered(image: EntityImage, rect?: import('./entity').PixelRect) {
  if (!('data' in image)) return false
  const x = rect?.left ?? 0,
    y = rect?.top ?? 0,
    r = rect?.right ?? image.width,
    b = rect?.bottom ?? image.height
  if (image.data.length < image.width * image.height * 4 || (r - x) * (b - y) > 65536) return false
  for (let j = y; j < b; j++) {
    const end = (j * image.width + r) * 4
    for (let i = (j * image.width + x) * 4 + 3; i < end; i += 4)
      if (image.data[i]! < 3) return false
  }
  return true
}
const shader = (solid = false) => `

struct Draw {clip:mat4x4f,world:mat4x4f,anim:vec4f,light:vec4f,tint:vec4f,dye:vec4f,overlay:vec4f,options:vec4f}
@group(0) @binding(0) var<uniform> u:Draw;
@group(0) @binding(1) var<storage,read> bones:array<u32>;
@group(0) @binding(2) var<storage,read> pose:array<vec4f>;
@group(0) @binding(3) var<storage,read> visible:array<u32>;
@group(0) @binding(4) var pixels:sampler;
@group(0) @binding(5) var base:texture_2d<f32>;
@group(0) @binding(6) var layer1:texture_2d<f32>;
@group(0) @binding(7) var layer2:texture_2d<f32>;
@group(0) @binding(8) var layer3:texture_2d<f32>;
fn flag(bit:u32)->bool{return (u32(u.options.x)&bit)!=0u;}
struct Out{@builtin(position) clip:vec4f,@location(0) tex:vec2f,@location(1) shade:f32,@location(2) depth:f32}
@vertex fn vertex(@builtin(vertex_index) id:u32,@location(0) origin:vec3f,@location(1) normal:vec3f,@location(2) uv:vec2f)->Out{
 let bone=(bones[id>>1u]>>((id&1u)*16u))&65535u;
 return project(bone,origin,normal,uv);
}
fn record(i:u32)->vec4f{
 return bitcast<vec4f>(vec4u(bones[i],bones[i+1u],bones[i+2u],bones[i+3u]));
}
@vertex fn box(@builtin(vertex_index) v:u32,@builtin(instance_index) index:u32)->Out{
 let i=index*32u;
 let lo=record(i);let hi=record(i+4u);
 let origin=select(lo.xyz,hi.xyz,((vec3u(${masks})>>vec3u(v))&vec3u(1u))!=vec3u(0u));
 let f=v>>2u;
 var n=vec3f(0.);
 n[f>>1u]=f32(f&1u)*2.-1.;
 let r=record(i+8u+4u*f);
 let uv=select(r.xy,r.zw,(vec2u(v)&vec2u(1u,2u))!=vec2u(0u));
 return project(u32(lo.w),origin,n,uv);
}
fn project(bone:u32,origin:vec3f,normal:vec3f,uv:vec2f)->Out{
 let i=bone*3u;
 let a=pose[i];let b=pose[i+1u];let c=pose[i+2u];
 let basis=mat3x3f(a.xyz,b.xyz,c.xyz);
 let n=normalize((u.world*vec4f(basis*normal,0.)).xyz);
 let shade=select(1.,0.75+n.y*0.25-0.15*n.x*n.x+0.05*n.z*n.z,flag(1u));
 let tex=vec2f(uv.x,1.-uv.y)*u.anim.zw+u.anim.xy;
 var p=u.clip*vec4f(basis*origin+vec3f(a.w,b.w,c.w),1.);
 p.z=(p.z+p.w)*0.5;
 if((visible[bone>>2u]&(255u<<((bone&3u)*8u)))==0u){p=vec4f(0.,0.,-2.,1.);}
 return Out(p,tex,shade,u.light.w-(basis*origin+vec3f(a.w,b.w,c.w)).y);
}
fn over(a:vec4f,b:vec4f)->vec4f{return vec4f(mix(a.rgb,b.rgb,b.a),max(a.a,b.a));}
@fragment fn fragment(in:Out)->@location(0) vec4f{
 let tex=in.tex;
 let shade=in.shade;let depth=in.depth;
 ${entityFragment(true, solid)}
}`
async function compile(device: GPUDevice, format: GPUTextureFormat, sampleCount: number) {
  const module = device.createShaderModule({ code: shader() })
  const solid = device.createShaderModule({ code: shader(true) })
  const layout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: 3, buffer: { type: 'uniform' } },
      ...[1, 2, 3].map(binding => ({
        binding,
        visibility: GPUShaderStage.VERTEX,
        buffer: { type: 'read-only-storage' as const }
      })),
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
      ...[5, 6, 7, 8].map(binding => ({
        binding,
        visibility: GPUShaderStage.FRAGMENT,
        texture: {}
      }))
    ]
  })
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] })
  const pipelines = await Promise.all(
    Array.from({ length: 18 }, (_, slot) => {
      const i = slot % 9
      return device.createRenderPipelineAsync(
        surfacePipeline(module, format, {
          layout: pipelineLayout,
          samples: sampleCount,
          fragment: i >= 6 ? solid : module,
          blend: i >= 3 && i < 6,
          topology: 'triangle-list',
          cullMode: i % 3 === 0 ? 'none' : i % 3 === 1 ? 'back' : 'front',
          vertex: slot >= 9 ? 'box' : 'vertex',
          buffers:
            slot >= 9
              ? []
              : [12, 12, 8].map((arrayStride, shaderLocation) => ({
                  arrayStride,
                  attributes: [
                    {
                      offset: 0,
                      shaderLocation,
                      format: shaderLocation === 2 ? 'float32x2' : 'float32x3'
                    }
                  ]
                }))
        })
      )
    })
  )
  return { pipelines, layout, sampler: device.createSampler() }
}
const open = perDevice(compile)
export async function gpuEntity(
  canvas: HTMLCanvasElement,
  transparent: boolean,
  lost: () => void,
  antialias = false,
  withSprites = false
): Promise<EntityPass | null> {
  const samples = antialias ? 4 : 1
  let active: GPURenderPassEncoder
  const [gpu, sprites] = await Promise.all([
    open(samples),
    withSprites
      ? createBillboardSurface(
          canvas.width,
          canvas.height,
          lost,
          undefined,
          canvas,
          () => active,
          samples
        )
      : null
  ])
  if (!gpu || (withSprites && !sprites)) return null
  const { device, format } = gpu
  const { pipelines, layout, sampler } = gpu.programs
  const target = createTarget(
    canvas,
    device,
    format,
    lost,
    transparent ? undefined : [37 / 255, 42 / 255, 51 / 255, 1],
    samples
  )
  if (!target) {
    sprites?.dispose()
    return null
  }
  const images = new Map<
    EntityImage,
    { texture: GPUTexture; view: GPUTextureView; solid: boolean }
  >()
  function image(img: EntityImage) {
    let view = images.get(img)
    if (!view) {
      const t = spriteTexture(device, img)
      images.set(img, (view = { texture: t, view: t.createView(), solid: covered(img) }))
    }
    return view.view
  }
  function upload(data: ArrayBufferView, usage: number) {
    const b = device.createBuffer({
      size: Math.max(4, Math.ceil(data.byteLength / 4) * 4),
      usage: usage | GPUBufferUsage.COPY_DST,
      mappedAtCreation: true
    })
    new Uint8Array(b.getMappedRange()).set(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    )
    b.unmap()
    return b
  }
  function prepare(m: EntityMesh) {
    const dynamic = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    const vertex = m.boxes
      ? []
      : [m.positions, m.normals, m.uvs].map(data => upload(data, GPUBufferUsage.VERTEX))
    const index = upload(m.boxes ? corners : m.indices, GPUBufferUsage.INDEX)
    const bones = upload(m.boxes ?? m.bones, GPUBufferUsage.STORAGE)
    return {
      versions: m.edits?.map(e => e.version),
      vertex,
      index,
      bones,
      write: ((k, offset, data, start, count) =>
        device.queue.writeBuffer(
          m.boxes ? bones : k === 3 ? index : vertex[k]!,
          offset,
          data,
          start,
          count
        )) as Parameters<typeof refresh>[2],
      pose: upload(m.pose, dynamic),
      state: upload(m.visibility, dynamic),
      bytes: new Uint8Array(Math.ceil(m.visibility.length / 4) * 4),
      poseVersion: m.poseVersion ?? frame,
      stateVersion: m.stateVersion ?? frame
    }
  }
  const meshes = new Map<EntityMesh, ReturnType<typeof prepare>>()
  const uniforms = new EntityUniforms(device.limits.minUniformBufferOffsetAlignment)
  let params: GPUBuffer | undefined
  const slots: {
    mesh: EntityMesh
    images: EntityImage[]
    group: GPUBindGroup
  }[] = []
  let frame = 0
  let grid: ReturnType<typeof gpuGround> | undefined
  const releaseModels = (keep?: readonly EntityMesh[], live?: readonly EntityImage[]) => {
    for (const [mesh, b] of meshes) {
      if (keep?.includes(mesh)) continue
      for (const v of b.vertex) v.destroy()
      b.index.destroy()
      b.bones.destroy()
      b.pose.destroy()
      b.state.destroy()
      meshes.delete(mesh)
    }
    for (const [image, t] of images) {
      if (live?.includes(image)) continue
      t.texture.destroy()
      images.delete(image)
    }
    slots.length = 0
    if (keep?.length) return
    params?.destroy()
    params = undefined
    uniforms.clear()
  }
  return {
    draw(list, ground, matrix, after) {
      frame++
      if (list.length) {
        const data = uniforms.pack(list)
        if (!params || params.size < data.byteLength) {
          params?.destroy()
          params = device.createBuffer({
            size: data.byteLength,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
          })
          slots.length = 0
        }
        device.queue.writeBuffer(
          params,
          0,
          data,
          0,
          ((list.length - 1) * uniforms.stride + 224) / 4
        )
      }
      let bound: EntityMesh | undefined,
        pipeline = -1
      let current: ReturnType<typeof prepare> | undefined
      const pass = target.begin()
      for (let i = 0; i < list.length; i++) {
        const item = list[i]!,
          m = item.mesh
        if (ground && matrix && item.blend) {
          grid ??= gpuGround(device, format, samples)
          grid.draw(pass, matrix, ground)
          ground = undefined
          pipeline = -1
          bound = undefined
        }
        if (bound !== m) {
          current = meshes.get(m)
          if (!current) meshes.set(m, (current = prepare(m)))
        }
        const b = current!
        if (bound !== m) refresh(m, b.versions, b.write)
        if (b.poseVersion !== (m.poseVersion ?? frame)) {
          const partial =
            m.poseVersion === b.poseVersion + 1 &&
            m.poseStart !== undefined &&
            m.poseEnd !== undefined
          const start = partial ? m.poseStart! : 0
          device.queue.writeBuffer(
            b.pose,
            start * 4,
            m.pose as Float32Array<ArrayBuffer>,
            start,
            (partial ? m.poseEnd! : m.pose.length) - start
          )
          b.poseVersion = m.poseVersion ?? frame
        }
        if (b.stateVersion !== (m.stateVersion ?? frame)) {
          b.bytes.set(m.visibility)
          const partial = m.stateVersion === b.stateVersion + 1 && m.stateSlot !== undefined
          const start = partial ? m.stateSlot! & ~3 : 0
          device.queue.writeBuffer(b.state, start, b.bytes, start, partial ? 4 : b.bytes.length)
          b.stateVersion = m.stateVersion ?? frame
        }
        let slot = slots[i]
        const maps = item.images
        if (
          !slot ||
          slot.mesh !== m ||
          slot.images[0] !== maps[0] ||
          slot.images[1] !== maps[1] ||
          slot.images[2] !== maps[2] ||
          slot.images[3] !== maps[3]
        ) {
          const group = device.createBindGroup({
            layout,
            entries: [
              { binding: 0, resource: { buffer: params!, offset: i * uniforms.stride, size: 224 } },
              ...[b.bones, b.pose, b.state].map((buffer, binding) => ({
                binding: binding + 1,
                resource: { buffer }
              })),
              { binding: 4, resource: sampler },
              ...[0, 1, 2, 3].map(j => ({ binding: 5 + j, resource: image(maps[j] ?? maps[0]!) }))
            ]
          })
          slots[i] = slot = { mesh: m, images: maps.slice(), group }
        }
        const next =
          (m.boxes ? 9 : 0) +
          (item.blend ? 3 : images.get(maps[0]!)?.solid ? 6 : 0) +
          (item.cull ? (item.mirrored ? 2 : 1) : 0)
        if (next !== pipeline) pass.setPipeline(pipelines[(pipeline = next)]!)
        pass.setBindGroup(0, slot.group)
        if (bound !== m) {
          bound = m
          for (let k = 0; k < b.vertex.length; k++) pass.setVertexBuffer(k, b.vertex[k]!)
          pass.setIndexBuffer(b.index, 'uint32')
        }
        if (m.boxes) pass.drawIndexed(36, item.count / 36)
        else pass.drawIndexed(item.count, 1, item.first)
      }
      if (ground && matrix) {
        grid ??= gpuGround(device, format, samples)
        grid.draw(pass, matrix, ground)
      }
      if (after && sprites) {
        active = pass
        after(sprites)
      }
      target.end(pass)
    },
    repaint(img, rect) {
      const entry = images.get(img)
      if (entry) {
        entry.solid = (!rect || entry.solid) && covered(img, rect)
        paintTexture(device, img, entry.texture, rect)
      }
    },
    releaseModels,
    dispose() {
      sprites?.dispose()
      grid?.dispose()
      releaseModels()
      target.dispose()
    }
  }
}
