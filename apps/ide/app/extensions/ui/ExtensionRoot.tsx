import { createSignal, omit, type ParentProps } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { OverlayMountContext } from '@salplabs/ui'

/** Holds a view of an extension. Its styles only apply in here, so its popups open in here, too. */
export function ExtensionRoot(
  props: ParentProps<
    Omit<JSX.HTMLAttributes<HTMLDivElement>, 'id' | 'ref'> & {
      id: string
      ref?(element: HTMLDivElement): void
    }
  >
) {
  const [root, setRoot] = createSignal<HTMLElement | undefined>(undefined, { ownedWrite: true })
  const rest = omit(props, 'id', 'ref', 'children')
  return (
    <div
      {...rest}
      ref={element => {
        setRoot(element)
        props.ref?.(element)
      }}
      data-extension={props.id}
    >
      <OverlayMountContext value={root}>{props.children}</OverlayMountContext>
    </div>
  )
}
