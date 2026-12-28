import { createMemo, createSignal, For, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import {
  ComboboxCreate,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxItemIndicator,
  ComboboxList
} from '@ui-sdk/solid/combobox'
import { Icon } from '../primitives'
import { controlStyles as c } from '../controls.styles'
import { PickerOptionLabel, pickerOptionName } from './picker-option-label'
import type { ComboboxEntry } from './combobox'
import type { ComboboxProps } from './picker-types'
import { classes } from '../classes'

/** The listbox, its status rows and the create option; fixed-height rows can render only those in view. */
export function ComboboxViewport(
  props: ComboboxProps & { revealWith: (reveal: (index: number) => void) => void }
) {
  const [scrollTop, setScrollTop] = createSignal(0)
  let viewport: HTMLElement | undefined
  let loadingMore = false
  const rowHeight = () => Math.max(1, props.virtualization?.rowHeight ?? 32)
  const height = () => props.virtualization?.maxHeight ?? 280
  const loadMore = (element: HTMLElement) => {
    if (!props.onLoadMore || props.hasMore === false || props.loading || loadingMore) return
    if (
      element.scrollHeight - element.scrollTop - element.clientHeight >
      (props.loadMoreThreshold ?? 64)
    )
      return
    loadingMore = true
    // The host owns errors and loading state; rejected page requests remain retryable.
    Promise.resolve()
      .then(() => props.onLoadMore?.())
      .catch(() => undefined)
      .finally(() => {
        loadingMore = false
      })
  }
  /** Keeps the highlighted row in view as the keyboard moves through rows that may not be rendered. */
  props.revealWith(index => {
    if (!viewport || index < 0 || !props.virtualization) return
    const top = index * rowHeight()
    const visible = viewport.clientHeight || height()
    if (top < viewport.scrollTop) viewport.scrollTop = top
    else if (top + rowHeight() > viewport.scrollTop + visible)
      viewport.scrollTop = top + rowHeight() - visible
    setScrollTop(viewport.scrollTop)
  })
  return (
    <>
      <Show
        when={props.loading}
        fallback={
          <ComboboxEmpty
            // The live region stays mounted while results show; without text it takes no room.
            class={`${c.status} empty:p-0`}
          >
            {props.emptyLabel ?? 'No results'}
          </ComboboxEmpty>
        }
      >
        <div role="status" class={c.status}>
          {props.loadingLabel ?? 'Loading…'}
        </div>
      </Show>
      <ComboboxList
        class={c.viewport}
        ref={(element: HTMLElement) => {
          viewport = element
          props.viewportRef?.(element as HTMLUListElement)
        }}
        style={
          props.virtualization
            ? { position: 'relative', 'max-height': `${height()}px`, overflow: 'auto' }
            : undefined
        }
        onScroll={(event: Event & { currentTarget: HTMLElement }) => {
          setScrollTop(event.currentTarget.scrollTop)
          loadMore(event.currentTarget)
        }}
      >
        {state => {
          const items = () => state.items as ComboboxEntry[]
          return (
            <>
              <Show
                when={props.virtualization}
                fallback={
                  <For each={items()}>
                    {item => <ComboboxOption option={item} renderOption={props.renderOption} />}
                  </For>
                }
              >
                <VirtualRows
                  items={items()}
                  rowHeight={rowHeight()}
                  height={height()}
                  overscan={props.virtualization?.overscan}
                  scrollTop={scrollTop()}
                  showDescriptions={props.virtualization?.showDescriptions}
                  renderOption={props.renderOption}
                />
              </Show>
              <Show when={props.onCreate && !props.loading}>
                <ComboboxCreate class={c.option} onCreate={query => props.onCreate?.(query.trim())}>
                  <span class={c.optionLeading} aria-hidden="true">
                    <Icon name="plus" />
                  </span>
                  <span class={c.optionWrapper}>
                    <span class={c.optionLabel}>
                      {props.createLabel?.(props.query.trim()) ?? `Create “${props.query.trim()}”`}
                    </span>
                  </span>
                </ComboboxCreate>
              </Show>
            </>
          )
        }}
      </ComboboxList>
    </>
  )
}

function VirtualRows(props: {
  items: ComboboxEntry[]
  rowHeight: number
  height: number
  overscan?: number
  scrollTop: number
  showDescriptions?: boolean
  renderOption?: ComboboxProps['renderOption']
}) {
  const range = createMemo(() => {
    const overscan = Math.max(0, props.overscan ?? 3)
    const count = props.items.length
    const start = Math.max(
      0,
      Math.min(Math.floor(props.scrollTop / props.rowHeight) - overscan, Math.max(0, count - 1))
    )
    const end = Math.min(count, start + Math.ceil(props.height / props.rowHeight) + overscan * 2)
    return { start, end }
  })
  return (
    <div
      role="presentation"
      style={{ position: 'relative', height: `${props.items.length * props.rowHeight}px` }}
    >
      <For each={props.items.slice(range().start, range().end)}>
        {(item, offset) => (
          <ComboboxOption
            option={item}
            index={range().start + offset()}
            renderOption={props.renderOption}
            showDescription={props.showDescriptions}
            style={{
              position: 'absolute',
              top: `${(range().start + offset()) * props.rowHeight}px`,
              left: '0',
              right: '0',
              height: `${props.rowHeight}px`,
              'box-sizing': 'border-box'
            }}
          />
        )}
      </For>
    </div>
  )
}

function ComboboxOption(props: {
  option: ComboboxEntry
  index?: number
  renderOption?: ComboboxProps['renderOption']
  style?: JSX.CSSProperties
  showDescription?: boolean
}) {
  return (
    <ComboboxItem
      class={c.option}
      value={props.option.value}
      label={props.option.label}
      disabled={props.option.disabled}
      aria-label={pickerOptionName(props.option)}
      aria-description={props.option.description}
      index={props.index}
      data-key={props.option.value}
      style={props.style}
    >
      <Show when={props.option.icon}>
        <span class={c.optionLeading} aria-hidden="true">
          {props.option.icon}
        </span>
      </Show>
      <span class={c.optionWrapper}>
        <span class={c.optionLabel}>
          <PickerOptionLabel option={props.option} render={props.renderOption} />
        </span>
        <Show when={(!props.style || props.showDescription) && props.option.description}>
          <span class={classes(c.optionDescription, props.style && 'truncate')}>
            {props.option.description}
          </span>
        </Show>
      </span>
      <ComboboxItemIndicator class={c.optionIndicator} aria-hidden="true">
        <Icon name="check" />
      </ComboboxItemIndicator>
    </ComboboxItem>
  )
}
