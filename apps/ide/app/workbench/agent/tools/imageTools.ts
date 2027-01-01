import { projectPath } from '../projectPaths'
import type { AgentWorkspace } from '../changes/workspace'
import type { ToolResult } from '@salplabs/agent-host/toolBroker'

/** What ViewImage needs from the IDE: the editor's image codec and a canvas to resize with. */
export type AgentImageHost = {
  decode(path: string, bytes: Uint8Array): Promise<ImageData>
  /** Base64 PNG of the image drawn at width×height. */
  render(image: ImageData, width: number, height: number): Promise<string>
}

const IMAGE = /\.(?:png|tga|jpe?g|webp|gif)$/i
/** Longest side shown to the model; larger images are scaled down. */
const MAX_SIDE = 1024
/** Shortest readable side; pixel art below it is enlarged by a whole factor. */
const MIN_SIDE = 256
const MAX_CHARS = 700_000

export function isImagePath(path: string): boolean {
  return IMAGE.test(path)
}

/** Fit inside MAX_SIDE; enlarge tiny images by an integer factor so pixels stay square. */
export function imageViewSize(
  width: number,
  height: number,
  maxSide = MAX_SIDE
): { width: number; height: number } {
  const longest = Math.max(width, height)
  const scale =
    longest > maxSide ? maxSide / longest : longest < MIN_SIDE ? Math.floor(MIN_SIDE / longest) : 1
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale))
  }
}

export async function viewImage(
  workspace: AgentWorkspace,
  input: Record<string, unknown>
): Promise<ToolResult> {
  const host = await workspace.images?.()
  if (!host) return { ok: false, output: 'Image viewing is not available in this IDE.' }
  const path = typeof input.path === 'string' ? projectPath(input.path) : null
  if (!path) return { ok: false, output: 'path must be a project-relative image file.' }
  if (!isImagePath(path))
    return { ok: false, output: `${path} is not a PNG, TGA, JPEG, WebP or GIF image.` }
  const bytes = await workspace.readBytes?.(path)
  if (!bytes)
    return {
      ok: false,
      output: `Image not found: ${path}`,
      data: { version: 1, error: { code: 'FILE_NOT_FOUND', details: path } }
    }
  const image = await host.decode(path, bytes)
  // Photos compress worse than pixel art: halve until the PNG fits the result budget.
  for (let maxSide = MAX_SIDE; maxSide >= 128; maxSide = Math.floor(maxSide / 2)) {
    const size = imageViewSize(image.width, image.height, maxSide)
    const data = await host.render(image, size.width, size.height)
    if (data.length > MAX_CHARS) continue
    const shown =
      size.width === image.width ? 'shown at full size' : `shown at ${size.width}×${size.height}`
    return {
      ok: true,
      output: `${path}: ${image.width}×${image.height} px, ${shown}.`,
      images: [{ mimeType: 'image/png', data }]
    }
  }
  return { ok: false, output: `${path} is too large to show within the result budget.` }
}
