export const agentStyles = {
  busyIcon: 'animate-spin motion-reduce:animate-none',
  label: 'max-w-80 truncate',
  shortcuts: 'ms-1 inline-flex shrink-0 items-center gap-0.5 text-[var(--salp-text-muted)]',
  // Content insets match the quick open palette: 18px text gutters and a divided footer.
  panel:
    'salp-agent-panel relative flex max-h-[min(80dvh,48rem)] min-h-0 flex-col overflow-hidden text-[var(--salp-text)] outline-none',
  panelComposer: 'shrink-0 p-2',
  composer:
    'salp-agent-composer relative flex shrink-0 flex-col gap-1.5 rounded-xl border border-[var(--salp-border)] bg-[color-mix(in_srgb,var(--salp-surface-elevated)_50%,var(--salp-surface))] px-3 py-2 transition-colors focus-within:border-[var(--salp-input-focus-border)]',
  composerToolbar: 'flex flex-wrap items-center gap-1',
  body: 'flex min-h-0 flex-auto flex-col overflow-y-auto overscroll-contain',
  bodyContent: 'flex min-w-0 flex-col gap-3 px-[1.125rem] pt-4 pb-1 [&>*]:shrink-0',
  // Shrinks below its fitted height so a short frame scrolls the reply instead of clipping the composer.
  fitBody: 'flex-initial [scrollbar-gutter:stable]',
  grip: 'absolute! inset-x-1/3 top-0.5 h-1.5 rounded-full focus-visible:bg-transparent! data-[resizing]:bg-transparent!',
  workspace: 'salp-agent-workspace flex h-full min-h-0 min-w-0 flex-col bg-[var(--salp-surface)]',
  workspaceHeader:
    'flex min-h-12 shrink-0 items-center gap-3 border-b border-[var(--salp-border)] px-[1.125rem] py-2.5',
  workspaceTranscript: 'relative flex min-h-0 min-w-0 flex-1 flex-col',
  workspaceDock:
    'relative mx-auto flex max-h-[65%] min-h-0 w-full max-w-[calc(48rem+2rem)] shrink-0 flex-col gap-2 px-4 pb-4 pt-1 before:pointer-events-none before:absolute before:inset-x-0 before:-top-8 before:h-8 before:bg-[linear-gradient(to_bottom,transparent,var(--salp-surface))]',
  workspaceContext: 'flex min-h-0 flex-auto flex-col gap-2 overflow-y-auto [&>*]:shrink-0',
  queued:
    'salp-agent-queued flex min-w-0 shrink-0 items-center gap-2 rounded-xl border border-dashed border-[var(--salp-border)] bg-[color-mix(in_srgb,var(--salp-surface-muted)_70%,transparent)] px-3 py-2 text-xs text-[var(--salp-text-muted)]',
  footer:
    'flex min-h-10 shrink-0 items-center gap-3 border-t border-[var(--salp-divider-color)] ps-[1.125rem] pe-2 text-2xs text-[var(--salp-text-muted)]',
  header: 'salp-agent-header flex min-w-0 flex-1 items-center gap-3',
  headerCopy: 'min-w-0 flex-1',
  headerTitle: 'truncate text-sm font-medium tracking-tight text-[var(--salp-text-highlighted)]',
  headerStatus:
    'mt-0.5 flex min-w-0 items-center gap-1.5 truncate text-xs text-[var(--salp-text-muted)]',
  headerActions: 'flex shrink-0 items-center gap-1',
  statusDot: 'size-1.5 shrink-0 rounded-full',
  prompt:
    'salp-agent-prompt ms-auto max-w-full rounded-2xl rounded-br-md border border-[var(--salp-border)] bg-[var(--salp-surface-muted)] px-3.5 py-2 text-sm leading-relaxed wrap-anywhere whitespace-pre-wrap text-[var(--salp-text-highlighted)] motion-safe:animate-[salp-rise-in_var(--salp-motion-slow)_var(--salp-ease-out)]',
  turn: 'salp-agent-turn salp-hover-scope flex min-w-0 flex-col gap-2 motion-safe:animate-[salp-rise-in_var(--salp-motion-slow)_var(--salp-ease-out)]',
  // Rows of work read as one list.
  turnBody: 'flex min-w-0 flex-col gap-2 [&>[data-outcome]+[data-outcome]]:-mt-2',
  turnActions: 'salp-hover-actions -ms-1 -mt-1 flex flex-wrap gap-0.5',
  tool: 'salp-agent-tool flex min-w-0 flex-col',
  // Bleeds into the gutter so tool icons line up with the reply text.
  toolRow:
    '-mx-1.5 flex min-h-7 min-w-0 items-center gap-1.5 rounded-lg px-1.5 py-0.5 text-xs text-[var(--salp-text-muted)] transition-colors hover:bg-[var(--salp-state-hover)] motion-safe:animate-[salp-rise-in_var(--salp-motion-slow)_var(--salp-ease-out)]',
  toolTrigger:
    'inline-flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md border-0 bg-transparent p-0 text-start text-xs font-normal text-[var(--salp-text-muted)] outline-none focus-visible:bg-[var(--salp-tab-focus)] focus-visible:shadow-[var(--salp-shadow-raised)] disabled:cursor-default',
  toolIcon: 'shrink-0',
  toolLabel: 'min-w-0 truncate',
  toolMeta: 'ms-auto flex min-w-0 shrink items-center gap-1.5 text-[var(--salp-text-dimmed)]',
  toolPath:
    'min-w-0 cursor-pointer truncate rounded border-0 bg-transparent p-0 font-mono text-2xs text-[var(--salp-text-dimmed)] outline-none hover:text-[var(--salp-text-highlighted)] hover:underline underline-offset-2 focus-visible:text-[var(--salp-text-highlighted)] focus-visible:underline',
  toolDetail:
    'ms-6 space-y-2 border-s border-[var(--salp-divider-color)] py-1 ps-3 text-xs text-[var(--salp-text-muted)]',
  chip: 'salp-agent-chip inline-flex max-w-full items-center gap-1.5 rounded-full border border-[var(--salp-border)] bg-[var(--salp-surface)] px-2 py-0.5 text-2xs text-[var(--salp-text-toned)]',
  chipRemove:
    'grid size-4 shrink-0 place-items-center rounded-full text-[var(--salp-text-dimmed)] transition-colors hover:bg-[var(--salp-state-hover)] hover:text-[var(--salp-text-highlighted)]',
  chipRow: 'flex flex-wrap gap-1.5',
  welcome: 'salp-agent-welcome mx-auto flex max-w-xl flex-col gap-4 px-6 py-16',
  welcomeTitle: 'text-[1.75rem] font-semibold tracking-tight text-[var(--salp-text-highlighted)]',
  welcomeCopy: 'max-w-prose text-sm leading-relaxed text-[var(--salp-text-muted)]',
  welcomeStarters: 'flex flex-wrap gap-2 pt-1',
  starter:
    'salp-agent-starter max-w-full cursor-pointer rounded-xl border border-[var(--salp-border)] bg-[var(--salp-surface)] px-3 py-2 text-start text-xs leading-snug text-[var(--salp-text-toned)] transition-colors hover:border-[var(--salp-border-accented)] hover:bg-[var(--salp-state-hover)] hover:text-[var(--salp-text-highlighted)] focus-visible:bg-[var(--salp-tab-focus)] focus-visible:shadow-[var(--salp-shadow-raised)] outline-none',
  request:
    'salp-agent-request space-y-3 rounded-2xl border border-[var(--salp-border)] bg-[color-mix(in_srgb,var(--salp-surface-elevated)_40%,var(--salp-surface))] p-4 shadow-[var(--salp-shadow-raised)]',
  transcript:
    'salp-agent-transcript mx-auto w-full max-w-3xl space-y-6 text-sm text-[var(--salp-text)]',
  message: 'salp-agent-message select-text'
} as const
