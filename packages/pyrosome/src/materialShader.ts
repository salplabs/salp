import { bindings, varyings, fragmentEntry, vertexEntry } from './pipeline'
import { wg } from './fallback'
// Feed both shader front ends the same projection, displacement and lighting math.
// Each instance is a triangle strip. The first five close the back and edges.
// P and C are world and clip positions. N is the local relief normal
// reconstructed from the four height samples around the current texel.
const vertex = `
  float u = floor(id*.5)/p[4].z;
  float v = id - 2.*floor(id*.5);
  vec2 uv = vec2(u,(row-5.+v)/p[4].w);
  vec3 P = vec3((u-.5)*p[4].x,.5-uv.y,p[4].y*.5);
  vec3 n = p[2].xyz;
  if(row<5.){
    uv=vec2(u,v);
    if(row<1.){P.z=-P.z;P.y=.5-v;n=vec3(.0,.0,-1.);}
    else if(row<3.){
      P.x=(row-1.5)*p[4].x;P.y=.5-u;P.z=(v-.5)*p[4].y;
      n=vec3(2.*row-3.,.0,.0);
    }else{
      P.y=row-3.5;P.z=(v-.5)*p[4].y;
      n=vec3(.0,2.*row-7.,.0);
    }
  }else{
    float h=p[8].x;
    vec3 N=vec3(.0,.0,1.);
    if(flag(4)){
      h=H(uv);
      vec2 dx=vec2(p[5].x,.0);
      vec2 dy=vec2(.0,p[5].y);
      N=normalize(vec3((H(uv-dx)-H(uv+dx))*p[5].z,(H(uv+dy)-H(uv-dy))*p[5].z,1.));
    }
    P.z+=(h-.5)*p[5].z;
    n=vec3(dot(N,p[0].xyz),dot(N,p[1].xyz),dot(N,p[2].xyz));
  }
  vec3 d=P-p[3].xyz;
  float z=-dot(d,p[2].xyz);
  vec4 C=vec4(dot(d,p[0].xyz)*p[0].w,dot(d,p[1].xyz)*p[1].w,z*1.00010001-.010001,z);
`
// T is the tangent-space normal. L and V point towards light and viewer.
// D, F and I are diffuse response, Fresnel weight and light intensity.
const fragment = `
  vec3 n=normalize(norm);
  vec3 L=normalize(vec3(-.45,.65,1.));
  if(side>.5){
    if(dot(n,p[3].xyz-pos)<.0){discard;}
    float gray=.25+.14*n.y+.18*max(dot(L,n),.0)+.06*max(dot(n,normalize(vec3(2.,.5,2.))),.0);
    return vec4(vec3(gray),1.);
  }
  vec4 base=p[6];
  if(flag(1)){base=texture(t0,tex);}
  if(flag(128)){return vec4(base.rgb*base.a,base.a);}
  if(flag(256)){
    vec3 T=p[7].xyz;
    if(flag(2)){T=texture(t1,tex).xyz;}
    T=T*2.-1.;
    n=normalize(vec3(T.xy,max(.05,T.z)));
  }
  float m=p[10].x;
  float e=p[11].x;
  float r=p[12].x;
  float s=.0;
  if(flag(512)){
    vec4 mer=p[9];
    if(flag(8)){mer=texture(t3,tex);}
    m=mer.x;e=mer.y;r=mer.z;
    if(flag(1024)&&mer.w>=m){s=mer.w;m=.0;}
  }else{
    if(flag(16)){m=texture(t4,tex).x;}
    if(flag(32)){e=texture(t5,tex).x;}
    if(flag(64)){r=texture(t6,tex).x;}
  }
  float D=max(dot(n,L),.0);
  float fill=max(dot(n,normalize(vec3(.65,-.35,.75))),.0);
  float sky=clamp(n.y*.5+.5,.0,1.);
  float wrap=max((dot(n,L)+.45)/1.45,.0);
  vec3 V=normalize(p[3].xyz-pos);
  float spec=pow(max(dot(n,normalize(L+V)),.0),128.-120.*r);
  float I=p[3].w;
  vec3 env=mix(vec3(.34,.30,.27),mix(vec3(.28,.32,.42),vec3(.92,.96,1.),sky),sky);
  float F=pow(1.-clamp(dot(n,V),.0,1.),5.);
  vec3 lit=max(base.rgb,vec3(.006))*(.72+sky*.12+fill*.18+D*.62+wrap*(.18+.12*e+.2*s))*I;
  lit+=env*spec*(.16+(1.-r)*.18+m*.42+F*.12)*I;
  lit+=base.rgb*e*(.42+.2*I);
  return vec4(lit*base.a,base.a);
`
const slots = [0, 1, 2, 3, 4, 5, 6]
export function glMaterialShader(vs: boolean) {
  const io = vs ? 'out' : 'in'
  return (
    `layout(std140) uniform Params { vec4 p[13]; };
bool flag(int mask){return (int(p[5].w)&mask)!=0;}
${io} vec2 tex;
${io} vec3 pos;
${io} vec3 norm;
flat ${io} float side;
` +
    (vs
      ? `
uniform sampler2D t2;
float H(vec2 uv){return textureLod(t2,uv,.0).r;}
void main(){
 float id=float(gl_VertexID);float row=float(gl_InstanceID);
 ${vertex}
 tex=uv;pos=P;norm=n;side=float(row<5.);
 C.z=C.z*2.-C.w;gl_Position=C;
}`
      : `
${slots.map(i => `uniform sampler2D t${i};`).join('')}
out vec4 result;
vec4 shade(){${fragment}}
void main(){result=shade();}`)
  )
}

// Supply derivatives before the flag branches for uniform WGSL sampling.
export function gpuMaterialShader() {
  return `
${bindings('<uniform> p:array<vec4f,13>', ' pixels:sampler', ...slots.map(i => ` t${i}:texture_2d<f32>`))}
fn flag(mask:i32)->bool{return (i32(p[5].w)&mask)!=0;}
fn H(q:vec2f)->f32{return textureSampleLevel(t2,pixels,q,.0).r;}
${varyings('uv:vec2f', 'pos:vec3f', 'norm:vec3f', '@interpolate(flat) side:f32')}
${vertexEntry('@builtin(vertex_index) i:u32,@builtin(instance_index) j:u32')}
 let id=f32(i);let row=f32(j);
 ${wg(vertex)}
 return Out(C,uv,P,n,select(.0,1.,row<5.));
}
${fragmentEntry}
 let tex=in.uv;let pos=in.pos;let norm=in.norm;let side=in.side;
 let dx=dpdx(tex);let dy=dpdy(tex);
${wg(fragment).replace(/texture\((t\d),tex\)/g, 'textureSampleGrad($1,pixels,tex,dx,dy)')}
}`
}
