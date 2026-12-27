import { createMemo, createSignal, For, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Field, FieldDescription, FieldError, FieldLabel } from '@ui-sdk/solid/field'
import {
  createSelectController,
  Select as UiSelect,
  SelectClear,
  SelectContent,
  SelectItem,
  SelectItemIndicator,
  SelectList,
  SelectTrigger,
  SelectValue
} from '@ui-sdk/solid/select'
import { Icon, Spinner } from '../primitives'
import { OverlayMountContext } from '../overlay-mount'
import { placementSide, usePopupContainer } from '../overlays/placement'
import { controlStyles as c } from '../controls.styles'
import { resolveControlSlots } from './shared'
import { PickerToggle, pickerToggleLabel } from './picker-shared'
import { PickerOptionLabel, pickerOptionName } from './picker-option-label'
import type { SelectOption, SelectProps } from './picker-types'

/** ui-sdk's select-only combobox, labelled by a ui-sdk Field and anchored to the whole control. */
export function Select(source: SelectProps) {
  const props = resolveControlSlots(source)
  const controller = createSelectController<string>()
  const container = usePopupContainer()
  const [control, setControl] = createSignal<HTMLDivElement>()
  const [content, setContent] = createSignal<HTMLElement>()
  const [list, setList] = createSignal<HTMLElement>()
  const options = createMemo(() => [...props.options])
  const labels = createMemo(() => new Map(options().map(option => [option.value, option.label])))
  const selected = createMemo(() => (props.value === null ? undefined : labels().get(props.value)))
  // The controller's state isn't reactive; the toggle follows the changes the select accepts.
  const [openState, setOpenState] = createSignal(false)
  const open = () => props.open ?? openState()
  let refocus = false
  // The press on the field's own toggle that closed the list; its click shouldn't reopen it.
  let closingPress = false
  const placement = () => placementSide(props.placement ?? 'bottom-start')
  return (
    <Field
      class={`${c.select} ${props.class ?? ''}`}
      data-size={props.size ?? 'md'}
      data-loading={props.loading ? '' : undefined}
      disabled={props.disabled}
      invalid={props.invalid || props.error ? true : undefined}
    >
      <Show when={props.label}>
        <FieldLabel class={c.label}>{props.label}</FieldLabel>
      </Show>
      <UiSelect
        controller={controller}
        items={options()}
        value={props.value}
        onValueChange={(value, details) => {
          if (props.disabled || props.readOnly) return details.cancel()
          if (value !== props.value) props.onValueChange(value)
          if (details.reason === 'clear-press') props.onClear?.()
        }}
        open={props.open}
        onOpenChange={(next, details) => {
          // A read-only select keeps its list closed, so nothing looks choosable.
          if (next && props.readOnly) return details.cancel()
          // A press on the field's own toggle or clear button closes the list, so focus goes
          // back to the trigger afterwards and the press's click doesn't reopen it.
          const target = details.event?.target
          refocus =
            details.reason === 'outside-press' &&
            target instanceof Node &&
            !!control()?.contains(target)
          if (refocus) {
            // Until that press's click has run, however long it's held, or another press starts.
            closingPress = true
            const done = () => {
              closingPress = false
              window.removeEventListener('click', done)
              window.removeEventListener('pointerdown', done, true)
            }
            window.addEventListener('click', done)
            window.addEventListener('pointerdown', done, true)
          }
          setOpenState(next)
          props.onOpenChange?.(next)
        }}
        onOpenChangeComplete={next => {
          if (next || !refocus) return
          refocus = false
          controller.focus()
        }}
        placeholder={props.placeholder ?? 'Select…'}
        name={props.name}
        disabled={props.disabled}
        readOnly={props.readOnly}
        required={props.required}
        status={props.loading ? 'loading' : 'idle'}
      >
        <div
          ref={setControl}
          class={c.selectControl}
          data-leading={props.leading ? '' : undefined}
          data-trailing=""
        >
          <SelectTrigger id={props.id} class={c.selectTrigger} aria-label={props.ariaLabel}>
            <Show when={props.leading}>
              <span class={c.selectLeading} aria-hidden="true">
                {props.leading}
              </span>
            </Show>
            <SelectValue class={c.selectValue}>
              {/* Option records may be replaced while the value stays, so read the label here. */}
              {selected() ?? props.placeholder ?? 'Select…'}
            </SelectValue>
          </SelectTrigger>
          <span class={c.selectActions}>
            <Show when={props.loading}>
              <Spinner class={c.spinner} size={props.size ?? 'md'} />
            </Show>
            <Show when={props.clearable && !props.disabled && !props.readOnly}>
              <SelectClear class={c.clear} aria-label={props.clearLabel ?? 'Clear selection'}>
                <Icon name="x" />
              </SelectClear>
            </Show>
            {props.trailing}
            <PickerToggle
              class={c.selectToggle}
              open={open()}
              controls={open() ? list()?.id : undefined}
              disabled={props.disabled || props.readOnly}
              label={pickerToggleLabel(props)}
              onToggle={() => {
                if (!closingPress) controller.toggle()
              }}
            />
          </span>
        </div>
        <SelectContent
          ref={setContent}
          class={c.popup}
          data-size={props.size ?? 'md'}
          container={container()}
          anchor={control() ?? null}
          side={placement().side}
          align={placement().align}
          sideOffset={4}
          collisionPadding={8}
        >
          <OverlayMountContext value={content}>
            <Show when={props.loading}>
              <div role="status" class={c.status}>
                {props.loadingLabel ?? 'Loading…'}
              </div>
            </Show>
            <Show when={!props.loading && options().length === 0}>
              <div role="status" class={c.status}>
                {props.emptyLabel ?? 'No options'}
              </div>
            </Show>
            <SelectList
              class={c.viewport}
              ref={(element: HTMLElement) => {
                setList(element)
                props.viewportRef?.(element as HTMLUListElement)
              }}
            >
              <For each={options()}>
                {option => <SelectOptionItem option={option} render={props.renderOption} />}
              </For>
            </SelectList>
          </OverlayMountContext>
        </SelectContent>
      </UiSelect>
      <Show when={props.description}>
        <FieldDescription class={c.description}>{props.description}</FieldDescription>
      </Show>
      <Show when={props.error}>
        <FieldError match class={c.error}>
          {props.error}
        </FieldError>
      </Show>
    </Field>
  )
}

function SelectOptionItem(props: {
  option: SelectOption
  render?: (option: SelectOption) => JSX.Element
}) {
  return (
    <SelectItem
      class={c.option}
      value={props.option.value}
      label={props.option.label}
      disabled={props.option.disabled}
      aria-label={pickerOptionName(props.option)}
      aria-description={props.option.description}
      data-key={props.option.value}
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
      <SelectItemIndicator class={c.optionIndicator} aria-hidden="true">
        <Icon name="check" />
      </SelectItemIndicator>
    </SelectItem>
  )
}
