import { wg } from './shader'
import { bindings, writable, bind, surfacePipeline } from './pipeline'
import { linkProgram } from './program'

/** Grid is premultiplied and depth tested between opaque and blended draws.
 * Four generated corners, no vertex/index buffer. */
const grid = ` vec2 at=place/settings.x;
 vec2 lines=vec2(1.)-smoothstep(vec2(0.),fwidth(at)*1.4,abs(fract(at)-0.5));
 float dist=length(place);
 float grid=max(lines.x,lines.y)*mix(0.22,0.2,settings.w)*pow(max(0.,1.-dist/settings.y),1.6);
 float shadow=0.;if(settings.z>0.){shadow=mix(0.2,0.5,settings.w)*pow(max(0.,1.-dist/settings.z),1.5);}
 float alpha=grid+shadow*(1.-grid);
 if(alpha<0.002){discard;}
`
const vertex = `uniform mat4 clip;
uniform vec4 settings;
out vec2 place;
void main(){
 place=(vec2(float(gl_VertexID&1),float(gl_VertexID>>1))*2.-1.)*settings.y;
 gl_Position=clip*vec4(place.x,-0.002*settings.x,place.y,1.);
}`
const fragment = `uniform vec4 settings;
in vec2 place;
out vec4 result;
void main(){
${grid}
 result=vec4(vec3(settings.w*grid),alpha);
}`
const shader = `
struct Params{clip:mat4x4f,settings:vec4f}
${bindings('<uniform> u:Params')}
struct Vertex{@builtin(position) clip:vec4f,@location(0) place:vec2f}
@vertex fn vertex(@builtin(vertex_index) id:u32)->Vertex{
 let place=(vec2f(f32(id&1u),f32(id>>1u))*2.-1.)*u.settings.y;
 var p=u.clip*vec4f(place.x,-0.002*u.settings.x,place.y,1.);
 p.z=(p.z+p.w)*0.5;
 return Vertex(p,place);
}
@fragment fn fragment(in:Vertex)->@location(0) vec4f{
 let place=in.place;let settings=u.settings;
 ${wg(grid.replace('dist/settings.z', 'dist/max(.00001,settings.z)'))}
 return vec4f(vec3f(u.settings.w*grid),alpha);
}`
export function glGround(gl: WebGL2RenderingContext) {
  const program = linkProgram(gl, vertex, fragment)
  const clip = gl.getUniformLocation(program, 'clip'),
    settings = gl.getUniformLocation(program, 'settings')
  return {
    draw(matrix: Float32Array, params: Float32Array) {
      gl.useProgram(program)
      gl.bindVertexArray(null)
      gl.enable(gl.BLEND)
      gl.depthMask(false)
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
      gl.uniformMatrix4fv(clip, false, matrix)
      gl.uniform4fv(settings, params)
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    },
    dispose() {
      gl.deleteProgram(program)
    }
  }
}
const plain = new WeakMap<GPUDevice, GPURenderPipeline>()
const aa = new WeakMap<GPUDevice, GPURenderPipeline>()
export function gpuGround(device: GPUDevice, format: GPUTextureFormat, samples = 4) {
  const programs = samples === 4 ? aa : plain
  let pipeline = programs.get(device)
  if (!pipeline) {
    const module = device.createShaderModule({ code: shader })
    pipeline = device.createRenderPipeline(
      surfacePipeline(module, format, { samples, blend: true })
    )
    programs.set(device, pipeline)
  }
  const uniform = writable(device, 80)
  const bindings = bind(device, pipeline.getBindGroupLayout(0), { buffer: uniform })
  const data = new Float32Array(20)
  return {
    draw(pass: GPURenderPassEncoder, matrix: Float32Array, params: Float32Array) {
      data.set(matrix)
      data.set(params, 16)
      device.queue.writeBuffer(uniform, 0, data)
      pass.setPipeline(pipeline!)
      pass.setBindGroup(0, bindings)
      pass.draw(4)
    },
    dispose() {
      uniform.destroy()
    }
  }
}
