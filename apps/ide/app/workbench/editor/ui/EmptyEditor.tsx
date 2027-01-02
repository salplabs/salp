import { createUniqueId, For, Show } from 'solid-js'
import { ActionList, type MenuItem } from '@salplabs/ui'
import type { EditorGroup } from '../group'

const MARK =
  'M567 304A100 100 0 0 0 470 431C484 482 450 504 418 499A62 62 0 0 0 396 621C429 628 454 662 421 705A98 98 0 0 0 407 795C422 840 393 864 360 860A70 70 0 1 0 420 914C412 881 434 850 480 860A98 98 0 1 0 508 666C454 662 445 621 462 591A62 62 0 0 0 469 551C464 518 487 485 538 500A100 100 0 1 0 567 304Z'
/** Strokes that darken the edge together. */
const SHADES = [44, 36, 28, 20, 13, 7]

/** The logo as a hole in the panel, with the color behind the panels inside. */
function SalpMark() {
  const id = createUniqueId()
  return (
    <svg viewBox="282 304 384 696" fill="none" class="h-28" aria-hidden="true">
      <clipPath id={id}>
        <path d={MARK} />
      </clipPath>
      <path d={MARK} class="fill-[var(--salp-canvas)]" />
      <g
        clip-path={`url(#${id})`}
        stroke="#000"
        class="[stroke-opacity:.01] dark:[stroke-opacity:.07]"
      >
        <For each={SHADES}>
          {width => <path d={MARK} transform="translate(0 7)" stroke-width={width} />}
        </For>
      </g>
    </svg>
  )
}

/**
 * An editor without tabs: the last file and the ways to add content. The title bar, sidebar and
 * footer already show search, files and the agent.
 */
export function EmptyEditor(props: {
  group: EditorGroup
  newFileShortcut?: readonly string[]
  runAction?: (id: string) => void
}) {
  const actions = (): MenuItem[] => {
    const file = props.group.lastFile()
    return [
      ...(file
        ? [
            {
              id: 'reopen',
              label: `Reopen ${file.name}`,
              iconName: 'history',
              onSelect: () => props.group.openFile(file.path)
            }
          ]
        : []),
      {
        id: 'create-feature',
        label: 'Create feature',
        iconName: 'package-plus',
        onSelect: () => props.runAction?.('file.createFeature')
      },
      {
        id: 'new-file',
        label: 'New file',
        iconName: 'file-plus',
        shortcuts: props.newFileShortcut,
        onSelect: () => props.runAction?.('file.newFile')
      }
    ]
  }
  return (
    <div class="absolute inset-0 grid grid-rows-[3fr_auto_4fr] overflow-auto p-5">
      <div class="row-start-2 grid justify-items-center gap-6">
        <SalpMark />
        <Show when={props.runAction}>
          <ActionList
            ariaLabel="Start editing"
            class="w-60 max-w-full text-[var(--salp-text-muted)]! pointer-coarse:[&_kbd]:hidden"
            data-tour="create-feature"
            groups={[actions()]}
          />
        </Show>
      </div>
    </div>
  )
}
