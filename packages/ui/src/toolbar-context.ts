import { createContext, useContext } from 'solid-js'

/** Whether a button sits in a `Toolbar`, which then decides about its tab stop. */
export const InToolbar = createContext(false)

export function useInToolbar() {
  return useContext(InToolbar)
}
