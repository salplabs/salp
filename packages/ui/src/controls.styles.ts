// Static Tailwind recipes keep the SDK's visuals with the components that own them.
const sizing =
  '[--control-height:var(--salp-control-height)] [--control-padding:0.625rem] [--control-font:0.875rem] [--control-icon:1rem] data-[size=xs]:[--control-height:1.5rem] data-[size=xs]:[--control-padding:0.5rem] data-[size=xs]:[--control-font:0.75rem] data-[size=xs]:[--control-icon:0.875rem] data-[size=sm]:[--control-height:1.75rem] data-[size=sm]:[--control-font:0.75rem] data-[size=lg]:[--control-height:2.25rem] data-[size=lg]:[--control-padding:0.75rem] data-[size=lg]:[--control-icon:1.125rem] data-[size=xl]:[--control-height:2.5rem] data-[size=xl]:[--control-padding:0.875rem] data-[size=xl]:[--control-font:1rem] data-[size=xl]:[--control-icon:1.25rem]'
const field = `salp-field group/field flex min-w-0 flex-col gap-1.5 text-[length:var(--control-font)] ${sizing}`
const inputAppearance =
  'salp-input min-w-0 border-0 bg-transparent px-[var(--control-padding)] py-1 text-[length:var(--control-font)] leading-5 text-[var(--salp-text)] [font-family:var(--salp-font)] shadow-none outline-none placeholder:text-[var(--salp-text-dimmed)] disabled:cursor-not-allowed group-data-[readonly]/field:text-[var(--salp-text-muted)]'
const input = `${inputAppearance} w-0 flex-1 select-text`
const frame =
  'salp-field-control relative flex min-w-0 items-center rounded-md border border-[var(--salp-border-accented)] bg-[var(--salp-surface)] shadow-[var(--salp-shadow-sm)] transition-[background-color,border-color,box-shadow] duration-[var(--salp-motion-normal)] ease-[var(--salp-ease)] motion-reduce:transition-none hover:not-has-[:disabled]:border-[color-mix(in_srgb,var(--salp-text-muted)_30%,var(--salp-border-accented))] focus-within:border-[var(--salp-input-focus-border)] focus-within:bg-[var(--salp-input-focus-surface)] focus-within:shadow-[var(--salp-input-focus-ring)] group-data-[invalid]/field:border-[var(--salp-danger)] group-data-[invalid]/field:focus-within:bg-[color-mix(in_srgb,var(--salp-danger)_4%,var(--salp-surface))] group-data-[invalid]/field:focus-within:shadow-[0_0_0_3px_color-mix(in_oklab,var(--salp-danger)_16%,transparent)] has-[[aria-invalid=true]]:border-[var(--salp-danger)] group-data-[disabled]/field:bg-[var(--salp-surface-muted)] group-data-[disabled]/field:opacity-55 group-data-[readonly]/field:bg-[var(--salp-surface-muted)] data-[leading]:[&>.salp-input]:ps-2 data-[trailing]:[&>.salp-input]:pe-2'
const iconSlot =
  'flex flex-none items-center gap-1.5 text-[var(--salp-text-dimmed)] [&_.salp-icon]:size-[var(--control-icon)]'
const focus =
  'outline-none focus-visible:bg-[var(--salp-state-focus)] focus-visible:text-[var(--salp-state-text)] focus-visible:shadow-[var(--salp-shadow-raised)]'
const action = `inline-grid size-[1.375rem] cursor-pointer select-none place-items-center rounded-sm text-[var(--salp-text-muted)] hover:bg-[var(--salp-state-hover)] hover:text-[var(--salp-text-highlighted)] ${focus} transition-[background-color,border-color,color,box-shadow,opacity] duration-[var(--salp-motion-fast)] ease-out motion-reduce:transition-none`
const choice =
  'group/choice relative flex min-w-0 items-start gap-2.5 data-[disabled]:cursor-not-allowed data-[disabled]:opacity-55'
const choiceFocus =
  'outline-none focus-visible:border-[var(--salp-state-text)] focus-visible:shadow-[var(--salp-shadow-raised)]'
const description = 'text-xs leading-[1.125rem] text-[var(--salp-text-muted)]'

export const controlStyles = {
  field,
  textField: `${field} salp-text-field`,
  label:
    'salp-field-label text-ui font-medium leading-5 text-[var(--salp-text-highlighted)] [&>span[aria-hidden=true]]:text-[var(--salp-danger)]',
  description: `salp-field-description ${description}`,
  error: 'salp-field-error text-xs leading-[1.125rem] text-[var(--salp-danger)]',
  frame,
  input: `${input} min-h-[var(--control-height)]`,
  textarea: `${input} salp-textarea min-h-20 resize-y py-2`,
  textareaPlain: `${input} salp-textarea min-h-7 resize-none px-0 py-1`,
  textareaPlainFrame:
    'salp-field-control salp-textarea-control relative flex min-w-0 items-end gap-2 [&_.salp-field-leading]:mb-1.5 [&_.salp-field-leading]:ps-0 [&_.salp-field-trailing]:mb-1.5',
  textareaFrame: `${frame} salp-textarea-control items-start [&_.salp-field-leading]:pt-2.5 [&_.salp-field-trailing]:pt-2.5`,
  leading: `salp-field-leading pointer-events-none ps-[var(--control-padding)] ${iconSlot}`,
  trailing: `salp-field-trailing pe-1.5 ${iconSlot}`,
  clear: `salp-field-clear ${action}`,
  spinner: 'salp-field-spinner',
  checkbox: `salp-checkbox ${choice}`,
  checkboxControl: `salp-checkbox-control mt-0.5 inline-grid size-4 flex-none select-none place-items-center rounded-sm border border-[var(--salp-border-accented)] bg-[var(--salp-surface)] shadow-[var(--salp-shadow-sm)] transition-[background-color,border-color,box-shadow] duration-[var(--salp-motion-fast)] motion-reduce:transition-none data-[checked]:border-[var(--salp-accent)] data-[checked]:shadow-[var(--salp-shadow-solid)] data-[indeterminate]:shadow-[var(--salp-shadow-solid)] data-[checked]:bg-[var(--salp-accent)] data-[checked]:text-[var(--salp-text-inverted)] data-[indeterminate]:border-[var(--salp-accent)] data-[indeterminate]:bg-[var(--salp-accent)] data-[indeterminate]:text-[var(--salp-text-inverted)] group-data-[size=xs]/choice:size-[0.8125rem] group-data-[size=lg]/choice:size-[1.125rem] group-data-[size=xl]/choice:size-[1.125rem] ${choiceFocus}`,
  checkboxIndicator:
    'salp-checkbox-indicator flex items-center justify-center motion-safe:animate-[salp-pop-in_var(--salp-motion-normal)_var(--salp-ease-spring)] text-xs font-bold leading-none [&_.salp-icon]:size-[0.8125rem]',
  choiceWrapper: 'salp-choice-wrapper flex min-w-0 flex-col gap-0.5',
  radioGroup: 'salp-radio-group flex flex-col gap-1.5',
  radioOption:
    'salp-radio-option flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-[var(--salp-state-hover)] has-[[data-disabled]]:cursor-not-allowed has-[[data-disabled]]:opacity-55',
  radio: `salp-radio inline-grid size-3.5 flex-none place-items-center rounded-full border border-[var(--salp-border-accented)] bg-[var(--salp-surface)] transition-[border-color] duration-[var(--salp-motion-fast)] motion-reduce:transition-none data-[checked]:border-[var(--salp-accent)] ${choiceFocus}`,
  radioIndicator: 'salp-radio-indicator size-1.5 rounded-full bg-[var(--salp-accent)]',
  switch: `salp-switch ${choice}`,
  switchControl: `salp-switch-control mt-px inline-flex h-[1.125rem] w-8 flex-none select-none items-center rounded-full border border-transparent bg-[var(--salp-border-accented)] p-0.5 shadow-[inset_0_1px_2px_rgb(0_0_0/0.12)] transition-[background-color,box-shadow] duration-[var(--salp-motion-normal)] motion-reduce:transition-none data-[checked]:bg-[var(--salp-accent)] data-[checked]:shadow-[inset_0_1px_2px_rgb(0_0_0/0.16)] ${choiceFocus}`,
  switchThumb:
    'salp-switch-thumb block size-3 rounded-full bg-white shadow-[0_1px_3px_rgb(0_0_0/0.2),0_0_0_0.5px_rgb(0_0_0/0.04)] transition-transform duration-[var(--salp-motion-normal)] ease-[var(--salp-ease-spring)] data-[checked]:translate-x-3.5 rtl:data-[checked]:-translate-x-3.5 motion-reduce:transition-none',
  slider: `salp-slider group/slider flex flex-col gap-2.5 py-0.5 ${sizing}`,
  number: `${field} salp-number-field relative`,
  numberControl: `${frame} salp-number-control gap-0`,
  numberSteppers: 'salp-number-steppers z-[1] my-1 me-1 flex w-6 flex-none flex-col self-stretch',
  numberStep: `salp-number-step grid flex-1 cursor-pointer select-none place-items-center rounded-sm text-xs font-medium leading-3 text-[var(--salp-text-muted)] hover:not-disabled:bg-[var(--salp-state-hover)] hover:not-disabled:text-[var(--salp-text-highlighted)] disabled:opacity-35 [&_.salp-icon]:size-3 ${focus}`,
  select: `${field} salp-select`,
  selectControl: `${frame} salp-select-control`,
  selectTrigger: `${inputAppearance} salp-select-trigger w-auto flex-auto flex min-h-[var(--control-height)] cursor-pointer select-none items-center justify-between gap-2 text-start`,
  selectValue: 'salp-select-value min-w-0 flex-1 truncate',
  selectLeading:
    'salp-select-leading inline-flex flex-none items-center text-[var(--salp-text-dimmed)] [&_.salp-icon]:size-4',
  selectActions: `salp-select-actions salp-field-trailing pe-1.5 ${iconSlot}`,
  selectToggle: `salp-select-toggle ${action} disabled:cursor-not-allowed disabled:opacity-50`,
  pickerChevron:
    'salp-picker-chevron inline-flex flex-none items-center transition-transform duration-[var(--salp-motion-fast)] ease-[var(--salp-ease)] data-[expanded]:rotate-180 motion-reduce:transition-none',
  popup: `salp-select-content z-[110] flex [--popup-anchor-width:var(--anchor-width,12rem)] [--popup-available-width:var(--available-width,calc(100vw-1rem))] [--popup-available-height:var(--available-height,calc(100dvh-1rem))] min-w-[min(var(--popup-anchor-width),var(--popup-available-width))] max-w-[min(30rem,var(--popup-available-width))] max-h-(--popup-available-height) flex-col rounded-lg border border-[var(--salp-border)] bg-[var(--salp-surface)] p-1 text-ui leading-5 text-[var(--salp-text)] [font-family:var(--salp-font)] shadow-[var(--salp-shadow-overlay)] outline-none origin-[var(--transform-origin,center)] motion-safe:animate-[salp-overlay-in_var(--salp-motion-normal)_var(--salp-ease-out)] ${sizing}`,
  viewport:
    'salp-select-viewport outline-none min-h-0 max-h-[min(20rem,calc(var(--popup-available-height,20rem)_-_0.625rem))] flex-auto overflow-auto p-0.5 [scrollbar-width:thin]',
  option:
    'salp-select-option group/option relative flex min-h-[1.875rem] cursor-default select-none items-center gap-2 rounded-sm px-2 py-1.5 outline-none transition-[background-color,color,box-shadow] duration-[var(--salp-motion-fast)] focus:bg-[var(--salp-surface-elevated)] focus:text-[var(--salp-text-highlighted)] focus:shadow-[var(--salp-shadow-raised)] data-[highlighted]:bg-[var(--salp-surface-elevated)] data-[highlighted]:text-[var(--salp-text-highlighted)] data-[highlighted]:shadow-[var(--salp-shadow-raised)] data-[selected]:text-[var(--salp-text-highlighted)] data-[disabled]:pointer-events-none data-[disabled]:opacity-45',
  optionLeading:
    'salp-option-leading inline-flex w-4 flex-none items-center justify-center text-[var(--salp-text-muted)] group-data-[selected]/option:text-[var(--salp-state-text)] group-data-[highlighted]/option:text-[var(--salp-state-text)] group-focus/option:text-[var(--salp-state-text)] [&_.salp-icon]:size-4',
  optionWrapper: 'salp-option-wrapper min-w-0 flex-1',
  optionLabel: 'salp-option-label block overflow-hidden text-ellipsis font-[450]',
  optionDescription: `salp-field-description salp-option-description block ${description}`,
  optionIndicator:
    'salp-option-indicator ms-auto inline-flex flex-none items-center text-[var(--salp-accent)] [&_.salp-icon]:size-4',
  status:
    'salp-select-status flex items-center justify-center gap-2 p-4 text-xs text-[var(--salp-text-muted)]',
  combobox: `${field} salp-combobox`,
  comboboxControl: `${frame} salp-combobox-control`,
  comboboxTrigger: `salp-combobox-trigger ${action} disabled:cursor-not-allowed disabled:opacity-50`,
  tags: `${field} salp-tags-input`,
  tagsControl: `salp-tags-control flex min-h-[var(--control-height)] w-full min-w-0 flex-wrap items-center gap-1 rounded-md border border-[var(--salp-border-accented)] bg-[var(--salp-surface)] p-1 text-[length:var(--control-font)] leading-5 text-[var(--salp-text)] shadow-[var(--salp-shadow-sm)] transition-[background-color,border-color,box-shadow] duration-[var(--salp-motion-normal)] ease-[var(--salp-ease)] motion-reduce:transition-none focus-within:border-[var(--salp-input-focus-border)] focus-within:outline-none focus-within:bg-[var(--salp-input-focus-surface)] focus-within:shadow-[var(--salp-input-focus-ring)] group-data-[invalid]/field:border-[var(--salp-danger)] group-data-[invalid]/field:focus-within:bg-[color-mix(in_srgb,var(--salp-danger)_4%,var(--salp-surface))] group-data-[disabled]/field:opacity-55 group-data-[disabled]/field:bg-[var(--salp-surface-muted)] group-data-[readonly]/field:bg-[var(--salp-surface-muted)]`,
  tagsList: 'salp-tags-list flex flex-wrap items-center gap-1',
  tag: 'salp-tag inline-flex items-center gap-1 rounded-sm border border-[var(--salp-border)] bg-[var(--salp-surface-elevated)] px-1.5 py-px text-xs leading-[1.125rem] text-[var(--salp-text)]',
  tagRemove: `salp-tag-remove inline-grid size-3.5 select-none place-items-center rounded-xs text-[var(--salp-text-muted)] hover:bg-[var(--salp-state-hover)] hover:text-[var(--salp-text-highlighted)] [&_.salp-icon]:size-3 ${focus} transition-[background-color,border-color,color,box-shadow,opacity] duration-[var(--salp-motion-fast)] ease-out motion-reduce:transition-none`,
  tagsEntry:
    'salp-input salp-tags-entry min-h-[1.375rem] min-w-16 flex-1 select-text border-0 bg-transparent px-1 [font:inherit] shadow-none outline-none placeholder:text-[var(--salp-text-dimmed)] focus:shadow-none',
  srOnly: 'salp-sr-only sr-only'
} as const
