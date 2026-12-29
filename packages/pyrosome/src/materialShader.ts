import { wg } from './shader'
// Feed both shader front ends the same projection, displacement and lighting math.
// Each instance is a triangle strip. The first five close the back and edges.
const vertex = `
  float u = floor(id*.5)/p[4].z;
  float v = id - 2.*floor(id*.5);
  vec2 uv = vec2(u,(row-5.+v)/p[4].w);
  vec3 world = vec3((u-.5)*p[4].x,.5-uv.y,p[4].y*.5);
  vec3 n = p[2].xyz;
  if(row<5.){
    uv=vec2(u,v);
    if(row<1.){world.z=-world.z;world.y=.5-v;n=vec3(.0,.0,-1.);}
    else if(row<3.){
      world.x=(row-1.5)*p[4].x;world.y=.5-u;world.z=(v-.5)*p[4].y;
      n=vec3(2.*row-3.,.0,.0);
    }else{
      world.y=row-3.5;world.z=(v-.5)*p[4].y;
      n=vec3(.0,2.*row-7.,.0);
    }
  }else{
    float h=p[8].x;
    vec3 local=vec3(.0,.0,1.);
    if(flag(4)){
      h=heightAt(uv);
      vec2 dx=vec2(p[5].x,.0);
      vec2 dy=vec2(.0,p[5].y);
      local=normalize(vec3((heightAt(uv-dx)-heightAt(uv+dx))*p[5].z,(heightAt(uv+dy)-heightAt(uv-dy))*p[5].z,1.));
    }
    world.z+=(h-.5)*p[5].z;
    n=vec3(dot(local,p[0].xyz),dot(local,p[1].xyz),dot(local,p[2].xyz));
  }
  vec3 delta=world-p[3].xyz;
  float depth=-dot(delta,p[2].xyz);
  vec4 clip=vec4(dot(delta,p[0].xyz)*p[0].w,dot(delta,p[1].xyz)*p[1].w,depth*1.00010001-.010001,depth);
`
const fragment = `
  vec3 n=normalize(surface);
  vec3 key=normalize(vec3(-.45,.65,1.));
  if(edge>.5){
    if(dot(n,p[3].xyz-world)<.0){discard;}
    float side=.25+.14*n.y+.18*max(dot(key,n),.0)+.06*max(dot(n,normalize(vec3(2.,.5,2.))),.0);
    return vec4(vec3(side),1.);
  }
  vec4 base=p[6];
  if(flag(1)){base=read0(uv);}
  if(flag(128)){return vec4(base.rgb*base.a,base.a);}
  if(flag(256)){
    vec3 tangent=p[7].xyz;
    if(flag(2)){tangent=read1(uv).xyz;}
    tangent=tangent*2.-1.;
    n=normalize(vec3(tangent.xy,max(.05,tangent.z)));
  }
  float m=p[10].x;
  float e=p[11].x;
  float r=p[12].x;
  float s=.0;
  if(flag(512)){
    vec4 channels=p[9];
    if(flag(8)){channels=read3(uv);}
    m=channels.x;e=channels.y;r=channels.z;
    if(flag(1024)&&channels.w>=m){s=channels.w;m=.0;}
  }else{
    if(flag(16)){m=read4(uv).x;}
    if(flag(32)){e=read5(uv).x;}
    if(flag(64)){r=read6(uv).x;}
  }
  float diffuse=max(dot(n,key),.0);
  float fill=max(dot(n,normalize(vec3(.65,-.35,.75))),.0);
  float sky=clamp(n.y*.5+.5,.0,1.);
  float wrap=max((dot(n,key)+.45)/1.45,.0);
  vec3 eye=normalize(p[3].xyz-world);
  float spec=pow(max(dot(n,normalize(key+eye)),.0),128.-120.*r);
  float power=p[3].w;
  vec3 env=mix(vec3(.34,.30,.27),mix(vec3(.28,.32,.42),vec3(.92,.96,1.),sky),sky);
  float fresnel=pow(1.-clamp(dot(n,eye),.0,1.),5.);
  vec3 lit=max(base.rgb,vec3(.006))*(.72+sky*.12+fill*.18+diffuse*.62+wrap*(.18+.12*e+.2*s))*power;
  lit+=env*spec*(.16+(1.-r)*.18+m*.42+fresnel*.12)*power;
  lit+=base.rgb*e*(.42+.2*power);
  return vec4(lit*base.a,base.a);
`
const slots = [0, 1, 3, 4, 5, 6]
export function glMaterialShader(vs: boolean) {
  return (
    `layout(std140) uniform Params { vec4 p[13]; };
bool flag(int mask){return (int(p[5].w)&mask)!=0;}
${vs ? 'out' : 'in'} vec2 tex;
${vs ? 'out' : 'in'} vec3 pos;
${vs ? 'out' : 'in'} vec3 norm;
flat ${vs ? 'out' : 'in'} float sideFace;
` +
    (vs
      ? `
uniform sampler2D t2;
float heightAt(vec2 uv){return textureLod(t2,uv,.0).r;}
void main(){
 float id=float(gl_VertexID);float row=float(gl_InstanceID);
 ${vertex}
 tex=uv;pos=world;norm=n;sideFace=float(row<5.);
 clip.z=clip.z*2.-clip.w;gl_Position=clip;
}`
      : `
${slots.map(i => `uniform sampler2D t${i}; vec4 read${i}(vec2 q){return texture(t${i},q);}`).join('\n')}
out vec4 result;
vec4 shade(vec2 uv,vec3 world,vec3 surface,float edge){${fragment}}
void main(){result=shade(tex,pos,norm,sideFace);}`)
  )
}

export function gpuMaterialShader() {
  return `
@group(0) @binding(0) var<uniform> p:array<vec4f,13>;
@group(0) @binding(1) var pixels:sampler;
@group(0) @binding(4) var t2:texture_2d<f32>;
${slots
  .map(
    i => `@group(0) @binding(${i + 2}) var t${i}:texture_2d<f32>;
fn read${i}(q:vec2f,dx:vec2f,dy:vec2f)->vec4f{return textureSampleGrad(t${i},pixels,q,dx,dy);}`
  )
  .join('\n')}
fn flag(mask:i32)->bool{return (i32(p[5].w)&mask)!=0;}
fn heightAt(q:vec2f)->f32{return textureSampleLevel(t2,pixels,q,.0).r;}
struct Out { @builtin(position) clip:vec4f, @location(0) uv:vec2f, @location(1) world:vec3f, @location(2) surface:vec3f, @location(3) @interpolate(flat) edge:f32 }
@vertex fn vertex(@builtin(vertex_index) i:u32,@builtin(instance_index) j:u32)->Out{
 let id=f32(i);let row=f32(j);
 ${wg(vertex)}
 return Out(clip,uv,world,n,select(.0,1.,row<5.));
}
@fragment fn fragment(in:Out)->@location(0) vec4f{
 let uv=in.uv;let world=in.world;let surface=in.surface;let edge=in.edge;
 let gradientX=dpdx(uv);let gradientY=dpdy(uv);
 ${wg(fragment).replace(/(read[0-6])\(uv\)/g, '$1(uv,gradientX,gradientY)')}
}`
}
