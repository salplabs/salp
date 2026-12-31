import { humanizeKey } from '@salplabs/editor-json-form'
import type { FlowNames } from '@salplabs/editor-flow'
import type { ComponentEntry } from './flowCatalogs'

export interface ComponentNames extends FlowNames {
  /** What people call a component, also while the cards show keys. */
  title(component: string): string
}

/** The key of a component without what almost all of them start with. */
export const shortKey = (component: string): string => component.replace(/^minecraft:/, '')

/** The same names as in the visual JSON editor, or what they are in the file. */
export function flowNames(
  components: readonly ComponentEntry[],
  showsKeys: boolean
): ComponentNames {
  const titles = new Map<string, string>()
  for (const { name, title } of components) if (title) titles.set(name, title)
  const title = (component: string) => titles.get(component) ?? humanizeKey(component)
  return showsKeys
    ? { title, component: shortKey, property: key => key }
    : { title, component: title, property: humanizeKey }
}
