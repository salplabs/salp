import { Color, DoubleSide, Mesh, PlaneGeometry, ShaderMaterial } from 'three'

export type Ground = Mesh<PlaneGeometry, ShaderMaterial>

/**
 * A ground whose lines fade out, with a soft shadow below the model. It is a
 * surface, not lines: software renderers drop lines that pass the camera.
 */
export function createGround(options: {
  /** Size of a block. */
  cell: number
  /** Where the lines are gone. */
  reach: number
  /** Radius of the shadow, or 0. */
  shadow: number
  dark: boolean
}): Ground {
  const ground: Ground = new Mesh(
    new PlaneGeometry(options.reach * 2, options.reach * 2).rotateX(-Math.PI / 2),
    new ShaderMaterial({
      transparent: true,
      depthWrite: false,
      side: DoubleSide,
      uniforms: {
        cell: { value: options.cell },
        reach: { value: options.reach },
        shadow: { value: options.shadow },
        line: { value: new Color(options.dark ? 0xffffff : 0x000000) },
        strength: { value: options.dark ? 0.2 : 0.22 },
        shade: { value: options.dark ? 0.5 : 0.2 }
      },
      vertexShader: `
        varying vec2 place;
        void main() {
          place = position.xz;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: `
        varying vec2 place;
        uniform float cell, reach, shadow, strength, shade;
        uniform vec3 line;
        void main() {
          // Lines run around blocks, whose middle is the origin.
          vec2 at = place / cell + 0.5;
          vec2 width = fwidth(at);
          vec2 lines = 1.0 - smoothstep(vec2(0.0), width * 1.4, abs(fract(at - 0.5) - 0.5));
          float far = length(place) / reach;
          float grid = max(lines.x, lines.y) * strength * pow(max(0.0, 1.0 - far), 1.6);
          float dark = shadow > 0.0 ? shade * pow(max(0.0, 1.0 - length(place) / shadow), 1.5) : 0.0;
          float alpha = grid + dark * (1.0 - grid);
          if (alpha < 0.002) discard;
          gl_FragColor = vec4(line * grid / alpha, alpha);
        }`
    })
  )
  // Below feet that stand on it.
  ground.position.y = -0.002 * options.cell
  ground.renderOrder = -2
  ground.raycast = () => {}
  return ground
}
