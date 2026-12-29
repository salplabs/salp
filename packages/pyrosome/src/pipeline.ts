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
