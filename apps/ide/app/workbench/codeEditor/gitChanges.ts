import { Text } from '@salplabs/pegea'
import { ChangeMarkers, LineChanges } from '@salplabs/pegea/extensions/git'
import type { CodeEditor } from './documentEditor'
import type { GitChangesSource, GitFileState } from './gitChangesKey'
import type { EditorFeature, EditorMenuGroup } from './types'

interface GitChangesOptions {
  readonly source: GitChangesSource
  readonly path: string
  /** Whether the text has edits that the file on disk does not have. */
  dirty(): boolean
}

/** Marks the lines that differ from the git index, and shows what was there before. */
export const gitChanges =
  (options: GitChangesOptions): EditorFeature =>
  editor => {
    const changes = new LineChanges(editor.document)
    const markers = new ChangeMarkers(editor.view, changes)
    const stopFollowing = followIndex(editor, changes, options)
    const menu = () => changeMenu(editor, markers)
    editor.menus.add(menu)
    return () => {
      editor.menus.delete(menu)
      stopFollowing()
      markers.dispose()
      changes.dispose()
    }
  }

/** Compares with what git has, and reads that only for files that git reports as changed. */
function followIndex(
  { document }: CodeEditor,
  changes: LineChanges,
  { source, path, dirty }: GitChangesOptions
): () => void {
  let state: GitFileState | undefined
  let request = 0
  let isQueued = false
  let isStopped = false

  const resolve = () => {
    const next = source.state(path)
    if (next === 'unknown' || next === state) return
    state = next
    const current = ++request
    if (next === null) changes.base = null
    // The file is as in the index, and the text is as in the file. Both share their memory.
    else if (next === 'clean' && !dirty()) changes.base = document.text
    else
      // Ignored files count as clean as well, and git has no text for them.
      void (next === 'clean' ? source.saved(path) : source.original(path)).then(
        text => {
          if (request !== current) return
          changes.base = text === null ? null : Text.of(text.replace(/\r\n?/g, '\n'))
        },
        () => {
          // The next status tries again.
          if (request === current) state = undefined
        }
      )
  }

  /** A clean file that was loaded again is probably still clean, which git then has to confirm. */
  const rebase = () => {
    isQueued = false
    if (isStopped || state !== 'clean' || document.text === changes.base || dirty()) return
    request++
    changes.base = document.text
    state = undefined
    source.refresh()
  }

  const unsubscribe = source.subscribe(resolve)
  const stopEdits = document.subscribe(update => {
    if (state !== 'clean' || isQueued || !update.changes.length) return
    isQueued = true
    // Whether the file is dirty is only known after the edit.
    queueMicrotask(rebase)
  })
  resolve()
  return () => {
    isStopped = true
    request++
    unsubscribe()
    stopEdits()
  }
}

function changeMenu(
  { view, isReadOnly }: CodeEditor,
  markers: ChangeMarkers
): EditorMenuGroup | null {
  if (!markers.changes.length) return null
  const { currentIndex, shownIndex } = markers
  const focused = (run: () => unknown) => () => {
    view.focus()
    run()
  }
  return {
    id: 'editor-git',
    submenu: { title: 'Changes', icon: 'i-lucide-git-compare' },
    actions: [
      {
        id: 'editor.nextChange',
        title: 'Next Change',
        icon: 'i-lucide-arrow-down-to-line',
        defaultKeybind: { key: 'F5', alt: true },
        run: focused(() => markers.go(1))
      },
      {
        id: 'editor.previousChange',
        title: 'Previous Change',
        icon: 'i-lucide-arrow-up-to-line',
        defaultKeybind: { key: 'F5', alt: true, shift: true },
        run: focused(() => markers.go(-1))
      },
      {
        id: 'editor.showChange',
        title: currentIndex >= 0 && currentIndex === shownIndex ? 'Hide Change' : 'Show Change',
        icon: 'i-lucide-diff',
        disabled: currentIndex < 0,
        run: focused(() => markers.toggle())
      },
      {
        id: 'editor.revertChange',
        title: 'Revert Change',
        icon: 'i-lucide-undo-dot',
        disabled: isReadOnly || currentIndex < 0,
        run: focused(() => markers.revert())
      }
    ]
  }
}
