import { $PROXY, untrack } from 'solid-js'
import { spread } from '@solidjs/web'

/**
 * Gives an element what a caller passed beyond the component's own properties. Call it in the
 * component's body, once the template that reads the own ones exists.
 *
 * Prefer it to `{...rest}` in parts that a page has hundreds of: a spread puts every attribute of
 * the element in one effect that goes through all keys again whenever any of them changes. Most
 * callers pass nothing extra, and then this only looks at the keys once.
 */
export function applyRest<T extends object>(
  element: Element,
  props: T,
  own: Readonly<Record<string, true>>
) {
  const isOwn = (key: string) => own[key] === true
  // The keys of merged properties can change, so those are spread in any case.
  if (untrack(() => $PROXY in props) || Object.keys(props).some(key => !isOwn(key)))
    spread(element, props, true, isOwn)
}

/** The names of a component's own properties, for `applyRest`. */
export function ownProps(...names: string[]): Readonly<Record<string, true>> {
  const own = Object.create(null) as Record<string, true>
  for (const name of names) own[name] = true
  return own
}
