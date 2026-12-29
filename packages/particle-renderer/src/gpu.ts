import { batch } from '@salpland/gpu'

/** Analytic, fixed-appearance XY sprites. Scripted effects, collisions and CPU
 * inspection stay on ParticleRuntime. All effects in a set share one texture. */
export interface AnalyticEffect {
  /** Eight floats per slot: xyz, sine amplitude, velocity xyz, cosine amplitude.
   * The wave is along Z. Time is in seconds, frequency in radians/second. */
  seeds: Float32Array
  frequency: number
  acceleration: readonly [number, number, number]
  extent: readonly [number, number]
  tint: readonly [number, number, number, number]
  /** Further draws of this same moving population, in source-over order. */
  overlays?: readonly AnalyticEffect['tint'][]
}

const types = /* wgsl */ `
struct Frame { vp:mat4x4f, eyeTime:vec4f }
struct Effect { params:vec4f, acceleration:vec4f }
@group(0) @binding(0) var<uniform> frame:Frame;
@group(0) @binding(1) var<storage,read> effects:array<Effect>;
struct Seed { p:vec4f, v:vec4f }
fn position(s:Seed,e:Effect)->vec3f{
    let t=frame.eyeTime.w;
    let angle=t*e.params.w;
    let wave=s.p.w*sin(angle)+s.v.w*cos(angle);
    return s.p.xyz+t*(s.v.xyz+0.5*t*e.acceleration.xyz)+vec3f(0,0,wave);
}
fn before(a:vec2u,b:vec2u)->bool {
  return a.x>b.x || (a.x==b.x && a.y<b.y);
}
`
const motion =
  types +
  /* wgsl */ `
struct Draw { vertices:u32, count:atomic<u32>, first:u32, instance:u32 }
@group(0) @binding(2) var<storage,read> seeds:array<Seed>;
@group(0) @binding(3) var<storage,read_write> order:array<vec2u>;
@group(0) @binding(4) var<storage,read_write> draws:array<Draw>;
var<workgroup> keys:array<vec2u,256>;
fn evaluate(e:Effect,slot:u32,i:u32)->vec2u{
  var key=0u;
  if(i<u32(e.params.x)){
    let s=seeds[slot];
    let p=position(s,e);
    // Conservative bounds of the whole quad in homogeneous clip coordinates.
    let c=frame.vp*vec4f(p,1);
    let pad=abs(frame.vp[0])*e.params.y+abs(frame.vp[1])*e.params.z;
    if(all(abs(c.xyz)<=vec3f(c.w+pad.w)+pad.xyz)){
      let delta=p-frame.eyeTime.xyz;
      key=bitcast<u32>(dot(delta,delta))+1u;
    }
  }
  return vec2u(key,slot);
}
// Two consecutive compare distances form disjoint groups of four.
// Hold the intermediate results in registers instead of crossing a barrier.
fn pair(a:vec2u,b:vec2u,down:bool)->vec4u{
  let flip=before(a,b)!=down;
  return select(vec4u(a,b),vec4u(b,a),flip);
}
@compute @workgroup_size(64)
fn step(@builtin(local_invocation_index) lane:u32,@builtin(workgroup_id) block:vec3u){
  let e=effects[block.y];
  let first=block.x*256u;
  if(first>0u && first>=u32(e.params.x)){return;}
  let i=first+lane;
  let slot=u32(e.acceleration.w)+i;
  if(i==0u){draws[block.y].vertices=4u;draws[block.y].first=block.y*4u;}
  for(var t=0u;t<256u;t+=64u){keys[lane+t]=evaluate(e,slot+t,i+t);}
  workgroupBarrier();
  for(var width=2u;width<=256u;width*=2u){
    for(var gap=width/2u;gap>0u;gap/=4u){
      let step=max(gap/2u,1u);
      let left=lane+3u*(lane&~(step-1u));
      let b=left+step;let c=b+step;let d=c+step;
      let down=(left&width)==0u;
      var x=vec4u(keys[left],keys[c]);
      var y=vec4u(keys[b],keys[d]);
      if(gap>1u){
        x=pair(x.xy,x.zw,down);
        y=pair(y.xy,y.zw,down);
      }
      let low=pair(x.xy,y.xy,down);
      let high=pair(x.zw,y.zw,(c&width)==0u);
      keys[left]=low.xy;keys[b]=low.zw;
      keys[c]=high.xy;keys[d]=high.zw;
      workgroupBarrier();
    }
  }
  for(var t=0u;t<256u;t+=64u){
    let k=lane+t;
    if(keys[k].x!=0u && (k==255u || keys[k+1u].x==0u)){
      atomicAdd(&draws[block.y].count,k+1u);
    }
    order[slot+t]=keys[k];
  }
}`

// One lane owns eight consecutive outputs. Intersect the diagonal
// left+right=rank with the two sorted runs once, then walk them in
// registers. Slot order makes the partition unique even for clipped keys.
const merge =
  types +
  /* wgsl */ `
@group(0) @binding(2) var<storage,read> src:array<vec2u>;
@group(0) @binding(3) var<storage,read_write> dst:array<vec2u>;
@group(0) @binding(4) var<uniform> width:u32;
@compute @workgroup_size(32)
fn combine(@builtin(global_invocation_id) id:vec3u){
  let e=effects[id.y];
  let base=u32(e.acceleration.w);
  let length=max(256u,(u32(e.params.x)+255u)&~255u);
  let out=id.x*8u;
  if(out>=length){return;}
  let pair=out & ~(2u*width-1u);
  let rank=out-pair;
  let left=base+pair;
  let right=left+width;
  let end=base+min(pair+2u*width,length);
  let n=end-min(end,right);
  var lo=max(rank,n)-n;
  var hi=min(width,rank);
  while(lo<hi){
    let mid=(lo+hi)/2u;
    if(before(src[left+mid],src[right+rank-mid-1u])){lo=mid+1u;}else{hi=mid;}
  }
  var a=left+lo;
  var b=right+rank-lo;
  // Keep the unconsumed head in a register. Clamp speculative reads
  // for exhausted runs, including an unpaired final left run.
  var x=src[min(a,end-1u)];
  var y=src[min(b,end-1u)];
  for(var i=0u;i<8u;i++){
    let take=b>=end || (a<right && before(x,y));
    dst[base+out+i]=select(y,x,take);
    a+=u32(take);
    b+=u32(!take);
    let next=src[min(select(b,a,take),end-1u)];
    x=select(x,next,take);
    y=select(next,y,take);
  }
}`

const vertex = /* wgsl */ `
struct Out { @builtin(position) clip:vec4f, @location(0) uv:vec2f, @location(1) tint:vec4f }
@vertex fn vertex(@builtin(vertex_index) v:u32,@builtin(instance_index) i:u32,@location(0) tint:vec4f)->Out{
  let group=v/4u;
  let e=effects[group];
  let uv=vec2f(f32(v&1u),f32((v>>1u)&1u));
`
const corners = /* wgsl */ `
  let corner=(uv*2.-1.)*vec2f(1,-1)*e.params.yz;
  var clip=frame.vp*(p+vec4f(corner,0,0));
  clip.z=(clip.z+clip.w)*0.5;
  return Out(clip,uv,tint);
}
`
// Within one tint, source-over contributions with the same straight RGB
// commute even when opacity varies. Preserve order across tints. An alpha
// mask explicitly ignores texture RGB, including at transparent edges.
type Surface = 'flat' | 'mask' | 'rgba'
function renderShader(surface: Surface) {
  const sorted = surface === 'rgba'
  return (
    types +
    /* wgsl */ `
@group(0) @binding(2) var<storage,read> seeds:array<Seed>;
@group(0) @binding(3) var<storage,read> order:array<vec2u>;
@group(0) @binding(4) var sprite:texture_2d<f32>;
@group(0) @binding(5) var pixels:sampler;
${vertex}
  let slot=u32(e.acceleration.w)+i;
  let p=vec4f(position(seeds[${sorted ? 'order[slot].y' : 'slot'}],e),1);
${corners}
@fragment fn fragment(in:Out)->@location(0) vec4f{
  ${
    surface === 'flat'
      ? 'return in.tint;'
      : `let texel=textureSample(sprite,pixels,in.uv);
  return ${sorted ? 'texel' : 'vec4f(1,1,1,texel.a)'}*in.tint;`
  }
}`
  )
}

async function pipelines(
  device: GPUDevice,
  format: GPUTextureFormat,
  sampleCount: number,
  surface: Surface
) {
  const module = device.createShaderModule({ code: renderShader(surface) })
  const compute = (code: string) =>
    device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module: device.createShaderModule({ code }) }
    })
  const [step, combine, draw] = await Promise.all([
    surface === 'rgba' ? compute(motion) : null,
    surface === 'rgba' ? compute(merge) : null,
    device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: {
        module,
        buffers: [
          {
            arrayStride: 0,
            attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x4' }]
          }
        ]
      },
      fragment: {
        module,
        targets: [
          {
            format,
            blend: {
              color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
              alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }
            }
          }
        ]
      },
      primitive: { topology: 'triangle-strip' },
      multisample: { count: sampleCount },
      depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'less-equal' }
    })
  ])
  return { step, combine, draw }
}
const cache = new WeakMap<GPUDevice, Map<string, ReturnType<typeof pipelines>>>()

/** Fixed capacity, one shared storage arena per column. Caller owns the texture.
 * Pass null for untextured solid-color quads. They need no sorting or scratch.
 * Pass 'mask' to use only texture alpha with each layer's constant RGB.
 * Call prepare() before drawing. Use view() for each additional camera. */
export async function createGpuParticles(
  device: GPUDevice,
  format: GPUTextureFormat,
  sampleCount: number,
  texture: GPUTextureView | null,
  effects: readonly AnalyticEffect[],
  channels: 'rgba' | 'mask' = 'rgba'
) {
  const surface = texture ? channels : 'flat'
  const sorted = surface === 'rgba'
  const limit = device.limits.maxComputeWorkgroupsPerDimension
  if (sampleCount !== 1 && sampleCount !== 4) throw RangeError('Invalid sample count')
  if (!effects.length || effects.length > limit) throw RangeError('Invalid effect count')
  const offsets = new Uint32Array(effects.length)
  let capacity = 0,
    rows = 1,
    index = 0,
    layers = 0
  for (const effect of effects) {
    if (effect.extent[0] < 0 || effect.extent[1] < 0) throw RangeError('Negative particle extent')
    if (effect.seeds.length % 8) throw RangeError('Incomplete particle seed')
    const blocks = Math.max(1, Math.ceil(effect.seeds.length / 2048))
    offsets[index++] = capacity
    capacity += sorted ? blocks * 256 : effect.seeds.length / 8
    layers += 1 + (effect.overlays?.length ?? 0)
    rows = Math.max(rows, blocks)
  }
  capacity = Math.max(1, capacity)
  const stride = rows * 256
  if (
    rows > limit ||
    layers * 16 > device.limits.maxBufferSize ||
    capacity * 32 > Math.min(device.limits.maxStorageBufferBindingSize, device.limits.maxBufferSize)
  )
    throw RangeError('Particle storage limit')
  let variants = cache.get(device)
  if (!variants) cache.set(device, (variants = new Map()))
  const key = format + ':' + sampleCount + surface
  let pending = variants.get(key)
  if (!pending) variants.set(key, (pending = pipelines(device, format, sampleCount, surface)))
  const { step, combine, draw } = await pending
  function allocate(
    buffers: GPUBuffer[],
    size: number,
    usage: number = GPUBufferUsage.STORAGE,
    mappedAtCreation = false
  ) {
    const b = device.createBuffer({ size, usage, mappedAtCreation })
    buffers.push(b)
    return b
  }
  const shared: GPUBuffer[] = []
  const seeds = allocate(shared, capacity * 32, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST)
  const params = allocate(shared, effects.length * 32, GPUBufferUsage.STORAGE, true)
  // Zero stride supplies one constant tint for the entire draw. Each
  // overlay replays the same sorted order and indirect count.
  const colors = allocate(shared, layers * 16, GPUBufferUsage.VERTEX, true)
  const tints = new Float32Array(colors.getMappedRange())
  const ends = new Uint32Array(effects.length)
  let layer = 0
  const values = new Float32Array(params.getMappedRange())
  let revision = 0
  const views = new Set<object>()
  const counts = Uint32Array.from(effects, e => e.seeds.length)
  function update(effect: number, first: number, input: Float32Array) {
    if (
      !Number.isInteger(first) ||
      first < 0 ||
      counts[effect] === undefined ||
      input.length % 8 ||
      first * 8 + input.length > counts[effect]!
    )
      throw RangeError('Particle edit outside effect')
    if (!shared.length) throw Error('Disposed particle storage')
    if (!input.length) return
    if (batch) for (const owner of views) batch.flush(owner)
    revision++
    device.queue.writeBuffer(
      seeds,
      (offsets[effect]! + first) * 32,
      input as Float32Array<ArrayBuffer>
    )
  }
  effects.forEach((effect, i) => {
    update(i, 0, effect.seeds)
    values.set(
      [
        effect.seeds.length / 8,
        ...effect.extent,
        effect.frequency,
        ...effect.acceleration,
        offsets[i]!
      ],
      i * 8
    )
    tints.set(effect.tint, 4 * layer++)
    if (effect.overlays) for (const tint of effect.overlays) tints.set(tint, 4 * layer++)
    ends[i] = layer
  })
  params.unmap()
  colors.unmap()
  function group(
    pipeline: GPUComputePipeline | GPURenderPipeline,
    ...inputs: (GPUBuffer | GPUTextureView | GPUSampler | null)[]
  ) {
    return device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: inputs.flatMap((input, binding) =>
        input
          ? [
              {
                binding,
                resource: input instanceof GPUBuffer ? { buffer: input } : input
              }
            ]
          : []
      )
    })
  }
  const sharedBytes = seeds.size + params.size + colors.size
  const sampler = texture && device.createSampler()
  // Separate scratch and indirect counts let two cameras use one simulation
  // without submitting between views. Seed edits invalidate every camera.
  function view() {
    if (!shared.length) throw Error('Disposed particle storage')
    const local: GPUBuffer[] = []

    const owner = {}
    let version = -1
    const frame = allocate(local, 80, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
    const data = new Float32Array(20)
    const bundle = device.createRenderBundleEncoder({
      colorFormats: [format],
      depthStencilFormat: 'depth24plus',
      sampleCount
    })
    bundle.setPipeline(draw)
    const runs: GPUBindGroup[] = []
    let args: GPUBuffer, start: GPUBindGroup
    if (!sorted) {
      bundle.setBindGroup(0, group(draw, frame, params, seeds, null, texture, sampler))
    } else {
      args = allocate(
        local,
        counts.length * 16,
        GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
      )
      let src = allocate(local, capacity * 8),
        dst = rows > 1 ? allocate(local, capacity * 8) : src

      start = group(step!, frame, params, seeds, src, args)

      for (let width = 256; width < stride; width *= 2) {
        const value = allocate(local, 4, GPUBufferUsage.UNIFORM, true)
        new Uint32Array(value.getMappedRange())[0] = width
        value.unmap()
        runs.push(
          device.createBindGroup({
            layout: combine!.getBindGroupLayout(0),
            entries: [
              { binding: 1, resource: { buffer: params } },
              { binding: 2, resource: { buffer: src } },
              { binding: 3, resource: { buffer: dst } },
              { binding: 4, resource: { buffer: value } }
            ]
          })
        )
        const swap = src
        src = dst
        dst = swap
      }
      bundle.setBindGroup(0, group(draw, frame, params, seeds, src, texture, sampler!))
    }
    for (let i = 0, k = 0; i < counts.length; i++) {
      for (; k < ends[i]!; k++) {
        bundle.setVertexBuffer(0, colors, k * 16, 16)
        if (sorted) bundle.drawIndirect(args!, i * 16)
        else bundle.draw(4, counts[i]! / 8, 4 * i)
      }
    }
    const bundles = [bundle.finish()]
    views.add(owner)
    return {
      device,
      sampleCount,
      bytes: local.reduce((n, b) => n + b.size, sharedBytes),
      sharedBytes,
      view,
      update,
      prepare(matrix: Float32Array, eye: { x: number; y: number; z: number }, seconds: number) {
        if (!views.has(owner)) throw Error('Disposed particle view')
        if (
          (version === revision || (!step && version >= 0)) &&
          data[19] === Math.fround(seconds) &&
          data[16] === Math.fround(eye.x) &&
          data[17] === Math.fround(eye.y) &&
          data[18] === Math.fround(eye.z)
        ) {
          let i = 0
          while (i < 16 && data[i] === matrix[i]) i++
          if (i === 16) return
        }
        batch?.flush(owner)
        data.set(matrix)
        data[16] = eye.x
        data[17] = eye.y
        data[18] = eye.z
        data[19] = seconds
        device.queue.writeBuffer(frame, 0, data)
        if (!step) {
          version = revision
          return
        }
        const encoder = device.createCommandEncoder()
        encoder.clearBuffer(args)
        const pass = encoder.beginComputePass()
        pass.setPipeline(step)
        pass.setBindGroup(0, start)
        pass.dispatchWorkgroups(rows, counts.length)
        if (runs.length) pass.setPipeline(combine!)
        for (let i = 0; i < runs.length; i++) {
          pass.setBindGroup(0, runs[i]!)
          pass.dispatchWorkgroups(rows, counts.length)
        }
        pass.end()
        const command = encoder.finish()
        if (batch) batch.add(device.queue, command, owner)
        else device.queue.submit([command])
        version = revision
      },
      draw(pass: GPURenderPassEncoder) {
        batch?.retain(owner)
        pass.executeBundles(bundles)
      },
      dispose() {
        if (!views.delete(owner)) return
        // An unchanged camera can replay its last bundle without compute.
        batch?.flush(owner)
        for (const b of local) b.destroy()
        if (!views.size) {
          for (const b of shared) b.destroy()
          shared.length = 0
        }
      }
    }
  }
  return view()
}

export type GpuParticles = Awaited<ReturnType<typeof createGpuParticles>>
