import { createEffect, createMemo, createSignal } from 'solid-js'
import { Icon, TagsInput } from '@salpland/ui'
import type { SearchPanelCommands, SearchPanelSnapshot } from './contracts'

/** Keep drafts local; only committed patterns enter the existing debounced search owner. */
export function SearchFilters(props: {
  state: SearchPanelSnapshot
  commands: SearchPanelCommands
}) {
  const [includeQuery, setIncludeQuery] = createSignal('')
  const [excludeQuery, setExcludeQuery] = createSignal('')
  const revision = createMemo(() => props.state.revision)
  const tokens = (value: string) =>
    value
      .split(',')
      .map(pattern => pattern.trim())
      .filter(Boolean)
  createEffect(revision, () => {
    setIncludeQuery('')
    setExcludeQuery('')
  })
  return (
    <div class="flex min-w-0 flex-col gap-1.5">
      <TagsInput
        size="sm"
        ariaLabel="Files to include"
        value={tokens(props.state.include)}
        onValueChange={patterns => props.commands.update({ include: patterns.join(', ') })}
        query={includeQuery()}
        onQueryChange={setIncludeQuery}
        placeholder="e.g. BP/** or *.json"
        description={false}
        leading={
          <span class="flex items-center gap-1.5">
            <Icon name="i-lucide-folder-check" />
            <span class="text-2xs font-medium">Include</span>
          </span>
        }
      />
      <TagsInput
        size="sm"
        ariaLabel="Files to exclude"
        value={tokens(props.state.exclude)}
        onValueChange={patterns => props.commands.update({ exclude: patterns.join(', ') })}
        query={excludeQuery()}
        onQueryChange={setExcludeQuery}
        placeholder="e.g. **/generated/**"
        description={false}
        leading={
          <span class="flex items-center gap-1.5">
            <Icon name="i-lucide-folder-x" />
            <span class="text-2xs font-medium">Exclude</span>
          </span>
        }
      />
      <p class="text-3xs leading-relaxed text-[var(--salp-text-muted)]">
        Enter or comma adds a file/folder pattern. Include limits the search; Exclude skips matches.
      </p>
    </div>
  )
}
