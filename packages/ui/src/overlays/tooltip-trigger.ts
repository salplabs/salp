import { createContext, useContext } from 'solid-js'

const TooltipTriggerContext = createContext(false)

/** Provided around a tooltip's trigger: a disabled trigger must stay focusable to show its hint. */
export const TooltipTriggerProvider = TooltipTriggerContext

export function useIsTooltipTrigger() {
  return useContext(TooltipTriggerContext)
}
