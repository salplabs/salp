import { createMemo } from 'solid-js'

type Radios = {
  readonly options: readonly { value: string; disabled?: boolean }[]
  readonly value: string | null
  readonly disabled?: boolean
}

/** The value of the radio that Tab reaches: the checked one, or the first that can be. */
export function radioTabStop(props: Radios) {
  return createMemo(() => {
    if (props.disabled) return undefined
    let first: string | undefined
    for (const { value, disabled } of props.options) {
      if (disabled) continue
      if (value === props.value) return value
      first ??= value
    }
    return first
  })
}

const STEPS: Record<string, 1 | -1> = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }

/** For a radio group's `onKeyDown`: an arrow key checks the next radio, like the browser's own. */
export function stepRadio(event: KeyboardEvent & { currentTarget: HTMLElement }) {
  let step = STEPS[event.key]
  if (!step || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return
  const group = event.currentTarget
  const radios = [...group.querySelectorAll<HTMLElement>('[role="radio"]:not(:disabled)')]
  const index = radios.indexOf((event.target as Element).closest<HTMLElement>('[role="radio"]')!)
  if (index < 0) return
  if (event.key === 'ArrowRight' || event.key === 'ArrowLeft')
    if (getComputedStyle(group).direction === 'rtl') step = step === 1 ? -1 : 1
  event.preventDefault()
  const next = radios[(index + step + radios.length) % radios.length]!
  next.focus()
  next.click()
}
