import { onCleanup, onSettled } from 'solid-js'
import { ContextMenu, onViewHidden } from '@salplabs/ui'
import type { JsonForm } from '../../../app/features/json-form/jsonForm'

/** Puts a form on the page. It draws itself, and only its menu is a component. */
export function JsonFormSurface(props: {
  json: JsonForm
  label?: string
  /** As high as its rows, up to what there is room for. */
  isFitted?: boolean
  /** Has the keyboard as soon as it is on the page. */
  takesFocus?: boolean
  /** Starts with the list of what can be added to it. Needs the keyboard. */
  isAdding?: boolean
  class?: string
}) {
  const { json } = props
  let parent!: HTMLDivElement
  const hideHover = () => json.hideHover()
  onViewHidden(hideHover)
  onCleanup(hideHover)
  onSettled(() => {
    const { element } = json.view
    if (props.label) element.setAttribute('aria-label', props.label)
    element.classList.toggle('form-fitted', !!props.isFitted)
    if (element.parentElement !== parent) parent.append(element)
    json.view.restoreScroll()
    if (props.takesFocus) json.view.focus()
    if (props.isAdding) json.addOnceKnown()
  })
  return (
    <ContextMenu
      groups={json.menuItems.value}
      ariaLabel="Setting actions"
      returnFocus={() => json.view.element}
      triggerClass={`flex min-h-0 min-w-0 flex-col ${props.class ?? ''}`}
      triggerTabIndex={-1}
    >
      <div ref={parent} class="flex min-h-0 min-w-0 flex-1 flex-col" />
    </ContextMenu>
  )
}
