import { createMemo } from 'solid-js'
import type { JSX } from '@solidjs/web'
import * as primitiveStyles from './primitives.styles'
import { builtinIcon, normalizeIconName, type IconData } from './icons'
import { useIconRegistry } from './icon-registry'
import { classes } from './classes'
import { applyRest, ownProps } from './rest'
import type { Size } from './appearance'

export interface IconProps extends JSX.HTMLAttributes<HTMLSpanElement> {
  name: string
  /** Semantic size, pixels, or a CSS length. Omit to follow its parent control. */
  size?: Size | number | (string & {})
  label?: string
}

const ICON_SIZE: Record<Size, string> = {
  xs: '0.75rem',
  sm: '0.875rem',
  md: '1rem',
  lg: '1.25rem',
  xl: '1.5rem'
}

const ICON_PROPS = ownProps(
  'name',
  'size',
  'label',
  'class',
  'children',
  'role',
  'style',
  'aria-label',
  'aria-hidden'
)
const SQUARE = builtinIcon('square')!
const viewBox = (icon: Readonly<IconData>) =>
  `${icon.left ?? 0} ${icon.top ?? 0} ${icon.width ?? 24} ${icon.height ?? 24}`

function iconSize(size: IconProps['size']): { name?: Size; value?: string } {
  if (typeof size === 'number')
    return { value: Number.isFinite(size) ? `${Math.max(0, size)}px` : undefined }
  if (size === undefined) return {}
  const name = size.trim().toLowerCase()
  return Object.hasOwn(ICON_SIZE, name)
    ? { name: name as Size, value: ICON_SIZE[name as Size] }
    : { value: size.trim() }
}

const drawings = new Map<string, SVGElement>()
/** The shapes of an icon. A page repeats its icons, and copying parsed shapes is far cheaper than parsing. */
function draw(body: string) {
  let drawing = drawings.get(body)
  if (!drawing) {
    drawing = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    drawing.innerHTML = body
    drawings.set(body, drawing)
  }
  return [...drawing.cloneNode(true).childNodes]
}

export function Icon(props: IconProps) {
  const registry = useIconRegistry()
  const glyph = createMemo(() =>
    registry ? registry.resolve(props.name) : builtinIcon(props.name)
  )
  const label = () => props.label ?? props['aria-label']
  const iconStyle = (): JSX.HTMLAttributes<HTMLSpanElement>['style'] => {
    const { value } = iconSize(props.size)
    if (!value) return props.style
    if (typeof props.style === 'string')
      return `--salp-icon-size:${value};width:var(--salp-icon-size);height:var(--salp-icon-size);${props.style}`
    return {
      '--salp-icon-size': value,
      width: 'var(--salp-icon-size)',
      height: 'var(--salp-icon-size)',
      ...props.style
    }
  }
  const element = (
    <span
      class={classes(primitiveStyles.ICON, props.class)}
      style={iconStyle()}
      data-slot="icon"
      data-icon={normalizeIconName(props.name)}
      data-size={iconSize(props.size).name}
      data-missing={glyph() ? undefined : true}
      role={props.role ?? (label() ? 'img' : undefined)}
      aria-label={label()}
      aria-hidden={props['aria-hidden'] ?? (label() ? undefined : 'true')}
    >
      <svg
        width="100%"
        height="100%"
        viewBox={viewBox(glyph() ?? SQUARE)}
        fill="none"
        stroke={glyph()?.isLine ? 'currentColor' : undefined}
        stroke-linecap="round"
        stroke-linejoin="round"
        stroke-width="2"
        aria-hidden="true"
      >
        {draw((glyph() ?? SQUARE).body)}
      </svg>
    </span>
  )
  applyRest(element as HTMLSpanElement, props, ICON_PROPS)
  return element
}
