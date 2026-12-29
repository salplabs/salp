import type { EntityDraw, EntityMesh } from './entity'

/** One queue write per pass. Single draws borrow the source directly.
 * Binding ranges exclude the padding between aligned records. */
export class EntityUniforms {
  readonly stride: number
  private data = new Float32Array(0)
  constructor(alignment: number) {
    this.stride = Math.ceil(224 / alignment) * alignment
  }
  pack(list: readonly EntityDraw[]) {
    if (list.length === 1) return list[0]!.params
    const step = this.stride / 4
    if (this.data.length < step * list.length)
      this.data = new Float32Array(Math.max(step * list.length, 2 * this.data.length))
    for (let i = 0; i < list.length; i++) this.data.set(list[i]!.params, i * step)
    return this.data
  }
  clear() {
    this.data = new Float32Array(0)
  }
}

// Scalar and vector declarations are the only syntax we lower. Keep the
// overlay, tint, transparency and paint rules identical in both passes.
export function entityFragment(gpu: boolean, solid = false) {
  const body = `
 vec2 uv=select(tex,vec2(fract(tex.x),1.-fract(1.-tex.y)),flag(2));
 vec4 p=sampleAt(base,uv);
 if(flag(256)&&p.a>0.){
   vec2 size=vec2(dimensions);
   vec2 xy=clamp(floor(uv*size),vec2(0.),size-1.);
   if(xy.y*size.x+xy.x>=options.w){p=vec4(122./255.,124./255.,132./255.,1.);}
 }
 if(options.y>0.){p=over(p,sampleAt(layer1,uv));}
 if(options.y>1.){p=over(p,sampleAt(layer2,uv));}
 if(options.y>2.){p=over(p,sampleAt(layer3,uv));}
 float mask=select(1.,p.a,flag(4));
 if(flag(4)){p.a=1.;}
 ${solid ? '' : 'if(p.a<0.01){discard;}'}
 vec3 rgb=p.rgb*mix(vec3(1.),light.rgb*shade,select(1.,p.a,flag(8)));
 bool partial=p.a<0.999;
 if(select(flag(32),flag(16),partial)){rgb*=mix(vec3(1.),tint.rgb,select(1.,p.a,partial));}
 rgb=mix(rgb*mix(vec3(1.),dye.rgb,mask),overlay.rgb,overlay.a);
 if(flag(64)){
  float a=sin((tex.x+1.-tex.y)*18.-options.z*2.6)*0.5+0.5;
  float b=sin((tex.x-(1.-tex.y)*0.6)*11.+options.z*1.7)*0.5+0.5;
  rgb+=vec3(0.5,0.25,0.8)*(pow(a,6.)+pow(b,8.))*0.45;
 }
 float alpha=select(1.,p.a,flag(128)&&!flag(8));
 float fade=select(1.,mix(0.6,0.3,min(1.,depth/24.)),flag(512)&&depth>0.);
 return vec4(rgb*alpha,alpha)*fade;
`
  return gpu
    ? body
        .replace(/\b(float|bool|vec[234]) (\w+)=/g, 'var $2:$1=')
        .replace(/\bfloat\b/g, 'f32')
        .replace(/\b(vec[234])\b/g, '$1f')
        .replace(/\b(options|light|tint|dye|overlay)\b/g, 'u.$1')
        .replace('dimensions', 'textureDimensions(base)')
        .replace(/sampleAt\((\w+),/g, 'textureSample($1,pixels,')
    : body
}

export const corners = Uint32Array.from(
  { length: 36 },
  (_, i) => ((i / 6) | 0) * 4 + [0, 2, 1, 2, 3, 1][i % 6]!
)
// Each bit selects the high endpoint of the corresponding axis for
// that vertex in FACE_CORNER_INDICES (west, east, down, up, north, south).
export const masks = '10857200,3403827,15778650'
export function refresh(
  m: EntityMesh,
  versions: number[] | undefined,
  write: (
    k: number,
    offset: number,
    data: Float32Array<ArrayBuffer> | Uint32Array<ArrayBuffer>,
    start: number,
    count: number
  ) => void
) {
  if (!m.edits || !versions) return
  for (let k = 0; k < m.edits.length; k++) {
    if (m.boxes && k !== 2) continue
    const stream = m.edits[k]!
    if (versions[k] === stream.version) continue
    const data = (k === 0 ? m.positions : k === 1 ? m.normals : k === 2 ? m.uvs : m.indices) as
      | Float32Array<ArrayBuffer>
      | Uint32Array<ArrayBuffer>
    if (!stream.updateRanges.length || versions[k]! < (stream.rangeBase ?? stream.version - 1)) {
      const all = m.boxes ?? data
      write(k, 0, all, 0, all.length)
    } else
      for (const { start, count } of stream.updateRanges) {
        if (m.boxes) {
          const first = (start / 48) * 32
          write(k, first * 4, m.boxes, first, (count / 48) * 32)
        } else write(k, start * 4, data, start, count)
      }
    versions[k] = stream.version
  }
}
