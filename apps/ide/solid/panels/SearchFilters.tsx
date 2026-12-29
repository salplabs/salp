import { createSignal } from 'solid-js'
import { Icon, TagsInput } from '@salpland/ui'
import type { Search } from '../runtime/panels/search'

const tokens = (value: string) =>
  value
    .split(',')
    .map(pattern => pattern.trim())
    .filter(Boolean)

/** An unfinished pattern stays here; the search gets those that were added. */
export function SearchFilters(props: { search: Search }) {
  // Another project starts with empty fields.
  const [includeQuery, setIncludeQuery] = createSignal(() => (props.search.revision(), ''))
  const [excludeQuery, setExcludeQuery] = createSignal(() => (props.search.revision(), ''))
  return (
    <div class="flex min-w-0 flex-col gap-1.5">
      <TagsInput
        size="sm"
        ariaLabel="Files to include"
        value={tokens(props.search.settings.include)}
        onValueChange={patterns => props.search.update({ include: patterns.join(', ') })}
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
        value={tokens(props.search.settings.exclude)}
        onValueChange={patterns => props.search.update({ exclude: patterns.join(', ') })}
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
