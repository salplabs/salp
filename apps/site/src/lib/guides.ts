import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ImageMetadata } from 'astro'

const ROOT = join(process.cwd(), 'content/guides')
const images = import.meta.glob<ImageMetadata>('/content/guides/**/*.{png,webp}', {
  eager: true,
  import: 'default'
})

export const GUIDES_PAGE = {
  headline: 'Guides to making Bedrock add-ons',
  description:
    'Step-by-step guides for Minecraft Bedrock, with live examples and packs you can take apart.'
}
export const guidePath = (id: string) => `/guides/${id}`

/** A text file from the guides' folder, such as `custom-mob/pack/BP/manifest.json`. */
export const guideFile = (file: string) => readFileSync(join(ROOT, file), 'utf8')

export function guideImage(file: string): ImageMetadata {
  const image = images[`/content/guides/${file}`]
  if (!image) throw new Error(`content/guides/${file} is missing`)
  return image
}
