/** Draws the link preview cards: the landing page's hero, a quieter one per docs page, guide and post, and a post's own cover. */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import satori from 'satori'
import sharp from 'sharp'

export const OG_SIZE = { width: 1200, height: 630 }

/** A docs page, guide, post or the download page; without it, this is the home card. */
export type OgCard =
  | { area: 'Docs' | 'Guides' | 'Blog' | 'Download'; section: string; title: string }
  | undefined

const INK = '#f5f5f6'
const MIST = '#a9c4c0'
const LEFT = 65

type Style = Record<string, string | number>
type Node = { type: string; props: Record<string, unknown> }
const box = (style: Style, ...children: (Node | string)[]): Node => ({
  type: 'div',
  props: { style: { display: 'flex', ...style }, children }
})
const picture = (src: string, width: number, height: number, style: Style = {}): Node => ({
  type: 'img',
  props: { src, width, height, style }
})

// Astro runs from the site's root in `dev` and `build`.
const file = (path: string) => readFile(join(process.cwd(), path))
const asPng = async (path: string, width: number) => {
  const { data, info } = await sharp(await file(path))
    .resize({ width })
    .png()
    .toBuffer({ resolveWithObject: true })
  return { src: `data:image/png;base64,${data.toString('base64')}`, width, height: info.height }
}

async function loadAssets() {
  const font = (weight: number) =>
    file(`node_modules/@fontsource/inter/files/inter-latin-${weight}-normal.woff`)
  const [medium, semibold, logo, homeMob, docsMob] = await Promise.all([
    font(500),
    font(600),
    asPng('public/pwa-192.png', 48),
    asPng('src/landing/images/lull.webp', 384),
    asPng('src/landing/images/lull.webp', 264)
  ])
  return { medium, semibold, logo, homeMob, docsMob }
}
let assets: ReturnType<typeof loadAssets> | undefined

export async function drawOgCard(card: OgCard): Promise<Buffer> {
  const { medium, semibold, logo, homeMob, docsMob } = await (assets ??= loadAssets())
  const mob = card ? docsMob : homeMob
  const water = card ? 144 : 216
  // The mob's lily pad, 43% of its width below its top, floats on the water.
  const mobTop = Math.round(OG_SIZE.height - water - mob.width * 0.43)
  const at = (style: Style, ...children: (Node | string)[]) =>
    box({ position: 'absolute', left: LEFT, ...style }, ...children)
  const headline = { color: INK, fontWeight: 600, letterSpacing: '-0.052em', lineHeight: 0.98 }

  const svg = await satori(
    box(
      { width: '100%', height: '100%', background: '#08090b', color: '#9a9ca5', fontSize: 30 },
      box({
        position: 'absolute',
        left: 0,
        bottom: 0,
        width: OG_SIZE.width,
        height: water,
        borderTop: '2px solid #4f8f86',
        backgroundImage: 'linear-gradient(#0e3437, #0a2024)'
      }),
      picture(mob.src, mob.width, mob.height, {
        position: 'absolute',
        top: mobTop,
        right: card ? 60 : 72
      }),
      at(
        { top: 55, alignItems: 'center', gap: 14, fontSize: 32, fontWeight: 600, color: INK },
        picture(logo.src, logo.width, logo.height),
        // The title of the download page already says "Download Salp".
        card && card.area !== 'Download' ? `Salp ${card.area}` : 'Salp'
      ),
      ...(card
        ? [
            at({ top: 168, fontSize: 32 }, card.section),
            at(
              {
                top: 220,
                width: 800,
                fontSize: card.title.length > 24 ? 72 : 88,
                textWrap: 'balance',
                ...headline
              },
              card.title
            ),
            at({ bottom: 52, color: MIST }, `salp.app/${card.area.toLowerCase()}`)
          ]
        : [
            at(
              { top: 116, flexDirection: 'column', fontSize: 92, ...headline },
              box({}, 'Turn ideas'),
              box({}, 'into add-ons,'),
              box({}, 'anywhere.')
            ),
            at(
              { bottom: 89, gap: 8, color: MIST },
              'The free studio for',
              box({ color: INK }, 'Minecraft Bedrock add-ons')
            )
          ])
    ) as unknown as Parameters<typeof satori>[0],
    {
      ...OG_SIZE,
      fonts: [
        { name: 'Inter', data: medium, weight: 500, style: 'normal' },
        { name: 'Inter', data: semibold, weight: 600, style: 'normal' }
      ]
    }
  )
  return sharp(Buffer.from(svg)).png().toBuffer()
}

/** A post's cover as its link preview, cut to the preview's shape. */
export async function drawOgCover(path: string): Promise<Buffer> {
  return sharp(await file(path))
    .resize(OG_SIZE)
    .png({ palette: true, quality: 95 })
    .toBuffer()
}
