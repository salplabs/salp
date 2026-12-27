import { createSignal, For, Show } from 'solid-js'
import {
  TooltipArea,
  Badge,
  Button,
  Input,
  InspectorSection,
  PropertyRow,
  SidebarNotice
} from '@salpland/ui'
import { ModelExpressionField } from './ModelExpressionField'
import type { LookCard } from './ModelLookShared'

const fileName = (path: string) => path.split('/').pop() ?? path

/**
 * Whether changing a controller changes other entities too (they are named),
 * or why it cannot change at all (it comes with the game); either way the
 * entity can get its own copy.
 */
export function OwnershipNotice(props: {
  target: { users: string[] } | { error: string } | undefined
  writable: boolean
  busy?: boolean
  /** Give the owner its own copy; none where a copy is not how it changes. */
  onDuplicate?: () => void
}) {
  const message = () => {
    const target = props.target
    if (!target) return null
    if ('error' in target) return target.error
    if (!target.users.length) return null
    const count = target.users.length
    return `Shared with ${count === 1 ? '1 other entity' : `${count} other entities`}. Changes affect ${count === 1 ? 'it' : 'them'} too.`
  }
  return (
    <Show when={props.writable && message()}>
      {text => (
        <SidebarNotice
          tone={props.target && 'error' in props.target ? 'warning' : 'neutral'}
          actions={
            <Show when={props.onDuplicate}>
              {duplicate => (
                <Button
                  size="xs"
                  variant="soft"
                  icon="copy"
                  loading={props.busy}
                  onClick={() => duplicate()()}
                >
                  Duplicate
                </Button>
              )}
            </Show>
          }
        >
          <span>{text()}</span>
          <Show when={props.target && 'users' in props.target ? props.target.users : null}>
            {users => (
              <ul aria-label="Also drawn by" class="m-0 mt-1 list-none p-0">
                <For each={users()}>
                  {user => (
                    <li class="truncate font-mono text-3xs">
                      <TooltipArea class="block truncate" content={user}>
                        {fileName(user)}
                      </TooltipArea>
                    </li>
                  )}
                </For>
              </ul>
            )}
          </Show>
        </SidebarNotice>
      )}
    </Show>
  )
}

/**
 * When a card draws, with its value now: a condition written in Molang (a
 * render controller's in its entity, a permutation's), or a fixed context
 * (`In the inventory`).
 */
export function LookDraws(props: {
  card: LookCard
  /** The condition, or null when it draws always. */
  condition: () => string | null
  /** Where it draws instead of a condition; the condition field hides. */
  context?: string
  /** The file the condition is written in, for completion. */
  filePath?: () => string | undefined
  editable?: () => boolean
  /** The badge: true now, false not now, null when the condition does not evaluate. */
  drawn: () => boolean | null
  commit?: (condition: string) => void
}) {
  return (
    <InspectorSection
      label="Draws"
      icon="eye"
      density="dense"
      collapsible
      actions={
        <Badge
          size="xs"
          variant="soft"
          tone={props.drawn() === null ? 'danger' : props.drawn() ? 'success' : 'default'}
          label={props.drawn() === null ? 'Error' : props.drawn() ? 'Showing' : 'Hidden'}
        />
      }
    >
      <Show
        when={!props.context}
        fallback={<p class="m-0 px-1 text-2xs text-[var(--salp-text-muted)]">{props.context}</p>}
      >
        <PropertyRow label="When">
          <ModelExpressionField
            label={`When ${props.card.id} draws`}
            identity={`${props.card.id}.when`}
            value={props.condition() ?? ''}
            placeholder="always"
            filePath={props.filePath?.()}
            disabled={!props.commit || !(props.editable?.() ?? props.card.editable())}
            onCommit={value => props.commit?.(value)}
          />
        </PropertyRow>
      </Show>
    </InspectorSection>
  )
}

/** A name field (a bone pattern, an instance): commits on Enter or leaving it, completes from `list`. */
export function NameField(props: {
  label: string
  value: string
  list: string
  disabled: boolean
  onCommit: (value: string) => void
}) {
  const [draft, setDraft] = createSignal<string | null>(null)
  const commit = () => {
    const next = draft()
    setDraft(null)
    if (next !== null && next.trim() && next !== props.value) props.onCommit(next.trim())
  }
  return (
    <Input
      ariaLabel={props.label}
      size="xs"
      class="w-24 shrink-0 font-mono"
      value={draft() ?? props.value}
      disabled={props.disabled}
      onValueChange={setDraft}
      inputProps={{
        list: props.list,
        onKeyDown: event => {
          if (event.key === 'Enter') commit()
          if (event.key === 'Escape') setDraft(null)
        },
        onBlur: commit
      }}
    />
  )
}
