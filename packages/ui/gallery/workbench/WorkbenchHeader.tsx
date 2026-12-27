import { Badge, Divider, Icon, ToolbarButton } from '@salpland/ui'
import { useWorkbenchTheme } from './useWorkbenchTheme'
import { ThemeControls } from './ThemeControls'

export function WorkbenchHeader() {
  const theme = useWorkbenchTheme()
  return (
    <>
      <nav
        class="salp-gallery-nav sticky top-0 z-20 flex min-h-14 items-center justify-between gap-4 border-b border-[var(--salp-divider-color)] bg-[color-mix(in_srgb,var(--salp-surface)_90%,transparent)] px-[max(1.5rem,calc((100vw-76rem)/2))] py-3 backdrop-blur-lg"
        aria-label="Component workbench"
      >
        <a
          class="salp-gallery-brand inline-flex items-center gap-3 text-sm font-semibold text-[var(--salp-text-highlighted)] no-underline [&>span]:font-normal [&>span]:text-[var(--salp-text-muted)] [&>span]:max-md:hidden"
          href="/"
        >
          <Icon name="layers" size={28} />
          Salp
          <Divider orientation="vertical" decorative spacing="none" />
          <span>Interface</span>
        </a>
        <div class="salp-gallery-row flex flex-wrap items-center gap-2">
          <a
            class="inline-flex min-h-8 items-center rounded-md px-2.5 py-1 text-ui font-medium text-[var(--salp-text-muted)] transition-colors hover:bg-[var(--salp-surface-elevated)] focus-visible:bg-[var(--salp-state-hover)] focus-visible:text-[var(--salp-text-highlighted)] focus-visible:outline-none"
            href="http://127.0.0.1:3000"
          >
            Open local IDE
          </a>
          <ToolbarButton
            icon={theme.mode() === 'dark' ? 'sun' : 'moon'}
            label={`Use ${theme.mode() === 'dark' ? 'light' : 'dark'} theme`}
            variant="ghost"
            onClick={theme.toggleMode}
          />
        </div>
      </nav>
      <header class="salp-gallery-header mx-auto flex min-h-52 max-w-[88rem] items-center justify-between gap-8 px-6 py-12 max-md:min-h-0 max-md:flex-col max-md:items-start max-md:gap-5 max-md:py-8 [&_h1]:text-[clamp(1.75rem,4vw,2.5rem)] [&_h1]:leading-[1.15] [&_h1]:font-semibold [&_h1]:tracking-[-0.04em] [&_h1]:text-[var(--salp-text-highlighted)] [&_p]:mt-3 [&_p]:max-w-xl [&_p]:text-sm [&_p]:leading-6 [&_p]:text-[var(--salp-text-muted)]">
        <div>
          <h1>Component workbench</h1>
          <p>
            Controls, surfaces, and navigation for Salp. Shared by editors and extensions, with the
            same states, spacing, and keyboard behavior.
          </p>
        </div>
        <div class="salp-gallery-stats flex flex-wrap gap-2 self-end pb-1 max-md:self-start">
          <Badge variant="outline" icon="check">
            Keyboard ready
          </Badge>
          <Badge variant="outline" icon="palette">
            Theme aware
          </Badge>
        </div>
      </header>
      <ThemeControls theme={theme} />
    </>
  )
}
