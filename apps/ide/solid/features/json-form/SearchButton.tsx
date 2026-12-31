import { createMemo, createSignal } from 'solid-js'
import { Button, Popover, QuickPick, type QuickPickSection } from '@salplabs/ui'

/** What a list shows at most. Whoever looks for something else types a part of its name. */
export const MOST_RESULTS = 40

type Search = (query: string) => readonly QuickPickSection[]

/** A button that adds something from a list with a search. The list is made when it opens. */
export function SearchButton(props: {
  label: string
  placeholder: string
  disabled?: boolean
  open: boolean
  onOpenChange(open: boolean): void
  ref?(button: HTMLButtonElement): void
  /** Called when the list opens. */
  load(): Search | Promise<Search>
  emptyText?: string
  onPick(id: string): void
}) {
  return (
    <Popover
      open={props.open}
      onOpenChange={props.onOpenChange}
      ariaLabel={props.placeholder}
      class="w-88 p-0!"
      renderTrigger={attributes => (
        <Button
          {...attributes}
          ref={[attributes.ref, props.ref]}
          size="xs"
          variant="ghost"
          icon="plus"
          class="-ms-2"
          disabled={props.disabled}
        >
          {props.label}
        </Button>
      )}
    >
      <SearchList {...props} />
    </Popover>
  )
}

function SearchList(props: Parameters<typeof SearchButton>[0]) {
  const [query, setQuery] = createSignal('')
  const search = createMemo<Search | null>(() => props.load(), { loadingValue: null })
  const sections = createMemo(() =>
    (search()?.(query().trim()) ?? []).filter(({ items }) => items.length)
  )
  return (
    <QuickPick
      // The popover has no more room than this, and only one of the two should scroll.
      class="max-h-[min(20rem,calc(var(--available-height)-2px))]"
      label={props.placeholder}
      listLabel={props.placeholder}
      placeholder={`${props.placeholder}…`}
      query={query()}
      onQueryChange={setQuery}
      sections={sections()}
      emptyText={search() ? props.emptyText : 'Loading…'}
      onSelect={({ id }) => {
        props.onPick(id)
        props.onOpenChange(false)
      }}
    />
  )
}
