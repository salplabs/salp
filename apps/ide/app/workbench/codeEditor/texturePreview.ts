import type { HoverSection } from '@salpland/lsp-client'
import { documentCardTexture } from '@salpland/ui/document-card'
import type { TexturePreviewResolver } from './texturePreviewKey'
import type { EditorFeature } from './types'

/** Longer lines are generated, and not worth reading for a preview. */
const LONGEST_LINE = 10_000

/** The JSON string at a column of a line, if it looks like the path of a texture. */
export function textureReferenceAt(
  line: string,
  column: number
): { value: string; from: number; to: number } | null {
  const from = column ? line.lastIndexOf('"', column - 1) + 1 : 0
  const to = line.indexOf('"', column)
  if (!from || to < 0) return null
  const value = line.slice(from, to)
  return /^textures\/[\w./-]+$/i.test(value) ? { value, from, to } : null
}

/** What a hover says about a texture, in the same form that the language server uses. */
export function textureCardMarkdown(path: string, size: string | null): string {
  const name = path.slice(path.lastIndexOf('/') + 1)
  return `### Texture\n\n**\`${name}\`**\n\n> \`${path}\`${size ? `\n\n*${size}*` : ''}`
}

/** Shows the image that a texture path in JSON points to. */
export const texturePreview =
  (resolve: TexturePreviewResolver): EditorFeature =>
  ({ model, hovers }) => {
    const explain = async (position: number): Promise<HoverSection | null> => {
      const { text } = model
      const { from, to } = text.line(text.lineAt(position))
      if (to - from > LONGEST_LINE) return null
      const reference = textureReferenceAt(text.slice(from, to), position - from)
      const url = reference && (await resolve(reference.value).catch(() => null))
      if (!reference || !url) return null
      const media = document.createElement('div')
      media.className = documentCardTexture.frame
      const image = document.createElement('img')
      image.className = documentCardTexture.image
      image.src = url
      image.alt = reference.value
      image.draggable = false
      media.append(image)
      // With its size known, the card does not change once it is shown.
      await image.decode?.().catch(() => undefined)
      const { naturalWidth: width, naturalHeight: height } = image
      return {
        from: from + reference.from,
        to: from + reference.to,
        markdown: textureCardMarkdown(reference.value, width ? `${width} × ${height} px` : null),
        media
      }
    }
    hovers.add(explain)
    return () => hovers.delete(explain)
  }
