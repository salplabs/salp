import { createMemo, createSignal, Show } from 'solid-js'
import { QuickPick, ToolbarButton } from '@salplabs/ui'
import type { FlowOverlay as Overlay } from '../../../app/features/flow/flowOverlays'
import type { FlowPane } from '../../../app/features/flow/flowPane'
import { FlowOverlay } from './FlowOverlay'

/** The one list for everything that can be added, connected or found. */
export function FlowPalette(props: {
  pane: FlowPane
  overlay: Extract<Overlay, { kind: 'palette' }>
}) {
  const { pane, overlay } = props
  const [query, setQuery] = createSignal('')
  const sections = createMemo(() => overlay.sections(query()))
  /** The component that Enter would add. Its star is next to the search. */
  const best = () => sections().flatMap(section => section.items)[0]?.component
  const isFavorite = () => pane.state.value.favorites.includes(best() ?? '')
  return (
    <FlowOverlay
      pane={pane}
      label={overlay.title}
      class="flex max-h-[min(26rem,calc(100%-1rem))] w-[min(22rem,calc(100%-1rem))] flex-col rounded-xl border border-[var(--salp-border)] bg-[var(--salp-surface)] shadow-xl"
    >
      <QuickPick
        class="min-h-0 flex-1"
        label={overlay.title}
        listLabel={overlay.title}
        placeholder={`${overlay.title}…`}
        query={query()}
        onQueryChange={setQuery}
        sections={sections()}
        onSelect={item => {
          pane.overlays.close()
          item.run()
        }}
        onEscape={() => pane.overlays.close()}
        inputRef={element => {
          queueMicrotask(() => {
            if (element.isConnected) element.focus({ preventScroll: true })
          })
        }}
        emptyText={pane.catalogs.isLoading.value ? 'Loading…' : 'Nothing found'}
        trailing={
          <Show when={query() && best()}>
            {name => (
              <ToolbarButton
                size="xs"
                icon={isFavorite() ? 'star-off' : 'star'}
                label={isFavorite() ? 'Remove favorite' : 'Add favorite'}
                onClick={() => pane.toggleFavorite(name())}
              />
            )}
          </Show>
        }
      />
    </FlowOverlay>
  )
}
