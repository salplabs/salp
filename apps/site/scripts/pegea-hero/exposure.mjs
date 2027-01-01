// Half-float intermediates keep the light from overlapping bodies above white.
export function target(gl, width, height, depth = false) {
  const texture = gl.createTexture()
  gl.bindTexture(gl.TEXTURE_2D, texture)
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA16F, width, height)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  for (const axis of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T])
    gl.texParameteri(gl.TEXTURE_2D, axis, gl.CLAMP_TO_EDGE)
  const framebuffer = gl.createFramebuffer()
  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0)
  if (depth) {
    gl.bindRenderbuffer(gl.RENDERBUFFER, gl.createRenderbuffer())
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, width, height)
    gl.framebufferRenderbuffer(
      gl.FRAMEBUFFER,
      gl.DEPTH_ATTACHMENT,
      gl.RENDERBUFFER,
      gl.getParameter(gl.RENDERBUFFER_BINDING)
    )
  }
  gl.viewport(0, 0, width, height)
  return { texture, framebuffer, width, height }
}

/** `grain` hides the bands of smooth gradients. */
export function expose(gl, scene, draw, grain = 0) {
  gl.disable(gl.DEPTH_TEST)
  gl.disable(gl.BLEND)
  gl.disable(gl.CULL_FACE)
  function filter(out, inputs, shader, uniforms = {}) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, out.framebuffer)
    gl.viewport(0, 0, out.width, out.height)
    draw(
      {
        vertexShader:
          'varying vec2 uv;void main(){uv=position.xy*.5+.5;gl_Position=vec4(position.xy,0.,1.);}',
        fragmentShader: `varying vec2 uv;
   ${Object.keys(uniforms)
     .map(key => 'uniform float ' + key + ';')
     .join('')}
   ${inputs.map((_, i) => 'uniform sampler2D t' + i + ';').join('')}
   void main(){${shader}}`
      },
      { vertices: [-1, 3, 0, -1, -1, 0, 3, -1, 0] },
      inputs,
      uniforms
    )
  }
  let w = scene.width / 2,
    h = scene.height / 2
  let current = target(gl, w, h)
  filter(
    current,
    [scene],
    `vec4 c=clamp(texture2D(t0,uv),0.,65504.);
 gl_FragColor=c*smoothstep(.5,.51,dot(c.rgb,vec3(.2126,.7152,.0722)));`
  )
  const levels = []
  for (const radius of [6, 10, 14, 18, 22]) {
    const sigma = radius / 3
    const weight = i =>
      i >= radius ? 0 : (0.39894 * Math.exp((-0.5 * i * i) / (sigma * sigma))) / sigma
    // A bilinear tap samples the weighted mean of two adjacent texels.
    for (const direction of [`vec2(${1 / w},0.)`, `vec2(0.,${1 / h})`]) {
      let source = `vec3 sum=texture2D(t0,uv).rgb*${weight(0)};vec2 d;`
      for (let i = 1; i < radius; i += 2) {
        const total = weight(i) + weight(i + 1)
        source += `d=${direction}*${(i + weight(i + 1) / total).toFixed(12)};
     sum+=(texture2D(t0,uv+d).rgb+texture2D(t0,uv-d).rgb)*${total};`
      }
      const next = target(gl, w, h)
      filter(next, [current], source + 'gl_FragColor=vec4(sum,1.);')
      current = next
    }
    levels.push(current)
    w = Math.round(w / 2)
    h = Math.round(h / 2)
  }
  const halo = target(gl, levels[0].width, levels[0].height)
  filter(
    halo,
    levels,
    'gl_FragColor=vec4(3.*strength*(' +
      levels.map((_, i) => `mix(f${i},1.2-f${i},radius)*texture2D(t${i},uv).rgb`).join('+') +
      '),1.);',
    { strength: 0.2, radius: 0.7, f0: 1, f1: 0.8, f2: 0.6, f3: 0.4, f4: 0.2 }
  )
  gl.enable(gl.BLEND)
  gl.blendFunc(gl.ONE, gl.ONE)
  filter(scene, [halo], 'gl_FragColor=texture2D(t0,uv);')
  gl.disable(gl.BLEND)
  // ACES fitted curve (Stephen Hill), followed by the sRGB transfer.
  filter(
    { width: scene.width, height: scene.height, framebuffer: null },
    [scene],
    `
 vec3 v=mat3(.59719,.076,.02840,.35458,.90834,.13383,.04823,.01566,.83777)
  *(texture2D(t0,uv).rgb*(exposure/.6));
 vec3 fit=(v*(v+.0245786)-.000090537)/(v*(.983729*v+.432951)+.238081);
 vec3 c=clamp(mat3(1.60475,-.10208,-.00327,-.53108,1.10813,-.07276,-.07367,-.00605,1.07602)*fit,0.,1.);
 gl_FragColor=vec4(mix(pow(c,vec3(.41666))*1.055-.055,c*12.92,vec3(lessThanEqual(c,vec3(.0031308))))
  +(fract(sin(dot(gl_FragCoord.xy,vec2(12.9898,78.233)))*43758.5453)-.5)*grain,1.);`,
    { exposure: 1.05, grain }
  )
}
