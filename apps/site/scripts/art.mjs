/** What the scripts that draw Salp's pictures share: its colors, its type and its icon. */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'

export const site = fileURLToPath(new URL('../', import.meta.url))

export const INK = '#f5f5f6'
export const ORANGE = '#ff9a2e'
export const NIGHT = '#08090b'

export const fonts = await Promise.all(
  [500, 600].map(async weight => ({
    name: 'Inter',
    data: await readFile(
      `${site}node_modules/@fontsource/inter/files/inter-latin-${weight}-normal.woff`
    ),
    weight,
    style: 'normal'
  }))
)

export const box = (style, ...children) => ({
  type: 'div',
  props: { style: { display: 'flex', ...style }, children }
})
export const at = (left, top, style, ...children) =>
  box({ position: 'absolute', left, top, ...style }, ...children)

/** The app's icon. */
export const logo = async size => {
  const icon = await sharp(`${site}public/pwa-512.png`)
    .resize(size * 2)
    .png({ palette: true })
    .toBuffer()
  return {
    type: 'img',
    props: {
      src: `data:image/png;base64,${icon.toString('base64')}`,
      width: size,
      height: size
    }
  }
}

/** The Lull's pad and flower, which float on the water. Its grey stem and its body stay below. */
export const lilyPad = async width => {
  const { data, info } = await sharp(`${site}src/landing/images/lull.webp`)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  for (let index = 0; index < data.length; index += 4) {
    const y = Math.floor(index / 4 / info.width)
    const color = [data[index], data[index + 1], data[index + 2]]
    const most = Math.max(...color)
    const grey = (most - Math.min(...color)) / most < 0.33
    if (y > 272 || (y > 236 && grey)) data[index + 3] = 0
  }
  return sharp(data, { raw: info }).resize({ width }).png().toBuffer()
}
