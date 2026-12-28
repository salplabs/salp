import { createContext } from '@solidjs/signals'

/**
 * Resolve a Bedrock texture reference (`textures/blocks/stone`) to an image
 * URL, or null when the project has no such texture.
 */
export type TexturePreviewResolver = (texture: string) => Promise<string | null>

/** Injection key only — keeps the hover out of the IDE shell graph. */
export const TexturePreviewKey = createContext<TexturePreviewResolver | null>(
  null,
  'salp-texture-preview'
)
