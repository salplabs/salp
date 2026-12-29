// Feed both shader front ends the same projection, displacement and lighting math.
// Each instance is a triangle strip. The first five close the back and edges.
const vertex = `
  float u = floor(id*0.5)/p[4].z;
  float v = id - 2.0*floor(id*0.5);
  vec2 uv = vec2(u,(row-5.0+v)/p[4].w);
  vec3 world = vec3((u-0.5)*p[4].x,0.5-uv.y,p[4].y*0.5);
  vec3 n = p[2].xyz;
  if(row<5.0){
    uv=vec2(u,v);
    if(row<1.0){world.z=-world.z;world.y=0.5-v;n=vec3(0.0,0.0,-1.0);}
    else if(row<3.0){
      world.x=(row-1.5)*p[4].x;world.y=0.5-u;world.z=(v-0.5)*p[4].y;
      n=vec3(2.0*row-3.0,0.0,0.0);
    }else{
      world.y=row-3.5;world.z=(v-0.5)*p[4].y;
      n=vec3(0.0,2.0*row-7.0,0.0);
    }
  }else{
    float h=p[8].x;
    vec3 local=vec3(0.0,0.0,1.0);
    if(flag(4)){
      h=heightAt(uv);
      vec2 dx=vec2(p[5].x,0.0);
      vec2 dy=vec2(0.0,p[5].y);
      local=normalize(vec3((heightAt(uv-dx)-heightAt(uv+dx))*p[5].z,(heightAt(uv+dy)-heightAt(uv-dy))*p[5].z,1.0));
    }
    world.z+=(h-0.5)*p[5].z;
    n=vec3(dot(local,p[0].xyz),dot(local,p[1].xyz),dot(local,p[2].xyz));
  }
  vec3 delta=world-p[3].xyz;
  float depth=-dot(delta,p[2].xyz);
  vec4 clip=vec4(dot(delta,p[0].xyz)*p[0].w,dot(delta,p[1].xyz)*p[1].w,depth*1.00010001-0.010001,depth);
`
const fragment = `
  vec3 n=normalize(surface);
  vec3 key=normalize(vec3(-0.45,0.65,1.0));
  if(edge>0.5){
    if(dot(n,p[3].xyz-world)<0.0){discard;}
    float side=0.25+0.14*n.y+0.18*max(dot(key,n),0.0)+0.06*max(dot(n,normalize(vec3(2.0,0.5,2.0))),0.0);
    return vec4(vec3(side),1.0);
  }
  vec4 base=p[6];
  if(flag(1)){base=read0(uv);}
  if(flag(128)){return vec4(base.rgb*base.a,base.a);}
  if(flag(256)){
    vec3 tangent=p[7].xyz;
    if(flag(2)){tangent=read1(uv).xyz;}
    tangent=tangent*2.0-1.0;
    n=normalize(vec3(tangent.xy,max(0.05,tangent.z)));
  }
  float m=p[10].x;
  float e=p[11].x;
  float r=p[12].x;
  float s=0.0;
  if(flag(512)){
    vec4 channels=p[9];
    if(flag(8)){channels=read3(uv);}
    m=channels.x;e=channels.y;r=channels.z;
    if(flag(1024)&&channels.w>=m){s=channels.w;m=0.0;}
  }else{
    if(flag(16)){m=read4(uv).x;}
    if(flag(32)){e=read5(uv).x;}
    if(flag(64)){r=read6(uv).x;}
  }
  float diffuse=max(dot(n,key),0.0);
  float fill=max(dot(n,normalize(vec3(0.65,-0.35,0.75))),0.0);
  float sky=clamp(n.y*0.5+0.5,0.0,1.0);
  float wrap=max((dot(n,key)+0.45)/1.45,0.0);
  vec3 eye=normalize(p[3].xyz-world);
  float spec=pow(max(dot(n,normalize(key+eye)),0.0),128.0-120.0*r);
  float power=p[3].w;
  vec3 env=mix(vec3(0.34,0.30,0.27),mix(vec3(0.28,0.32,0.42),vec3(0.92,0.96,1.0),sky),sky);
  float fresnel=pow(1.0-clamp(dot(n,eye),0.0,1.0),5.0);
  vec3 lit=max(base.rgb,vec3(0.006))*(0.72+sky*0.12+fill*0.18+diffuse*0.62+wrap*(0.18+0.12*e+0.2*s))*power;
  lit+=env*spec*(0.16+(1.0-r)*0.18+m*0.42+fresnel*0.12)*power;
  lit+=base.rgb*e*(0.42+0.2*power);
  return vec4(lit*base.a,base.a);
`
const slots = [0, 1, 3, 4, 5, 6]
export function glMaterialShader(vs: boolean) {
  return (
    `#version 300 es
precision highp float;
layout(std140) uniform Params { vec4 p[13]; };
bool flag(int mask){return (int(p[5].w)&mask)!=0;}
${vs ? 'out' : 'in'} vec2 tex;
${vs ? 'out' : 'in'} vec3 pos;
${vs ? 'out' : 'in'} vec3 norm;
flat ${vs ? 'out' : 'in'} float sideFace;
` +
    (vs
      ? `
uniform sampler2D t2;
float heightAt(vec2 uv){return textureLod(t2,uv,0.0).r;}
void main(){
 float id=float(gl_VertexID);float row=float(gl_InstanceID);
 ${vertex}
 tex=uv;pos=world;norm=n;sideFace=float(row<5.0);
 clip.z=clip.z*2.0-clip.w;gl_Position=clip;
}`
      : `
${slots.map(i => `uniform sampler2D t${i}; vec4 read${i}(vec2 q){return texture(t${i},q);}`).join('\n')}
out vec4 result;
vec4 shade(vec2 uv,vec3 world,vec3 surface,float edge){${fragment}}
void main(){result=shade(tex,pos,norm,sideFace);}`)
  )
}

// The bodies above use only scalar and vector declarations and common intrinsics.
function wg(body: string) {
  return body
    .replace(/\b(float|vec[234]) (\w+)\s*=/g, 'var $2:$1=')
    .replace(/\bfloat\b/g, 'f32')
    .replace(/\b(vec[234])\b/g, '$1f')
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
fn heightAt(q:vec2f)->f32{return textureSampleLevel(t2,pixels,q,0.0).r;}
struct Out { @builtin(position) clip:vec4f, @location(0) uv:vec2f, @location(1) world:vec3f, @location(2) surface:vec3f, @location(3) @interpolate(flat) edge:f32 }
@vertex fn vertex(@builtin(vertex_index) i:u32,@builtin(instance_index) j:u32)->Out{
 let id=f32(i);let row=f32(j);
 ${wg(vertex)}
 return Out(clip,uv,world,n,select(0.0,1.0,row<5.0));
}
@fragment fn fragment(in:Out)->@location(0) vec4f{
 let uv=in.uv;let world=in.world;let surface=in.surface;let edge=in.edge;
 let gradientX=dpdx(uv);let gradientY=dpdy(uv);
 ${wg(fragment).replace(/(read[0-6])\(uv\)/g, '$1(uv,gradientX,gradientY)')}
}`
}
