import { builtinIcon } from './icons'
import {
  BADGE,
  BADGE_FRAME,
  BADGE_SIZE,
  BADGE_VARIANT,
  BUTTON,
  BUTTON_VARIANT,
  CONTROL_SIZE,
  ICON,
  TONE
} from './primitives.styles'

const LINE =
  'fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2"'

/**
 * Tailwind styling for rendered language-server documentation cards (hover,
 * completion info, signature help). The editor tags the card structure and
 * applies these classes per region, so cards share the library's badge, button
 * and token styling without a separate stylesheet. Rules marked `!` beat the
 * editor's generic tooltip chrome for the same elements.
 */
const quiet = 'bg-transparent! p-0! text-inherit!'

function svg(name: string): string | undefined {
  const icon = builtinIcon(name)
  if (!icon) return undefined
  const width = icon.width ?? 24
  const height = icon.height ?? 24
  return `<svg xmlns="http://www.w3.org/2000/svg" ${icon.isLine ? LINE : ''} viewBox="${icon.left ?? 0} ${icon.top ?? 0} ${width} ${height}" focusable="false">${icon.body}</svg>`
}

export const documentCardTheme = {
  classes: {
    card: 'min-w-64 whitespace-normal! p-3! text-ui [font-family:var(--salp-font)]',
    kicker: `${BADGE} ${BADGE_FRAME} ${BADGE_SIZE.sm} ${BADGE_VARIANT.subtle} ${TONE.primary} m-0! mb-2!`,
    title: 'm-0! mt-0.5!',
    titleCode:
      'bg-transparent! p-0! text-sm! font-semibold text-[var(--salp-text-highlighted)]! [overflow-wrap:anywhere]',
    location: 'mt-1.5 mb-0 flex items-start gap-1.5 border-0 p-0 text-[var(--salp-text-muted)]',
    locationText: 'm-0!',
    locationCode: `${quiet} text-xs!`,
    icon: `${ICON} [--salp-icon-size:0.8125rem] mt-0.5 opacity-70`,
    members:
      'mx-0 mt-2.5 mb-0 list-none overflow-hidden rounded-lg border border-[var(--salp-border)] p-0',
    member:
      'relative flex flex-col gap-px px-2.5 py-1.5 text-xs not-first:border-t not-first:border-[var(--salp-border)] hover:bg-[var(--salp-surface-elevated)] hover:shadow-[var(--salp-shadow-raised)] transition-[background-color,box-shadow] duration-[var(--salp-motion-fast)] ease-[var(--salp-ease)]',
    // The id link stretches over the row so the whole entry is clickable.
    memberLink:
      'font-semibold text-[var(--salp-text-highlighted)] no-underline after:absolute after:inset-0 after:content-[""]',
    memberId: `${quiet} text-xs!`,
    memberPath: 'bg-transparent! p-0! text-2xs! text-[var(--salp-text-muted)]!',
    memberBreak: 'hidden',
    meta: 'm-0! mt-0.5!',
    metaText: 'block text-2xs not-italic text-[var(--salp-text-muted)]',
    valuesHeading: 'm-0! mt-3! mb-1.5! text-2xs font-medium text-[var(--salp-text-muted)]',
    values: 'm-0! flex flex-wrap gap-1',
    value: `${BADGE_FRAME} ${TONE.default} ${BADGE_SIZE.sm} ${BADGE_VARIANT.subtle} bg-[var(--salp-surface-elevated)]! px-1.5! py-0! text-2xs! text-[var(--salp-text-highlighted)]!`,
    actions: 'm-0! mt-3! flex flex-wrap gap-1.5',
    action: `${BUTTON} ${BUTTON_VARIANT.subtle} ${CONTROL_SIZE.xs} ${TONE.default}`,
    link: 'inline-flex items-center gap-0.5'
  },
  attributes: {
    action: { 'data-tone': 'default', 'data-variant': 'subtle' }
  },
  icons: {
    file: svg('file'),
    arrow: svg('arrow-right'),
    external: svg('external-link')
  }
} as const

/** Texture hover: the image sits on a checkerboard so transparency reads clearly. */
export const documentCardTexture = {
  frame:
    'mb-2.5 flex min-w-24 items-center justify-center overflow-hidden rounded-lg border border-[var(--salp-border)] bg-[var(--salp-surface-elevated)] bg-[conic-gradient(color-mix(in_srgb,var(--salp-text-muted)_18%,transparent)_25%,transparent_0_50%,color-mix(in_srgb,var(--salp-text-muted)_18%,transparent)_0_75%,transparent_0)] bg-[length:12px_12px] p-2',
  image: 'block max-h-40 min-w-16 max-w-40 object-contain [image-rendering:pixelated]'
} as const
