import { createSignal, For, onSettled } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Icon } from '@salplabs/ui'

type GalleryCategory = { id: string; label: string; icon: string; description: string }

export const GALLERY_CATEGORIES: readonly GalleryCategory[] = [
  {
    id: 'actions',
    label: 'Actions',
    icon: 'mouse-pointer-click',
    description: 'Buttons, toggles, split actions and command lists.'
  },
  {
    id: 'inputs',
    label: 'Inputs',
    icon: 'text-cursor-input',
    description: 'Fields, pickers, value editors and color controls.'
  },
  {
    id: 'feedback',
    label: 'Feedback',
    icon: 'bell',
    description: 'Status, empty and loading states, and notifications.'
  },
  {
    id: 'data',
    label: 'Lists & data',
    icon: 'list-tree',
    description: 'Lists, trees, files, logs and the terminal.'
  },
  {
    id: 'overlays',
    label: 'Overlays',
    icon: 'layers',
    description: 'Dialogs, popovers, menus and morphing panels.'
  },
  {
    id: 'layout',
    label: 'Layout & windows',
    icon: 'layout-panel-left',
    description: 'Panels, tabs, collapsibles, windows and editor chrome.'
  },
  {
    id: 'studio',
    label: 'Studio',
    icon: 'box',
    description: 'Viewport, inspector, timeline and node graph building blocks.'
  },
  {
    id: 'agent',
    label: 'Agent',
    icon: 'sparkles',
    description: 'Agent threads, the summon pill and conversations.'
  }
]

const reducedMotion = () =>
  typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches

/** Jump links that follow the reader: the section nearest the top of the viewport stays highlighted. */
export function GalleryNav() {
  const [active, setActive] = createSignal(GALLERY_CATEGORIES[0]!.id)
  onSettled(() => {
    if (typeof IntersectionObserver !== 'function') return
    const visible = new Set<string>()
    const observer = new IntersectionObserver(
      entries => {
        for (const entry of entries) {
          if (entry.isIntersecting) visible.add(entry.target.id)
          else visible.delete(entry.target.id)
        }
        const first = GALLERY_CATEGORIES.find(category => visible.has(category.id))
        if (first) setActive(first.id)
      },
      { rootMargin: '-72px 0px -55% 0px' }
    )
    for (const category of GALLERY_CATEGORIES) {
      const section = document.getElementById(category.id)
      if (section) observer.observe(section)
    }
    return () => observer.disconnect()
  })
  const jump = (event: MouseEvent, id: string) => {
    const section = document.getElementById(id)
    if (!section) return
    event.preventDefault()
    setActive(id)
    section.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'start' })
    history.replaceState(null, '', `#${id}`)
  }
  return (
    <nav
      aria-label="Gallery sections"
      class="salp-gallery-sections sticky top-[4.5rem] z-10 self-start max-lg:top-14 max-lg:-mx-6 max-lg:border-b max-lg:border-[var(--salp-divider-color)] max-lg:bg-[color-mix(in_srgb,var(--salp-surface-muted)_92%,transparent)] max-lg:px-6 max-lg:py-2 max-lg:backdrop-blur-md"
    >
      <p class="mb-2 px-2.5 text-2xs font-medium text-[var(--salp-text-dimmed)] max-lg:hidden">
        Sections
      </p>
      <ul class="flex flex-col gap-0.5 max-lg:flex-row max-lg:overflow-x-auto max-lg:[scrollbar-width:none]">
        <For each={GALLERY_CATEGORIES}>
          {category => (
            <li class="shrink-0">
              <a
                href={`#${category.id}`}
                onClick={event => jump(event, category.id)}
                aria-current={active() === category.id ? 'location' : undefined}
                class="group/section flex h-8 items-center gap-2 rounded-md px-2.5 text-ui text-[var(--salp-text-muted)] no-underline transition-[background-color,color,box-shadow] duration-[var(--salp-motion-normal)] ease-[var(--salp-ease)] hover:bg-[var(--salp-state-hover)] hover:text-[var(--salp-text-highlighted)] aria-[current]:bg-[var(--salp-surface)] aria-[current]:text-[var(--salp-text-highlighted)] aria-[current]:shadow-[var(--salp-shadow-raised)]"
              >
                <Icon
                  name={category.icon}
                  size={15}
                  class="text-[var(--salp-text-dimmed)] transition-colors duration-[var(--salp-motion-normal)] group-aria-[current]/section:text-[var(--salp-accent)]"
                />
                <span class="truncate">{category.label}</span>
              </a>
            </li>
          )}
        </For>
      </ul>
    </nav>
  )
}

export function GallerySection(props: { id: string; children: JSX.Element }) {
  const category = GALLERY_CATEGORIES.find(entry => entry.id === props.id)!
  return (
    <section
      id={category.id}
      aria-labelledby={`${category.id}-title`}
      class="salp-gallery-section scroll-mt-20 max-lg:scroll-mt-28"
    >
      <header class="mb-3 flex items-baseline gap-3 px-1">
        <h2
          id={`${category.id}-title`}
          class="text-base font-semibold tracking-[-0.015em] text-[var(--salp-text-highlighted)]"
        >
          {category.label}
        </h2>
        <p class="truncate text-xs text-[var(--salp-text-muted)]">{category.description}</p>
      </header>
      <div class="salp-gallery-grid grid grid-cols-2 gap-5 max-md:grid-cols-1">
        {props.children}
      </div>
    </section>
  )
}
