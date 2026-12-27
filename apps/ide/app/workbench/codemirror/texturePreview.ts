import type { Extension } from '@codemirror/state'
import {
  decorateDocumentation,
  hoverSections,
  LSPPlugin,
  type HoverSection
} from '@salpland/codemirror-lsp'
import { documentCardTexture, documentCardTheme } from '@salpland/ui/document-card'
import { hoverTooltip, type EditorView } from '@codemirror/view'
import { TexturePreviewKey, type TexturePreviewResolver } from './texturePreviewKey'

export { TexturePreviewKey, type TexturePreviewResolver }

/** The JSON string under `pos` on its line, when it looks like a texture path. */
export function textureReferenceAt(
  line: string,
  column: number
): { value: string; from: number; to: number } | null {
  let start = column
  while (start > 0 && line[start - 1] !== '"') start--
  let end = column
  while (end < line.length && line[end] !== '"') end++
  if (start === 0 || end >= line.length) return null
  const value = line.slice(start, end)
  if (!/^textures\/[\w./-]+$/i.test(value)) return null
  return { value, from: start, to: end }
}

/** The image on a checkerboard, ready to sit under a card's kicker. */
function createTextureFrame(
  path: string,
  url: string
): { frame: HTMLElement; image: HTMLImageElement } {
  const frame = document.createElement('div')
  frame.className = documentCardTexture.frame
  const image = frame.appendChild(document.createElement('img'))
  image.className = documentCardTexture.image
  image.src = url
  image.alt = path
  image.draggable = false
  return { frame, image }
}

/** Resolve the intrinsic size before the card shows so it never reflows. */
async function textureSize(image: HTMLImageElement): Promise<string | null> {
  await image.decode?.().catch(() => undefined)
  return image.naturalWidth ? `${image.naturalWidth} × ${image.naturalHeight} px` : null
}

/** Card text for a texture hover, in the same shape the language server sends. */
export function textureCardMarkdown(path: string, size: string | null): string {
  const name = path.slice(path.lastIndexOf('/') + 1)
  return `### Texture\n\n**\`${name}\`**\n\n> \`${path}\`${size ? `\n\n*${size}*` : ''}`
}

/**
 * Card shown for a texture hover. It builds the same Markdown-shaped structure
 * as language-server cards (kicker, title, location, meta line) and styles it
 * with the shared document-card theme from the component library.
 */
export function createTexturePreviewCard(path: string, url: string): HTMLElement {
  const card = document.createElement('div')
  card.className = 'cm-lsp-documentation cm-salp-texture-preview'

  const kicker = card.appendChild(document.createElement('h3'))
  kicker.textContent = 'Texture'

  const { frame, image } = createTextureFrame(path, url)
  card.appendChild(frame)

  const title = card
    .appendChild(document.createElement('p'))
    .appendChild(document.createElement('strong'))
  title.appendChild(document.createElement('code')).textContent = path.slice(
    path.lastIndexOf('/') + 1
  )

  const location = card.appendChild(document.createElement('blockquote'))
  location
    .appendChild(document.createElement('p'))
    .appendChild(document.createElement('code')).textContent = path

  const meta = card
    .appendChild(document.createElement('p'))
    .appendChild(document.createElement('em'))
  const showSize = () => {
    if (image.naturalWidth) meta.textContent = `${image.naturalWidth} × ${image.naturalHeight} px`
  }
  image.addEventListener('load', showSize)
  if (image.complete) showSize()

  // The kicker must stay first for the card to be recognised, so decorate after the frame is placed.
  card.insertBefore(kicker, card.firstChild)
  decorateDocumentation(card, documentCardTheme)
  return card
}

/**
 * Hover over a texture path in JSON to see the image it points to. With the
 * language server attached the image joins its hover card (or forms the card
 * when the server has nothing to say); without it a standalone card is shown.
 */
export function texturePreviewHover(resolve: TexturePreviewResolver): Extension {
  async function lookup(view: EditorView, pos: number) {
    const line = view.state.doc.lineAt(pos)
    const reference = textureReferenceAt(line.text, pos - line.from)
    if (!reference) return null
    const url = await resolve(reference.value).catch(() => null)
    return url
      ? { reference, url, from: line.from + reference.from, to: line.from + reference.to }
      : null
  }
  return [
    hoverSections.of(async (view, pos): Promise<HoverSection | null> => {
      const found = await lookup(view, pos)
      if (!found) return null
      const { frame, image } = createTextureFrame(found.reference.value, found.url)
      return {
        from: found.from,
        to: found.to,
        markdown: textureCardMarkdown(found.reference.value, await textureSize(image)),
        media: frame
      }
    }),
    hoverTooltip(
      async (view: EditorView, pos: number) => {
        if (LSPPlugin.get(view)) return null
        const found = await lookup(view, pos)
        if (!found) return null
        return {
          pos: found.from,
          end: found.to,
          above: true,
          create: () => ({ dom: createTexturePreviewCard(found.reference.value, found.url) })
        }
      },
      { hoverTime: 350 }
    )
  ]
}
