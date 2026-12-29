import { acquireDevice } from './device'
import { gpuPrimitive } from './primitive'
import { createTarget } from './target'
import { PAGE_WIDTH, CLOCK_MASK, FADE_MS, type WorldAtlas, type WorldPass } from './world'

const shader = (faceUv: string) => `
struct Frame {view:mat4x4f,proj:mat4x4f,block:vec4i,fraction:vec4f,fog:vec4f,tints:array<vec4f,6>}
@group(0) @binding(0) var<uniform> u:Frame;
@group(0) @binding(1) var atlas:texture_2d_array<f32>;
@group(0) @binding(2) var pixels:sampler;
@group(0) @binding(3) var<storage,read> table:array<u32>;
@group(0) @binding(4) var<storage,read> colors:array<u32>;
@group(0) @binding(5) var<storage,read> origins:array<vec4i>;
@group(1) @binding(0) var<storage,read> data:array<u32>;
override mode:u32=0u;
struct Out{
 @builtin(position) pos:vec4f,
 @location(0) uv:vec2f,
 @location(1) @interpolate(flat) id:u32,
 @location(2) light:f32,
 @location(3) depth:f32,
 @location(4) @interpolate(flat) flags:u32,
 @location(5) fallback:vec3f
}
${faceUv}
fn low(a:u32)->i32{return i32(a<<16u)>>16u;}
fn project(origin:vec3i,point:vec3f,uv:vec2f,id:u32,shade:f32,flags:u32,color:vec3f)->Out{
 let v=u.view*vec4f(vec3f(origin-u.block.xyz)-u.fraction.xyz+point/16.,1.);
 var p=u.proj*v;
 p.z=(p.z+p.w)*0.5;
 return Out(p,uv,id,shade,-v.z,flags,color);
}
@vertex fn terrain(@builtin(vertex_index) vertex:u32)->Out{
 let i=vertex&~3u;
 let a=data[i];let b=data[i+1u];let s=data[i+2u];let f=data[i+3u];
 let kind=i32(f&255u);
 let lights=(f>>8u)&255u;
 let k=vertex&3u;
 let base=vec3f(f32(low(a)),f32(i32(a)>>16u),f32(low(b)));
 var p:vec3f;
 var face=kind;
 var shade=1.;
 if(kind>=8){
   let start=array<vec2f,4>(vec2f(0.),vec2f(16.),vec2f(0.,16.),vec2f(16.,0.))[kind-8];
   let corner=select(16.-start,start,k==0u||k==3u);
   p=base+vec3f(corner.x,select(0.,16.,k>=2u),corner.y);
   face=4;
 }else{
   let first=select(0u,1u,(lights&3u)+((lights>>4u)&3u)>((lights>>2u)&3u)+(lights>>6u));
   let corner=(first+k)&3u;
   let keep=kind==1||kind==2||kind==5;
   let side=corner==1u||corner==2u;
   let far=corner>=2u;
   let x=base.y+select(0.,f32(s&65535u),select(far,side,keep));
   let y=base.z+select(0.,f32(s>>16u),select(side,far,keep));
   let light=(lights>>select((8u-corner*2u)&7u,corner*2u,keep))&3u;
   shade=array<f32,6>(.66,.66,.5,1.,.82,.82)[kind]*(.42+.58*f32(light)/3.);
   if(kind<2){p=vec3f(base.x,x,y);}else if(kind<4){p=vec3f(x,base.x,y);}else{p=vec3f(x,y,base.x);}
 }
 let origin=origins[f>>16u];
 return project(origin.xyz,p,faceUv(face,p)/16.,b>>16u,shade,u32(origin.w),vec3f(0.));
}
fn cell(i:u32)->f32{
 let word=data[4u+(i>>1u)];
 return f32(low(word>>((i&1u)*16u)));
}
@vertex fn model(@builtin(instance_index) i:u32,@location(0) point:vec3f,@location(1) uv:vec2f,@location(2) color:vec4f,@location(3) flags:u32)->Out{
 let origin=vec3i(i32(data[0]),i32(data[1]),i32(data[2]));
 let p=point+16.*vec3f(cell(i*3u),cell(i*3u+1u),cell(i*3u+2u));
 let shade=array<f32,4>(1.,.5,.82,.66)[flags>>16u]*(.42+.58*color.a);
 return project(origin,p,uv/16.,flags&65535u,shade,0u,color.rgb);
}
@fragment fn fragment(in:Out)->@location(0) vec4f{
 let blend=mode==2u||mode==4u;
 let block=mode>=3u;
 let f=in.flags;
 let e=table[in.id];
 let layer=e&65535u;
 let tile=select(fract(in.uv+.00001),clamp(in.uv,vec2f(.00001),vec2f(.99999)),block);
 let dx=dpdx(in.uv)*vec2f(1.,-1.);
 let dy=dpdy(in.uv)*vec2f(1.,-1.);
 if(mode!=0u&&(f&2u)!=0u){
   let elapsed=(u32(u.block.w)-(f>>3u))&${CLOCK_MASK}u;
   let noise=fract(52.9829189*fract(dot(in.pos.xy,vec2f(.06711056,.00583715))));
   if(((f&4u)!=0u)==(noise<f32(elapsed)/${FADE_MS}.)){discard;}
 }
 let base=select(unpack4x8unorm(colors[in.id]).rgb,in.fallback,block);
 var surface=vec4f(base,1.);
 if(layer>0u){
   let texel=textureSampleGrad(atlas,pixels,vec2f(tile.x,1.-tile.y),i32(layer)-1,dx,dy);
   let tint=(e>>16u)&255u;
   surface=vec4f(texel.rgb*u.tints[tint].rgb,texel.a);
 }
 var alpha=1.;
 if(blend){
   if(surface.a<.001){discard;}
   alpha=select(max(surface.a,.55)*.78,surface.a,block);
 }else if(mode==0u||(f&1u)!=0u){
   surface=vec4f(mix(base,surface.rgb,surface.a),1.);
 }else if((e>>24u)!=0u&&surface.a<.3){discard;}
 let lit=mix(surface.rgb*in.light,u.fog.rgb,smoothstep(u.fraction.w,u.fog.w,in.depth));
 let rgb=select(12.92*lit,1.055*pow(lit,vec3f(.41666))-.055,lit>vec3f(.0031308));
 return vec4f(rgb*alpha,alpha);
}`

// One dispatch per level for all layers appended this frame. Sample in linear
// light and encode to sRGB explicitly because storage views are unorm.
const mipShader = `
@group(0) @binding(0) var src:texture_2d_array<f32>;
@group(0) @binding(1) var dst:texture_storage_2d_array<rgba8unorm,write>;
@compute @workgroup_size(8,8) fn mip(@builtin(global_invocation_id) id:vec3u){
 if(any(id.xy>=textureDimensions(dst))){return;}
 let q=vec2i(id.xy)*2;
 let i=i32(id.z);
 let v=(textureLoad(src,q,i,0)+textureLoad(src,q+vec2i(1,0),i,0)+textureLoad(src,q+vec2i(0,1),i,0)+textureLoad(src,q+vec2i(1,1),i,0))*.25;
 let c=select(12.92*v.rgb,1.055*pow(v.rgb,vec3f(1./2.4))-.055,v.rgb>vec3f(.0031308));
 textureStore(dst,id.xy,i,vec4f(c,v.a));
}`
const tileFormat = 'rgba8unorm-srgb'
async function compile(device: GPUDevice, format: GPUTextureFormat, uv: string) {
  const storage = (binding: number, visibility: number) => ({
    binding,
    visibility,
    buffer: { type: 'read-only-storage' as const }
  })
  const global = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: 3, buffer: {} },
      { binding: 1, visibility: 2, texture: { viewDimension: '2d-array' } },
      { binding: 2, visibility: 2, sampler: {} },
      storage(3, 2),
      storage(4, 2),
      storage(5, 1)
    ]
  })
  const local = device.createBindGroupLayout({ entries: [storage(0, 1)] })
  const layout = device.createPipelineLayout({ bindGroupLayouts: [global, local] })
  const module = device.createShaderModule({ code: shader(uv) })
  const mip = device.createShaderModule({ code: mipShader })
  const blend: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }
  const [mipper, pipelines] = await Promise.all([
    device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module: mip, entryPoint: 'mip' }
    }),
    Promise.all(
      [0, 1, 2, 3, 4].map(mode => {
        const model = mode >= 3,
          alpha = mode === 2 || mode === 4
        return device.createRenderPipelineAsync({
          layout,
          vertex: {
            module,
            entryPoint: model ? 'model' : 'terrain',
            buffers: model
              ? [
                  {
                    arrayStride: 28,
                    attributes: [
                      { offset: 0, shaderLocation: 0, format: 'float32x3' },
                      { offset: 12, shaderLocation: 1, format: 'float32x2' },
                      { offset: 20, shaderLocation: 2, format: 'unorm8x4' },
                      { offset: 24, shaderLocation: 3, format: 'uint32' }
                    ]
                  }
                ]
              : []
          },
          primitive: { cullMode: 'back' },
          depthStencil: {
            depthWriteEnabled: !alpha,
            depthCompare: 'less-equal',
            format: 'depth24plus'
          },
          multisample: { count: 4 },
          fragment: {
            module,
            entryPoint: 'fragment',
            constants: { mode },
            targets: [{ format, blend: alpha ? { color: blend, alpha: blend } : undefined }]
          }
        })
      })
    )
  ])
  return {
    mipper,
    pipelines,
    local,
    global,
    sampler: device.createSampler({
      minFilter: 'nearest',
      magFilter: 'nearest',
      mipmapFilter: 'linear'
    })
  }
}
const programs = new WeakMap<GPUDevice, ReturnType<typeof compile>>()
export async function gpuWorld(
  canvas: HTMLCanvasElement,
  uv: string,
  lost?: () => void
): Promise<WorldPass | null> {
  const connection = await acquireDevice()
  if (!connection) return null
  const { device, format } = connection
  let pending = programs.get(device)
  if (!pending) programs.set(device, (pending = compile(device, format, uv)))
  const { mipper, pipelines, local, global, sampler } = await pending
  const target = createTarget(canvas, device, format)
  if (!target) return null
  const queue = device.queue
  const allocate = (size: number, usage: number = GPUBufferUsage.STORAGE) =>
    device.createBuffer({ size: Math.ceil(size / 4) * 4, usage: usage | GPUBufferUsage.COPY_DST })
  // Share one triangle list across pages. Preserve the two strip triangles
  // and their winding, but let neighbouring quads occupy the same SIMD group.
  const capacity = 16384 * 6,
    indices = new Uint16Array(capacity)
  for (let i = 0, v = 0; i < indices.length; i += 6, v += 4) {
    indices[i] = v + 1
    indices[i + 1] = indices[i + 4] = v + 2
    indices[i + 2] = indices[i + 3] = v
    indices[i + 5] = v + 3
  }
  const quads = allocate(indices.byteLength, GPUBufferUsage.INDEX)
  queue.writeBuffer(quads, 0, indices)
  const pair = new Int16Array(2)
  const uniform = allocate(272, GPUBufferUsage.UNIFORM),
    table = allocate(16384),
    colors = allocate(16384)
  let origins = allocate(16)
  const group = (buffer: GPUBuffer) =>
    device.createBindGroup({ layout: local, entries: [{ binding: 0, resource: { buffer } }] })
  const pages: ({ buffer: GPUBuffer; group: GPUBindGroup } | undefined)[] = []
  let frame: GPUBindGroup | undefined, texture: GPUTexture
  let pixels: Uint8Array | undefined,
    uploaded = 0,
    version = -1
  let pass: GPURenderPassEncoder,
    current = -1
  function sync(a: WorldAtlas) {
    if (a.pixels !== pixels) {
      texture?.destroy()
      texture = device.createTexture({
        size: [a.size, a.size, a.layers],
        format: 'rgba8unorm',
        viewFormats: [tileFormat],
        mipLevelCount: 1 + Math.log2(a.size),
        usage:
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_DST |
          GPUTextureUsage.STORAGE_BINDING
      })
      pixels = a.pixels
      uploaded = 0
      frame = undefined
    }
    if (a.uploaded > uploaded) {
      queue.writeTexture(
        { texture },
        a.pixels,
        { offset: uploaded * a.size * a.size * 4, bytesPerRow: a.size * 4, rowsPerImage: a.size },
        [a.size, a.size, a.uploaded - uploaded]
      )
      const encoder = device.createCommandEncoder()
      const layers = a.uploaded - uploaded
      const compute = encoder.beginComputePass()
      compute.setPipeline(mipper)
      const layout = mipper.getBindGroupLayout(0)
      for (let level = 1; level < texture.mipLevelCount; level++) {
        const range: GPUTextureViewDescriptor = {
          dimension: '2d-array',
          baseArrayLayer: uploaded,
          arrayLayerCount: layers,
          baseMipLevel: level,
          mipLevelCount: 1,
          usage: GPUTextureUsage.STORAGE_BINDING
        }
        const dst = texture.createView(range)
        range.baseMipLevel = level - 1
        range.format = tileFormat
        range.usage = GPUTextureUsage.TEXTURE_BINDING
        const src = texture.createView(range)
        compute.setBindGroup(
          0,
          device.createBindGroup({
            layout,
            entries: [
              { binding: 0, resource: src },
              { binding: 1, resource: dst }
            ]
          })
        )
        const size = Math.ceil((a.size >> level) / 8)
        compute.dispatchWorkgroups(size, size, layers)
      }
      compute.end()
      queue.submit([encoder.finish()])
    }
    uploaded = a.uploaded
    if (a.version !== version) {
      version = a.version
      queue.writeBuffer(table, 0, a.table)
      queue.writeBuffer(colors, 0, a.colors)
    }
    frame ??= device.createBindGroup({
      layout: global,
      entries: [
        { binding: 0, resource: { buffer: uniform } },
        {
          binding: 1,
          resource: texture.createView({
            dimension: '2d-array',
            format: tileFormat,
            usage: GPUTextureUsage.TEXTURE_BINDING
          })
        },
        { binding: 2, resource: sampler },
        { binding: 3, resource: { buffer: table } },
        { binding: 4, resource: { buffer: colors } },
        { binding: 5, resource: { buffer: origins } }
      ]
    })
  }
  function use(mode: number) {
    if (current !== mode) pass.setPipeline(pipelines[(current = mode)]!)
  }
  if (lost) connection.listeners.add(lost)
  return {
    maxLayers: device.limits.maxTextureArrayLayers,
    primitive: input => gpuPrimitive(device, format, () => pass, input),
    page(id, rows) {
      pages[id]?.buffer.destroy()
      if (!rows) {
        pages[id] = undefined
        return
      }
      const buffer = allocate(PAGE_WIDTH * rows * 16)
      pages[id] = { buffer, group: group(buffer) }
    },
    upload(page, start, data) {
      queue.writeBuffer(pages[page]!.buffer, start * 16, data as Uint32Array<ArrayBuffer>)
    },
    origins(data, slot) {
      if (data.byteLength !== origins.size) {
        origins.destroy()
        origins = allocate(data.byteLength)
        queue.writeBuffer(origins, 0, data)
        frame = undefined
      } else queue.writeBuffer(origins, slot * 16, data, slot * 4, 4)
    },
    begin(input, a) {
      sync(a)
      queue.writeBuffer(uniform, 0, input.data)
      pass = target.begin()
      pass.setBindGroup(0, frame!)
      current = -1
    },
    draw(page, bucket, mode) {
      if (current < 0 || current >= 3) pass.setIndexBuffer(quads, 'uint16')
      use(mode)
      pass.setBindGroup(1, pages[page]!.group)
      let calls = 0
      for (let i = 0; i < bucket.length; i++) {
        let first = bucket.firsts[i]! / 6
        for (let left = bucket.counts[i]!; left > 0; left -= capacity) {
          pass.drawIndexed(Math.min(left, capacity), 1, 0, first)
          first += 65536
          calls++
        }
      }
      return calls
    },
    shape() {
      let vb: GPUBuffer, ib: GPUBuffer
      return {
        update(vertices, indices) {
          if (!vb || vb.size < vertices.byteLength) {
            vb?.destroy()
            vb = allocate(vertices.byteLength, GPUBufferUsage.VERTEX)
          }
          if (!ib || ib.size < indices.byteLength) {
            ib?.destroy()
            ib = allocate(indices.byteLength, GPUBufferUsage.INDEX)
          }
          queue.writeBuffer(vb, 0, vertices)
          queue.writeBuffer(ib, 0, indices)
        },
        instances(x, y, z, capacity) {
          const cells = allocate(16 + 6 * Math.max(1, capacity)),
            binding = group(cells)
          queue.writeBuffer(cells, 0, new Int32Array([x, y, z, 0]))
          return {
            update(data, from, to) {
              const start = from & ~1,
                end = (to + 1) & ~1
              if (end > data.length) {
                pair[0] = data[end - 2]!
                queue.writeBuffer(cells, 16 + (end - 2) * 2, pair)
              }
              const count = (Math.min(end, data.length) & ~1) - start
              if (count > 0) queue.writeBuffer(cells, 16 + start * 2, data, start, count)
            },
            draw(first, count, n, blend) {
              use(blend ? 4 : 3)
              pass.setBindGroup(1, binding)
              pass.setVertexBuffer(0, vb)
              pass.setIndexBuffer(ib, 'uint32')
              pass.drawIndexed(count, n, first)
            },
            dispose() {
              cells.destroy()
            }
          }
        },
        dispose() {
          vb?.destroy()
          ib?.destroy()
        }
      }
    },
    end() {
      target.end(pass)
    },
    dispose() {
      if (lost) connection.listeners.delete(lost)
      target.dispose()
      for (const page of pages) page?.buffer.destroy()
      for (const b of [uniform, origins, colors, table, quads]) b.destroy()
      texture?.destroy()
    }
  }
}
