import { createMemo, createSignal, onSettled } from 'solid-js'
import { CommandPalette } from '@salplabs/ui'
import { SiteProvider } from './SiteProvider'

type Entry = { title: string; href: string; section: string; description?: string }

/** Docs search with the IDE's command palette; opens from the header button or `/`. */
export default function DocsSearch(props: { entries: Entry[] }) {
  const [open, setOpen] = createSignal(false)
  const [query, setQuery] = createSignal('')

  const items = createMemo(() => {
    const terms = query().trim().toLowerCase().split(/\s+/).filter(Boolean)
    return props.entries
      .map(entry => ({
        entry,
        haystack: `${entry.title} ${entry.section} ${entry.description ?? ''}`.toLowerCase(),
        title: entry.title.toLowerCase()
      }))
      .filter(({ haystack }) => terms.every(term => haystack.includes(term)))
      .sort(
        (a, b) =>
          Number(terms.some(term => b.title.includes(term))) -
          Number(terms.some(term => a.title.includes(term)))
      )
      .slice(0, 30)
      .map(({ entry }) => ({
        id: entry.href,
        label: entry.title,
        description: entry.section,
        icon: 'file-text'
      }))
  })

  onSettled(() => {
    const button = document.getElementById('docs-search-button')
    const show = () => setOpen(true)
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      if (target?.closest('input, textarea, [contenteditable="true"]')) return
      if (
        event.key === '/' ||
        ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k')
      ) {
        event.preventDefault()
        setOpen(true)
      }
    }
    button?.addEventListener('click', show)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      button?.removeEventListener('click', show)
      document.removeEventListener('keydown', onKeyDown)
    }
  })

  return (
    <SiteProvider>
      <CommandPalette
        open={open()}
        onOpenChange={setOpen}
        query={query()}
        onQueryChange={setQuery}
        items={items()}
        onSelect={href => {
          window.location.href = href
        }}
        title="Search documentation"
        description="Search page titles and sections. Use the arrow keys to navigate."
        placeholder="Search the docs…"
        emptyText="No pages match."
        selectLabel="Open"
      />
    </SiteProvider>
  )
}
