import {
  Color,
  DoubleSide,
  FrontSide,
  NormalBlending,
  ShaderMaterial,
  Texture,
  Vector4
} from 'three'
import { RIG_HIDE_VERTEX, RIG_PARS_VERTEX, createRigUniforms } from './three/rig'

/**
 * Blockbench-style entity texture shaders (simplified from
 * js/shaders/texture.vert.glsl + texture.frag.glsl).
 * Lighting is computed in the vertex shader; scene AmbientLight is ignored.
 * Vertices are posed rigidly by their bone (see `three/rig.ts`).
 */
const VERTEX_SHADER = /* glsl */ `
#include <common>
${RIG_PARS_VERTEX}

uniform bool SHADE;
// \`uv_anim\`: offset (xy) and scale (zw) in texture units, V down.
uniform vec4 UVANIM;

varying vec2 vUv;
varying float light;

float AMBIENT = 0.5;
float XFAC = -0.15;
float ZFAC = 0.05;

void main() {
	mat4 rigMatrix = rigBoneMatrix(int(rigBone));
	vec3 objectNormal = mat3(rigMatrix) * normal;
	vec3 transformed = (rigMatrix * vec4(position, 1.0)).xyz;

	if (SHADE) {
		vec3 N = normalize(vec3(modelMatrix * vec4(objectNormal, 0.0)));

		float yLight = (1.0 + N.y) * 0.5;
		light = yLight * (1.0 - AMBIENT) + N.x * N.x * XFAC + N.z * N.z * ZFAC + AMBIENT;
	} else {
		light = 1.0;
	}

	vUv = vec2(uv.x * UVANIM.z + UVANIM.x, 1.0 - ((1.0 - uv.y) * UVANIM.w + UVANIM.y));
	gl_Position = projectionMatrix * modelViewMatrix * vec4(transformed, 1.0);
${RIG_HIDE_VERTEX}
}
`

const FRAGMENT_SHADER = /* glsl */ `
#ifdef GL_ES
precision highp float;
#endif

uniform sampler2D map;
// Render controller texture layers drawn over the base, bottom first.
uniform sampler2D layer1;
uniform sampler2D layer2;
uniform sampler2D layer3;
uniform int LAYERCOUNT;
uniform bool EMISSIVE;
uniform bool ALPHABLEND;
uniform vec3 LIGHTCOLOR;
uniform vec3 TINTCOLOR;
uniform bool TINTNORMAL;
uniform bool TINTCOLORABLE;
uniform vec4 ENTITYCOLOR;
uniform vec4 ENTITYOVERLAY;
uniform bool COLORMASK;
uniform bool GLINT;
uniform bool UVANIMATED;
uniform float TIME;

varying vec2 vUv;
varying float light;

void main(void) {
	// Animated UVs scroll past the edge; they wrap like a repeating texture.
	vec2 uv = UVANIMATED ? fract(vUv) : vUv;
	vec4 color = texture2D(map, uv);
	if (LAYERCOUNT > 0) {
		vec4 layer = texture2D(layer1, uv);
		color = vec4(mix(color.rgb, layer.rgb, layer.a), max(color.a, layer.a));
	}
	if (LAYERCOUNT > 1) {
		vec4 layer = texture2D(layer2, uv);
		color = vec4(mix(color.rgb, layer.rgb, layer.a), max(color.a, layer.a));
	}
	if (LAYERCOUNT > 2) {
		vec4 layer = texture2D(layer3, uv);
		color = vec4(mix(color.rgb, layer.rgb, layer.a), max(color.a, layer.a));
	}

	// A colour mask's alpha marks where \`color\` dyes (leather, collars); every texel draws.
	float dyeMask = COLORMASK ? color.a : 1.0;
	if (COLORMASK) color.a = 1.0;
	if (color.a < 0.01) discard;

	if (EMISSIVE == false) {
		vec4 lit_color = vec4(color.rgb * light, color.a);
		gl_FragColor = lit_color;
		gl_FragColor.r = gl_FragColor.r * LIGHTCOLOR.r;
		gl_FragColor.g = gl_FragColor.g * LIGHTCOLOR.g;
		gl_FragColor.b = gl_FragColor.b * LIGHTCOLOR.b;
	} else {
		float light_r = (light * LIGHTCOLOR.r) + (1.0 - light * LIGHTCOLOR.r) * (1.0 - color.a);
		float light_g = (light * LIGHTCOLOR.g) + (1.0 - light * LIGHTCOLOR.g) * (1.0 - color.a);
		float light_b = (light * LIGHTCOLOR.b) + (1.0 - light * LIGHTCOLOR.b) * (1.0 - color.a);
		gl_FragColor = vec4(color.r * light_r, color.g * light_g, color.b * light_b, 1.0);
	}

	bool colorableLayer = color.a < 0.999;
	bool tintLayer = colorableLayer ? TINTCOLORABLE : TINTNORMAL;
	float tintMask = colorableLayer ? color.a : 1.0;
	gl_FragColor.rgb = gl_FragColor.rgb * mix(vec3(1.0), TINTCOLOR, tintLayer ? tintMask : 0.0);
	// Render controller tints: \`color\` multiplies, the overlay (hurt, fire,
	// \`overlay_color\`) mixes over by its alpha.
	vec3 dyed = mix(gl_FragColor.rgb, gl_FragColor.rgb * ENTITYCOLOR.rgb, dyeMask);
	gl_FragColor.rgb = mix(dyed, ENTITYOVERLAY.rgb, ENTITYOVERLAY.a);
	if (GLINT) {
		// Enchantment glint: two purple bands sliding across the texture.
		float band = sin((vUv.x + vUv.y) * 18.0 - TIME * 2.6) * 0.5 + 0.5;
		float cross = sin((vUv.x - vUv.y * 0.6) * 11.0 + TIME * 1.7) * 0.5 + 0.5;
		gl_FragColor.rgb += vec3(0.5, 0.25, 0.8) * (pow(band, 6.0) + pow(cross, 8.0)) * 0.45;
	}

	// Cutout path: surviving texels are fully opaque.
	if (!ALPHABLEND) {
		gl_FragColor.a = 1.0;
	}
}
`

export type EntityTextureBlendMode = 'cutout' | 'blend'

export type EntityTextureTintLayers = {
  normal: boolean
  colorable: boolean
}

export type EntityTextureMaterialOptions = {
  emissive?: boolean
  /** Back faces draw too (most entity materials disable culling). Default true. */
  doubleSided?: boolean
  /** Texture alpha masks where the render controller `color` dyes. */
  colorMask?: boolean
  /** The enchantment glint sweeps over the texture. */
  glint?: boolean
  /** Every side draws at the same brightness (a block's `face_dimming: false`). */
  unshaded?: boolean
}

/** Seconds every glint sweeps by; one clock so enchanted parts move together. */
const ENTITY_TIME = { value: 0 }

/** Advance the clock glint and other animated material effects read. */
export function advanceEntityMaterialTime(deltaSeconds: number) {
  ENTITY_TIME.value = (ENTITY_TIME.value + deltaSeconds) % 3600
}

export type EntityTextureMaterial = ShaderMaterial & {
  map: Texture | null
  userData: { entityBlendMode: EntityTextureBlendMode; entityEmissive?: boolean }
}

export function createEntityTextureMaterial(
  texture: Texture,
  mode: EntityTextureBlendMode = 'cutout',
  options: EntityTextureMaterialOptions = {}
): EntityTextureMaterial {
  const blend = mode === 'blend'
  const material = new ShaderMaterial({
    uniforms: {
      ...createRigUniforms(),
      map: { value: texture },
      layer1: { value: texture },
      layer2: { value: texture },
      layer3: { value: texture },
      LAYERCOUNT: { value: 0 },
      SHADE: { value: options.unshaded !== true },
      LIGHTCOLOR: { value: new Color(1, 1, 1) },
      TINTCOLOR: { value: new Color(1, 1, 1) },
      TINTNORMAL: { value: false },
      TINTCOLORABLE: { value: false },
      ENTITYCOLOR: { value: new Vector4(1, 1, 1, 1) },
      ENTITYOVERLAY: { value: new Vector4(0, 0, 0, 0) },
      EMISSIVE: { value: options.emissive === true },
      ALPHABLEND: { value: blend },
      COLORMASK: { value: options.colorMask === true },
      GLINT: { value: options.glint === true },
      UVANIM: { value: new Vector4(0, 0, 1, 1) },
      UVANIMATED: { value: false },
      TIME: ENTITY_TIME
    },
    vertexShader: VERTEX_SHADER,
    fragmentShader: FRAGMENT_SHADER,
    blending: NormalBlending,
    side: options.doubleSided === false ? FrontSide : DoubleSide,
    transparent: blend,
    depthWrite: !blend
  }) as EntityTextureMaterial

  material.map = texture
  material.userData.entityBlendMode = mode
  material.userData.entityEmissive = options.emissive === true
  material.userData.unshaded = options.unshaded === true
  return material
}

/** Scroll and scale the texture as `uv_anim` does (`[offsetU, offsetV, scaleU, scaleV]`); null resets. */
export function setEntityTextureUvAnim(
  material: EntityTextureMaterial,
  anim: readonly [number, number, number, number] | null
) {
  ;(material.uniforms.UVANIM!.value as Vector4).set(...(anim ?? [0, 0, 1, 1]))
  material.uniforms.UVANIMATED!.value = anim !== null
}

/** Draw `material` with an entity material's traits (none resets them). */
export function setEntityTextureTraits(
  material: EntityTextureMaterial,
  options: EntityTextureMaterialOptions = {}
) {
  material.uniforms.EMISSIVE!.value = options.emissive === true
  material.uniforms.COLORMASK!.value = options.colorMask === true
  material.uniforms.GLINT!.value = options.glint === true
  material.userData.entityEmissive = options.emissive === true
  const side = options.doubleSided === false ? FrontSide : DoubleSide
  if (material.side !== side) {
    material.side = side
    material.needsUpdate = true
  }
}

export function setEntityTextureTint(
  material: EntityTextureMaterial,
  color: readonly [number, number, number] | null,
  layers: EntityTextureTintLayers = { normal: true, colorable: true }
) {
  material.uniforms.TINTCOLOR!.value = new Color(color?.[0] ?? 1, color?.[1] ?? 1, color?.[2] ?? 1)
  material.uniforms.TINTNORMAL!.value = Boolean(color) && layers.normal
  material.uniforms.TINTCOLORABLE!.value = Boolean(color) && layers.colorable
}

export function setEntityTextureMap(material: EntityTextureMaterial, texture: Texture) {
  material.map = texture
  material.uniforms.map!.value = texture
  material.needsUpdate = true
}

/**
 * A render controller's tints: `color` multiplies the drawn colour, `overlay`
 * mixes over it by its alpha. Null resets each.
 */
export function setEntityTextureTints(
  material: EntityTextureMaterial,
  color: readonly [number, number, number, number] | null,
  overlay: readonly [number, number, number, number] | null
) {
  ;(material.uniforms.ENTITYCOLOR!.value as Vector4).set(...(color ?? [1, 1, 1, 1]))
  ;(material.uniforms.ENTITYOVERLAY!.value as Vector4).set(...(overlay ?? [0, 0, 0, 0]))
}

/** Light the material as a render controller asks; null lights it as usual. */
export function setEntityTextureLighting(
  material: EntityTextureMaterial,
  lighting: { ignore: boolean; multiplier: number } | null
) {
  material.uniforms.SHADE!.value = !lighting?.ignore && !material.userData.unshaded
  ;(material.uniforms.LIGHTCOLOR!.value as Color).setScalar(
    lighting && !lighting.ignore ? lighting.multiplier : 1
  )
}

/** Most layers drawn over the base texture. */
const MAX_TEXTURE_LAYERS = 3

/**
 * Draw `layers` over the base texture, bottom first, each mixed in by its own
 * alpha (a villager's biome, profession and level overlays). Extra layers
 * beyond {@link MAX_TEXTURE_LAYERS} are left out.
 */
export function setEntityTextureLayers(
  material: EntityTextureMaterial,
  layers: readonly Texture[]
) {
  const base = material.uniforms.map!.value as Texture
  const drawn = layers.slice(0, MAX_TEXTURE_LAYERS)
  for (let index = 0; index < MAX_TEXTURE_LAYERS; index++)
    material.uniforms[`layer${index + 1}`]!.value = drawn[index] ?? base
  material.uniforms.LAYERCOUNT!.value = drawn.length
}
