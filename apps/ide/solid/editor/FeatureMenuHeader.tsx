import { Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Icon, Spinner, ToolbarButton, useMorphSurface, classes } from '@salpland/ui'

type Props = {
  title: string
  icon: string
  color?: string
  subheader: string
  loading: boolean
  loadingLabel: string
  backLabel?: string
  menu?: JSX.Element
  onBack: () => void
  onClose: () => void
}

/**
 * One constant-height row in both shapes: identity, a quiet caption naming the list,
 * and actions. The pill and panel never reflow the header while they morph.
 */
export function FeatureMenuHeader(props: Props) {
  const surface = useMorphSurface()
  const open = () => surface.expanded && !props.loading
  return (
    <header
      data-feature-menu-header=""
      class="flex h-10 min-w-0 shrink-0 items-center gap-2 ps-3 pe-1.5"
    >
      <span class="grid size-5 shrink-0 place-items-center">
        <Icon name={props.icon} size={16} style={{ color: props.color }} />
      </span>
      <span class="flex min-w-0 flex-1 items-baseline gap-2">
        <span class="min-w-0 truncate text-xs font-medium text-[var(--salp-text-highlighted)]">
          {!props.loading ? props.title : 'Finding files…'}
        </span>
        <Show when={open() && props.subheader}>
          <span
            role="heading"
            aria-level={3}
            class={classes(
              'shrink-0 text-2xs text-[var(--salp-text-dimmed)] transition-opacity duration-[var(--salp-motion-fast)] motion-reduce:transition-none',
              { 'opacity-0': surface.folding }
            )}
          >
            {props.subheader}
          </span>
        </Show>
      </span>
      <Show
        when={open()}
        fallback={
          <Show when={props.loading}>
            <Spinner class="me-1.5 text-[var(--salp-text-dimmed)]" />
            <span class="sr-only" role="status">
              {props.loadingLabel}
            </span>
          </Show>
        }
      >
        <span
          class={classes(
            'flex items-center gap-0.5 transition-opacity duration-[var(--salp-motion-fast)] motion-reduce:transition-none',
            { 'opacity-0': surface.folding }
          )}
        >
          <Show when={props.backLabel}>
            <ToolbarButton
              icon="arrow-left"
              label={props.backLabel!}
              size="xs"
              variant="ghost"
              onClick={props.onBack}
            />
          </Show>
          {props.menu}
          <ToolbarButton
            icon="x"
            label="Close panel"
            size="xs"
            variant="ghost"
            onClick={props.onClose}
          />
        </span>
      </Show>
    </header>
  )
}
