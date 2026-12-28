import { For, createMemo } from 'solid-js'
import { classes } from './classes'

export type MinecraftFormatCode = {
  code: string
  label: string
  kind: 'color' | 'style' | 'reset'
  color?: string
}

/** Bedrock formatting codes, including the material colors that replace Java's §m and §n styles. */
export const MINECRAFT_FORMAT_CODES: readonly MinecraftFormatCode[] = [
  { code: '0', label: 'Black', kind: 'color', color: '#000000' },
  { code: '1', label: 'Dark blue', kind: 'color', color: '#0000aa' },
  { code: '2', label: 'Dark green', kind: 'color', color: '#00aa00' },
  { code: '3', label: 'Dark aqua', kind: 'color', color: '#00aaaa' },
  { code: '4', label: 'Dark red', kind: 'color', color: '#aa0000' },
  { code: '5', label: 'Dark purple', kind: 'color', color: '#aa00aa' },
  { code: '6', label: 'Gold', kind: 'color', color: '#ffaa00' },
  { code: '7', label: 'Gray', kind: 'color', color: '#c6c6c6' },
  { code: '8', label: 'Dark gray', kind: 'color', color: '#555555' },
  { code: '9', label: 'Blue', kind: 'color', color: '#5555ff' },
  { code: 'a', label: 'Green', kind: 'color', color: '#55ff55' },
  { code: 'b', label: 'Aqua', kind: 'color', color: '#55ffff' },
  { code: 'c', label: 'Red', kind: 'color', color: '#ff5555' },
  { code: 'd', label: 'Light purple', kind: 'color', color: '#ff55ff' },
  { code: 'e', label: 'Yellow', kind: 'color', color: '#ffff55' },
  { code: 'f', label: 'White', kind: 'color', color: '#ffffff' },
  { code: 'g', label: 'Minecoin gold', kind: 'color', color: '#ddd605' },
  { code: 'h', label: 'Quartz', kind: 'color', color: '#e3d4d1' },
  { code: 'i', label: 'Iron', kind: 'color', color: '#cecaca' },
  { code: 'j', label: 'Netherite', kind: 'color', color: '#443a3b' },
  { code: 'm', label: 'Redstone', kind: 'color', color: '#971607' },
  { code: 'n', label: 'Copper', kind: 'color', color: '#b4684d' },
  { code: 'p', label: 'Gold material', kind: 'color', color: '#deb12d' },
  { code: 'q', label: 'Emerald', kind: 'color', color: '#47a036' },
  { code: 's', label: 'Diamond', kind: 'color', color: '#2cbaa8' },
  { code: 't', label: 'Lapis', kind: 'color', color: '#21497b' },
  { code: 'u', label: 'Amethyst', kind: 'color', color: '#9a5cc6' },
  { code: 'v', label: 'Resin', kind: 'color', color: '#eb7114' },
  { code: 'l', label: 'Bold', kind: 'style' },
  { code: 'o', label: 'Italic', kind: 'style' },
  { code: 'k', label: 'Obfuscated', kind: 'style' },
  { code: 'r', label: 'Reset', kind: 'reset' }
]

const CODES = new Map(MINECRAFT_FORMAT_CODES.map(entry => [entry.code, entry]))

export type MinecraftTextRun = {
  text: string
  color?: string
  bold?: boolean
  italic?: boolean
  obfuscated?: boolean
}

/** Split `§`-formatted text into styled runs. Unknown codes are dropped, as in game. */
export function parseMinecraftText(text: string): MinecraftTextRun[] {
  const runs: MinecraftTextRun[] = []
  let style: Omit<MinecraftTextRun, 'text'> = {}
  let buffer = ''
  const flush = () => {
    if (buffer) runs.push({ text: buffer, ...style })
    buffer = ''
  }
  for (let index = 0; index < text.length; index++) {
    const character = text[index]!
    if (character !== '§' || index === text.length - 1) {
      buffer += character
      continue
    }
    const entry = CODES.get(text[index + 1]!.toLowerCase())
    index++
    if (!entry) continue
    flush()
    if (entry.kind === 'reset') style = {}
    else if (entry.kind === 'color') style = { color: entry.color }
    else
      style = {
        ...style,
        [entry.code === 'l' ? 'bold' : entry.code === 'o' ? 'italic' : 'obfuscated']: true
      }
  }
  flush()
  return runs
}

export function stripMinecraftFormatting(text: string): string {
  return parseMinecraftText(text)
    .map(run => run.text)
    .join('')
}

/** Renders Bedrock `§` formatting codes. `base` is the color used before any color code. */
export function MinecraftText(props: { text: string; class?: string; base?: string }) {
  const runs = createMemo(() => parseMinecraftText(props.text))
  return (
    <span
      data-slot="minecraft-text"
      class={props.class}
      style={props.base ? { color: props.base } : undefined}
    >
      <For each={runs()} keyed={false}>
        {run => (
          <span
            class={classes(
              run().bold && 'font-bold',
              run().italic && 'italic',
              run().obfuscated && 'salp-obfuscated tracking-tight blur-[0.5px]'
            )}
            style={run().color ? { color: run().color } : undefined}
            aria-hidden={run().obfuscated ? 'true' : undefined}
          >
            {run().obfuscated ? run().text.replace(/\S/g, '▒') : run().text}
          </span>
        )}
      </For>
    </span>
  )
}
