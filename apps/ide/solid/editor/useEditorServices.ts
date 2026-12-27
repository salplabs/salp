import { createMemo, untrack } from 'solid-js'

/**
 * Materialize lazy JSX service getters in this component's owner. Vendor
 * callbacks may run in effect apply, where creating their memo is forbidden.
 * JSX/effect compute use value; semantic callbacks snapshot current instead.
 */
export function useEditorServices<T>(source: () => T) {
  const value = createMemo(source)
  untrack(value)
  return { value, current: () => untrack(value) }
}
