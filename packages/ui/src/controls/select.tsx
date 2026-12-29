import { createMemo, createSignal, createUniqueId, For, onSettled, Show, untrack } from 'solid-js'
import { Portal, type JSX } from '@solidjs/web'
import { classes } from '../classes'
import { bindLayer } from '../layer'
import { Icon, Spinner } from '../primitives'
import { OverlayMountContext } from '../overlay-mount'
import { afterMenuClose } from '../overlays/menu-close'
import { placementSide, usePopupContainer } from '../overlays/placement'
import { placePopup } from '../overlays/place-popup'
import { createElementTypeahead, createTypeahead, typesText } from '../overlays/typeahead'
import { controlStyles as c } from '../controls.styles'
import { ControlMessages, describedBy, resolveControlSlots } from './shared'
import { PickerToggle, pickerToggleLabel } from './picker-shared'
import { PickerOptionLabel, pickerOptionName } from './picker-option-label'
import type { SelectOption, SelectProps } from './picker-types'

type Start = 'selected' | 'last'

/** A choice from a list. Closed it is one button; the list exists only while it is open. */
export function Select(source: SelectProps) {
  const props = resolveControlSlots(source)
  const generatedId = createUniqueId()
  const id = () => props.id ?? `salp-select-${generatedId}`
  const listId = `salp-select-${generatedId}-list`
  const selected = createMemo(() =>
    props.value === null
      ? undefined
      : props.options.find(option => option.value === props.value)?.label
  )
  const [internalOpen, setInternalOpen] = createSignal(false)
  const locked = () => !!(props.disabled || props.readOnly)
  const open = createMemo(() => !locked() && (props.open ?? internalOpen()))
  let control!: HTMLDivElement
  let trigger!: HTMLButtonElement
  let start: Start = 'selected'
  /** The press that opened or closed it already; the click that ends it does nothing more. */
  let pressed = false

  const setOpen = (next: boolean, at: Start = 'selected') =>
    untrack(() => {
      if (next === open() || (next && locked())) return
      start = at
      setInternalOpen(next)
      props.onOpenChange?.(next)
    })
  const choose = (value: string | null) =>
    untrack(() => {
      if (!locked() && value !== props.value) props.onValueChange(value)
    })
  afterMenuClose(
    open,
    () => trigger,
    () => {}
  )
  const find = createTypeahead<SelectOption>(option => option.label.toLowerCase())
  const keydown = (event: KeyboardEvent) =>
    untrack(() => {
      if (event.defaultPrevented || locked()) return
      const { key } = event
      if (key === 'ArrowDown' || key === 'ArrowUp')
        setOpen(true, key === 'ArrowUp' ? 'last' : start)
      else if (typesText(event) && key !== ' ') {
        // A closed list chooses what is typed, like the browser's own.
        const options = props.options.filter(option => !option.disabled)
        const index = options.findIndex(option => option.value === props.value)
        const found = find(options, index, key.toLowerCase())
        if (found) choose(found.value)
      } else {
        if (key === 'Enter' || key === ' ') pressed = false
        return
      }
      event.preventDefault()
    })
  return (
    <div
      class={classes(c.select, props.class)}
      data-size={props.size ?? 'md'}
      data-loading={props.loading ? '' : undefined}
      data-disabled={props.disabled ? '' : undefined}
      data-invalid={props.invalid || props.error ? '' : undefined}
    >
      <Show when={props.label}>
        <label class={c.label} id={`${listId}-label`} for={id()}>
          {props.label}
        </label>
      </Show>
      <div
        ref={element => {
          control = element
        }}
        class={c.selectControl}
        data-leading={props.leading ? '' : undefined}
        data-trailing=""
      >
        <button
          ref={element => {
            trigger = element
          }}
          type="button"
          role="combobox"
          id={id()}
          class={c.selectTrigger}
          disabled={props.disabled}
          aria-label={props.ariaLabel}
          aria-haspopup="listbox"
          aria-expanded={open() ? 'true' : 'false'}
          aria-controls={open() ? listId : undefined}
          aria-describedby={describedBy(id(), props)}
          aria-invalid={props.invalid || props.error ? 'true' : undefined}
          aria-readonly={props.readOnly ? 'true' : undefined}
          aria-required={props.required ? 'true' : undefined}
          onPointerDown={event => {
            pressed = event.button === 0 && event.pointerType === 'mouse' && !event.ctrlKey
            if (pressed) setOpen(!untrack(open))
          }}
          onClick={() => {
            if (pressed) pressed = false
            else setOpen(!untrack(open))
          }}
          onKeyDown={keydown}
        >
          <Show when={props.leading}>
            <span class={c.selectLeading} aria-hidden="true">
              {props.leading}
            </span>
          </Show>
          <span class={c.selectValue}>{selected() ?? props.placeholder ?? 'Select…'}</span>
        </button>
        <span class={c.selectActions}>
          <Show when={props.loading}>
            <Spinner class={c.spinner} size={props.size ?? 'md'} />
          </Show>
          <Show when={props.clearable && props.value !== null && !locked()}>
            <button
              type="button"
              tabindex="-1"
              class={c.clear}
              aria-label={props.clearLabel ?? 'Clear selection'}
              onClick={() => {
                setOpen(false)
                choose(null)
                props.onClear?.()
                trigger.focus({ preventScroll: true })
              }}
            >
              <Icon name="x" />
            </button>
          </Show>
          {props.trailing}
          <PickerToggle
            class={c.selectToggle}
            open={open()}
            controls={open() ? listId : undefined}
            disabled={locked()}
            label={pickerToggleLabel(props)}
            onToggle={() => setOpen(!untrack(open))}
          />
        </span>
      </div>
      <ControlMessages id={id()} control={props} />
      <Show when={open()}>
        <SelectPopup
          select={props}
          listId={listId}
          start={start}
          anchor={() => control}
          onChoose={value => {
            choose(value)
            setOpen(false)
          }}
          onClose={() => setOpen(false)}
        />
      </Show>
    </div>
  )
}

function SelectPopup(props: {
  select: SelectProps
  listId: string
  start: Start
  anchor: () => HTMLElement
  onChoose: (value: string) => void
  onClose: () => void
}) {
  const container = usePopupContainer()
  const popup = () => <SelectLayer {...props} />
  return (
    <Show when={untrack(container)} fallback={popup()}>
      {mount => <Portal mount={mount()}>{popup()}</Portal>}
    </Show>
  )
}

function SelectLayer(props: Parameters<typeof SelectPopup>[0]) {
  const select = untrack(() => props.select)
  // Popups opened inside render in place, and portaled surfaces mount here, within the list.
  const [element, setElement] = createSignal<HTMLElement | undefined>(undefined, {
    ownedWrite: true
  })
  let popup!: HTMLElement
  let list!: HTMLElement
  const options = () => [
    ...list.querySelectorAll<HTMLElement>('[role="option"]:not([aria-disabled="true"])')
  ]
  /** Focus is the highlight. Only the list scrolls, never the page around it. */
  const focus = (option: HTMLElement | undefined) => {
    if (!option) return
    option.focus({ preventScroll: true })
    const view = list.getBoundingClientRect()
    const box = option.getBoundingClientRect()
    if (box.top < view.top) list.scrollTop -= view.top - box.top
    else if (box.bottom > view.bottom) list.scrollTop += box.bottom - view.bottom
  }
  onSettled(() => {
    popup.showPopover()
    const place = () =>
      untrack(() =>
        placePopup(popup, props.anchor(), {
          ...placementSide(select.placement ?? 'bottom-start'),
          offset: 4
        })
      )
    place()
    const release = bindLayer(popup, {
      modal: true,
      contains: target => props.anchor().contains(target),
      onDismiss: () => props.onClose()
    })
    const items = options()
    focus(
      list.querySelector<HTMLElement>('[aria-selected="true"]:not([aria-disabled="true"])') ??
        (untrack(() => props.start) === 'last' ? items.at(-1) : items[0])
    )
    if (!items.length) list.focus({ preventScroll: true })
    // The list grows when its options arrive while it is open.
    const observer = new ResizeObserver(place)
    observer.observe(list)
    window.addEventListener('resize', place)
    const scrolled = (event: Event) => {
      if (!(event.target instanceof Node) || !popup.contains(event.target)) place()
    }
    document.addEventListener('scroll', scrolled, { capture: true, passive: true })
    return () => {
      release()
      observer.disconnect()
      window.removeEventListener('resize', place)
      document.removeEventListener('scroll', scrolled, { capture: true })
    }
  })
  const find = createElementTypeahead()
  const keydown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing) return
    const items = options()
    const index = items.indexOf(document.activeElement as HTMLElement)
    const { key } = event
    if (key === 'ArrowDown') focus(items[(index + 1) % items.length])
    else if (key === 'ArrowUp') focus(items.at(Math.max(index, 0) - 1))
    else if (key === 'Home') focus(items[0])
    else if (key === 'End') focus(items.at(-1))
    else if (key === 'Tab') props.onClose()
    else if (key === 'Enter' || key === ' ') items[index]?.click()
    else if (typesText(event)) focus(find(items, index, key.toLowerCase()))
    else return
    event.preventDefault()
    event.stopPropagation()
  }
  /** A press on the field that ends on an option chooses it. */
  let pressedInside = false
  return (
    <OverlayMountContext value={element}>
      <div
        ref={node => {
          popup = node
          setElement(node)
        }}
        popover="manual"
        data-slot="select-content"
        class={`${c.popup} fixed inset-auto m-0`}
        data-size={select.size ?? 'md'}
        onKeyDown={keydown}
        onPointerDown={() => {
          pressedInside = true
        }}
        onPointerUp={event => {
          if (!pressedInside && event.button === 0 && event.pointerType === 'mouse')
            (event.target as Element).closest<HTMLElement>('[role="option"]')?.click()
        }}
      >
        <Show when={select.loading}>
          <div role="status" class={c.status}>
            {select.loadingLabel ?? 'Loading…'}
          </div>
        </Show>
        <Show when={!select.loading && !select.options.length}>
          <div role="status" class={c.status}>
            {select.emptyLabel ?? 'No options'}
          </div>
        </Show>
        <div
          ref={node => {
            list = node
            select.viewportRef?.(node as unknown as HTMLUListElement)
          }}
          role="listbox"
          id={props.listId}
          tabindex="-1"
          class={c.viewport}
          aria-label={select.ariaLabel}
          aria-labelledby={select.label && !select.ariaLabel ? `${props.listId}-label` : undefined}
        >
          <For each={select.options} keyed={option => option.value}>
            {option => (
              <SelectOptionItem
                option={option()}
                selected={select.value === option().value}
                render={select.renderOption}
                onChoose={() => props.onChoose(option().value)}
              />
            )}
          </For>
        </div>
      </div>
    </OverlayMountContext>
  )
}

function SelectOptionItem(props: {
  option: SelectOption
  selected: boolean
  render?: (option: SelectOption) => JSX.Element
  onChoose: () => void
}) {
  return (
    <div
      role="option"
      tabindex="-1"
      class={c.option}
      data-key={props.option.value}
      data-selected={props.selected ? '' : undefined}
      data-disabled={props.option.disabled ? '' : undefined}
      aria-selected={props.selected ? 'true' : 'false'}
      aria-disabled={props.option.disabled ? 'true' : undefined}
      aria-label={pickerOptionName(props.option)}
      aria-description={props.option.description}
      onPointerMove={event => {
        const option = event.currentTarget
        if (event.pointerType !== 'touch' && document.activeElement !== option)
          option.focus({ preventScroll: true })
      }}
      onClick={() => {
        if (!props.option.disabled) props.onChoose()
      }}
    >
      <Show when={props.option.icon}>
        <span class={c.optionLeading} aria-hidden="true">
          {props.option.icon}
        </span>
      </Show>
      <span class={c.optionWrapper}>
        <span class={c.optionLabel}>
          <PickerOptionLabel option={props.option} render={props.render} />
        </span>
        <Show when={props.option.description}>
          <span class={c.optionDescription}>{props.option.description}</span>
        </Show>
      </span>
      <Show when={props.selected}>
        <span class={c.optionIndicator} aria-hidden="true">
          <Icon name="check" />
        </span>
      </Show>
    </div>
  )
}
