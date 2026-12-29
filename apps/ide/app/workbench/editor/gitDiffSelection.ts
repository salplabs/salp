import type { ProjectGit } from '@salpland/ide-runtime/protocol'

/** Project-owned operations used by a diff session. */
export type GitEditorContext = {
  git: ProjectGit
  changed: (worktree: boolean) => Promise<void>
  guard: (operation: () => Promise<void>) => Promise<boolean>
  editSource?(
    path: string
  ): Promise<import('../resources/editorResources').DocumentResource<unknown> | undefined>
  openSource: (path: string) => unknown
}

type SelectablePatchHunk = {
  header: string
  lines: Array<{ number: number; text: string; changed: boolean }>
}

export function selectablePatchHunks(patch: string): SelectablePatchHunk[] {
  const hunks: SelectablePatchHunk[] = []
  // A file-level add/delete/rename or mode transition must be staged atomically.
  if (
    /^(?:new file |deleted file |old mode |new mode |rename |copy |GIT binary)|^index .*160000/m.test(
      patch
    )
  )
    return []
  let hunk: SelectablePatchHunk | undefined
  patch.split('\n').forEach((text, index) => {
    if (text.startsWith('@@ ')) {
      hunk = { header: text, lines: [] }
      hunks.push(hunk)
    } else if (hunk && /^[ +\\-]/.test(text)) {
      hunk.lines.push({ number: index + 1, text, changed: /^[+-]/.test(text) })
    }
  })
  return hunks
}

export function toggleHunkSelection(
  selected: ReadonlySet<number>,
  hunk: SelectablePatchHunk
): Set<number> {
  const next = new Set(selected)
  const lines = hunk.lines.filter(line => line.changed)
  const remove = lines.every(line => next.has(line.number))
  for (const line of lines) {
    if (remove) next.delete(line.number)
    else next.add(line.number)
  }
  return next
}
