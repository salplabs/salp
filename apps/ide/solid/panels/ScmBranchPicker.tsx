import { createEffect, createMemo, createSignal, onSettled, untrack } from 'solid-js'
import { CommandPalette } from '@salpland/ui'
import type { SourceControl } from '../runtime/panels/sourceControl'

// Git forbids colons in branch names, so this action cannot shadow a branch.
const CREATE_BRANCH = 'create:branch'

export function ScmBranchPicker(props: {
  scm: SourceControl
  mode: 'checkout' | 'delete' | null
  onClose: () => void
}) {
  const [query, setQuery] = createSignal('')
  const revision = () => props.scm.revision()
  let pending: { run: () => unknown; revision: number } | undefined
  let disposed = false
  createEffect(revision, () => {
    pending = undefined

    setQuery('')

    props.onClose()
  })
  createEffect(
    () => props.mode,
    () => {
      setQuery('')
    }
  )
  onSettled(() => () => {
    disposed = true

    pending = undefined
  })
  const items = createMemo(() => {
    const term = query().trim()
    const name = term.replace(/\s+/g, '-')
    return [
      ...(props.mode === 'checkout'
        ? [
            {
              id: CREATE_BRANCH,
              label: name ? `Create new branch “${name}”` : 'Create new branch…',
              description: `from ${props.scm.status()?.branch ?? 'HEAD'}`,
              icon: 'git-branch-plus',
              disabled: !name
            }
          ]
        : []),
      ...props.scm
        .branches()
        .filter(
          branch =>
            (props.mode !== 'delete' || !branch.current) &&
            branch.name.toLowerCase().includes(term.toLowerCase())
        )
        .map(branch => ({
          id: branch.name,
          label: branch.name,
          description: branch.subject,
          icon: branch.current ? 'check' : 'git-branch',
          disabled: props.scm.busy()
        }))
    ]
  })
  return (
    <CommandPalette
      open={props.mode !== null}
      onOpenChange={open => {
        if (!open) props.onClose()
      }}
      query={query()}
      onQueryChange={setQuery}
      title={props.mode === 'delete' ? 'Delete branch' : 'Switch or create branch'}
      placeholder="Select a branch or type a new name"
      items={items()}
      onSelect={id => {
        const { checkout, createBranch, deleteBranch } = props.scm
        const name = query().trim().replace(/\s+/g, '-')
        pending = {
          run:
            id === CREATE_BRANCH
              ? () => createBranch(name)
              : props.mode === 'delete'
                ? () => deleteBranch(id)
                : () => checkout(id),
          revision: untrack(revision)
        }
      }}
      onAfterClose={() => {
        const action = pending

        pending = undefined

        if (!disposed && action && untrack(revision) === action.revision) action.run()
      }}
    />
  )
}
