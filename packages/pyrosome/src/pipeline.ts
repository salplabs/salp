/** Keeps what `create` made for a device and a variant, and returns it the next time. */
export function kept<T, V>() {
  const devices = new WeakMap<GPUDevice, Map<V, T>>()
  return (device: GPUDevice, variant: V, create: () => T) => {
    let made = devices.get(device)
    if (!made) devices.set(device, (made = new Map()))
    let value = made.get(variant)
    if (!value) made.set(variant, (value = create()))
    return value
  }
}

// All passes use the same depth format and premultiplied surface. Only
// billboards supply a different blend equation (straight alpha or additive).
const over: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }
export function surfacePipeline(
  module: GPUShaderModule,
  format: GPUTextureFormat,
  {
    layout = 'auto',
    samples = 4,
    topology = 'triangle-strip',
    cullMode,
    vertex = 'vertex',
    fragment = module,
    buffers,
    blend = false,
    write = !blend,
    depth = true,
    mode
  }: {
    layout?: GPUPipelineLayout | 'auto'
    samples?: number
    topology?: GPUPrimitiveTopology
    cullMode?: GPUCullMode
    vertex?: string
    fragment?: GPUShaderModule
    buffers?: GPUVertexBufferLayout[]
    blend?: boolean | GPUBlendState
    write?: boolean
    depth?: boolean
    mode?: number
  }
): GPURenderPipelineDescriptor {
  return {
    layout,
    vertex: { module, entryPoint: vertex, buffers },
    fragment: {
      module: fragment,
      entryPoint: 'fragment',
      constants: mode === undefined ? undefined : { mode },
      targets: [
        { format, blend: blend === true ? { color: over, alpha: over } : blend || undefined }
      ]
    },
    primitive: { topology, cullMode },
    multisample: { count: samples },
    depthStencil: {
      format: 'depth24plus',
      depthWriteEnabled: write,
      depthCompare: depth ? 'less-equal' : 'always'
    }
  }
}
export function tileLayout(model = false): GPUVertexBufferLayout {
  const attributes: GPUVertexAttribute[] = [
    { shaderLocation: 0, offset: 0, format: 'float32x3' },
    { shaderLocation: 1, offset: 12, format: 'float32x2' },
    { shaderLocation: 2, offset: 20, format: 'unorm8x4' }
  ]
  if (model) attributes.push({ shaderLocation: 3, offset: 24, format: 'uint32' })
  return { arrayStride: model ? 28 : 24, attributes }
}

// Resource order is binding order in all drawing passes. Keep layouts
// explicit so variants share groups even when a shader omits a binding.
export const uniformSlot = { visibility: 3, buffer: {} }
export const samplerSlot = { visibility: 2, sampler: {} }
export const imageSlot = { visibility: 2, texture: {} }
export const arraySlot = { visibility: 2, texture: { viewDimension: '2d-array' as const } }
export const vertexStorage = { visibility: 1, buffer: { type: 'read-only-storage' as const } }
export const fragmentStorage = { visibility: 2, buffer: vertexStorage.buffer }

export function bindingLayout(
  device: GPUDevice,
  ...slots: Omit<GPUBindGroupLayoutEntry, 'binding'>[]
) {
  return device.createBindGroupLayout({
    entries: slots.map((slot, binding) => ({ ...slot, binding }))
  })
}

export function bind(
  device: GPUDevice,
  layout: GPUBindGroupLayout,
  ...resources: GPUBindingResource[]
) {
  return device.createBindGroup({
    layout,
    entries: resources.map((resource, binding) => ({ binding, resource }))
  })
}

export function writable(device: GPUDevice, size: number, usage: number = GPUBufferUsage.UNIFORM) {
  return device.createBuffer({
    size: Math.ceil(size / 4) * 4,
    usage: usage | GPUBufferUsage.COPY_DST
  })
}

// WGSL and bind groups use consecutive slots in declaration order.
export function bindings(...vars: string[]) {
  return vars.map((v, i) => '@group(0) @binding(' + i + ') var' + v + ';').join('\n')
}

// Variants reuse the same shader, pipeline layout and resource groups.
export function variants(
  device: GPUDevice,
  format: GPUTextureFormat,
  code: string,
  ...bindGroupLayouts: GPUBindGroupLayout[]
) {
  const module = device.createShaderModule({ code })
  const layout = bindGroupLayouts.length
    ? device.createPipelineLayout({ bindGroupLayouts })
    : 'auto'
  return (options: Parameters<typeof surfacePipeline>[2]) =>
    device.createRenderPipelineAsync(surfacePipeline(module, format, { ...options, layout }))
}

// Reuse capacity across atlas repacks and changing block shapes.
export function writeStream(
  device: GPUDevice,
  buffer: GPUBuffer | undefined,
  usage: number,
  data: Float32Array<ArrayBuffer> | Uint32Array<ArrayBuffer>,
  length = data.length
) {
  if (!buffer || buffer.size < length * 4) {
    buffer?.destroy()
    buffer = writable(device, data.byteLength, usage)
  }
  device.queue.writeBuffer(buffer, 0, data, 0, length)
  return buffer
}

// WGSL stage boundaries use the same leading position and consecutive
// locations. Keep explicit field types and interpolation at each call site.
function locations(fields: string[]) {
  return fields.map((field, i) => '@location(' + i + ') ' + field).join(',')
}
export function varyings(...fields: string[]) {
  return 'struct Out{@builtin(position) clip:vec4f,' + locations(fields) + '}'
}
export function vertexEntry(builtins: string, ...fields: string[]) {
  return (
    '@vertex fn vertex(' +
    builtins +
    (builtins && fields.length ? ',' : '') +
    locations(fields) +
    ')->Out{'
  )
}
export const fragmentEntry = '@fragment fn fragment(in:Out)->@location(0) vec4f{'
