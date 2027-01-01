import type { ParentProps } from 'solid-js'
import { createIconRegistry, IconProvider } from '@salplabs/ui'
import collections from 'virtual:site-icons'

// Built from the icons site islands and the IDE parts they render actually name.
const icons = createIconRegistry(collections)

/** Shared Solid 2 host for islands that render `@salplabs/ui` and IDE components. */
export function SiteProvider(props: ParentProps) {
  return (
    <IconProvider registry={icons}>
      <div class="dark contents">{props.children}</div>
    </IconProvider>
  )
}
