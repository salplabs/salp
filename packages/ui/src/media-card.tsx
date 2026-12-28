import { children, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Icon } from './primitives'
import { classes } from './classes'

export type MediaThumbProps = {
  /** An image URL; without one the icon shows. */
  src?: string | null
  /** Pixel art keeps hard edges. */
  pixelated?: boolean
  icon: string
  iconSize?: number
  class?: string
  ref?: (element: HTMLDivElement) => void
}

/** A square-ish media well: an image, or an icon while there is none. Decorative. */
export function MediaThumb(props: MediaThumbProps) {
  return (
    <div
      ref={props.ref}
      class={classes(
        'salp-media-thumb grid place-items-center overflow-hidden rounded-md bg-[var(--salp-surface-muted)] text-[var(--salp-text-dimmed)]',
        props.class
      )}
      aria-hidden="true"
      data-slot="media"
    >
      <Show when={props.src} fallback={<Icon name={props.icon} size={props.iconSize ?? 22} />}>
        {src => (
          <img
            src={src()}
            alt=""
            class={classes(
              'size-full object-contain',
              props.pixelated && '[image-rendering:pixelated]'
            )}
            draggable="false"
          />
        )}
      </Show>
    </div>
  )
}

export type MediaCardProps = {
  layout?: 'grid' | 'list'
  /** A MediaThumb, sized by the card. */
  media: JSX.Element
  title: JSX.Element
  /** A monospace second line, such as an identifier. */
  subtitle?: JSX.Element
  /** A short sentence under the title, up to two lines, such as what a template makes. */
  description?: JSX.Element
  /** Small badges under the title in a grid, trailing in a list. */
  badges?: JSX.Element
  /** Muted trailing text in a wide list, such as a folder. */
  detail?: JSX.Element
}

/**
 * The content of a selectable card: media, title, a monospace subtitle, a
 * description and badges, as a grid tile or a list row. Put it inside the control that
 * selects it, such as a CardGrid card.
 */
export function MediaCard(props: MediaCardProps) {
  const layout = () => props.layout ?? 'grid'
  // Slots resolve once: badges move between the grid and list placements.
  const subtitle = children(() => props.subtitle)
  const description = children(() => props.description)
  const badges = children(() => props.badges)
  return (
    <>
      <div
        class={layout() === 'grid' ? 'aspect-square w-full' : 'size-9 shrink-0'}
        data-slot="media-frame"
      >
        {props.media}
      </div>
      <span class="flex min-w-0 flex-1 flex-col" data-slot="content">
        <span
          class={classes(
            'min-w-0 text-sm font-medium leading-snug text-[var(--salp-text-highlighted)]',
            layout() === 'grid' ? 'line-clamp-2' : 'truncate'
          )}
          data-slot="title"
        >
          {props.title}
        </span>
        <Show when={subtitle()}>
          <span
            class="truncate font-mono text-3xs text-[var(--salp-text-muted)]"
            data-slot="subtitle"
          >
            {subtitle()}
          </span>
        </Show>
        <Show when={description()}>
          <span
            class="line-clamp-2 text-xs leading-snug text-[var(--salp-text-muted)]"
            data-slot="description"
          >
            {description()}
          </span>
        </Show>
        <Show when={layout() === 'grid' && badges()}>
          <span class="mt-1 flex min-w-0 flex-wrap items-center gap-1" data-slot="badges">
            {badges()}
          </span>
        </Show>
      </span>
      <Show when={layout() === 'list'}>
        <span class="hidden min-w-0 max-w-[40%] items-center gap-1.5 @lg:flex" data-slot="detail">
          {badges()}
          <span class="truncate text-xs text-[var(--salp-text-muted)]">{props.detail}</span>
        </span>
        <Icon name="chevron-right" size={14} class="shrink-0 text-[var(--salp-text-dimmed)]" />
      </Show>
    </>
  )
}
