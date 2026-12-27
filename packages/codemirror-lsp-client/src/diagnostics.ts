import type * as lsp from 'vscode-languageserver-protocol'
import type { Diagnostic as EditorDiagnostic } from '@codemirror/lint'
import { forEachDiagnostic, setDiagnostics } from '@codemirror/lint'
import { ChangeSet, type ChangeDesc, type Text } from '@codemirror/state'
import { ViewPlugin, ViewUpdate, type EditorView } from '@codemirror/view'
import { LSPPlugin } from './plugin'
import { openExternalLink } from './documentation'
import type { LSPClient, LSPClientExtension } from './client'
import type { WorkspaceFile } from './workspace'

function toSeverity(sev: lsp.DiagnosticSeverity) {
  return sev == 1 ? 'error' : sev == 2 ? 'warning' : sev == 3 ? 'info' : 'hint'
}

// A batch shares one mapping for every diagnostic. Composing it once per edit
// preserves exact LSP spans without walking the diagnostic list on each keypress.
// Lint markers alone are insufficient: newline-only diagnostics become point widgets.
type DiagnosticBatch = {
  changes: ChangeDesc
  attachment: object
  initializing: Promise<null>
}
const attachments = new WeakMap<LSPPlugin, object>()
const viewBatches = new WeakMap<EditorView, DiagnosticBatch>()
const rawDiagnostics = new WeakMap<
  EditorDiagnostic,
  { item: lsp.Diagnostic; batch: DiagnosticBatch }
>()

/** Return server diagnostics intersecting a current editor range, with current ranges. */
export function serverDiagnosticsAt(
  view: EditorView,
  from: number,
  to: number
): readonly lsp.Diagnostic[] {
  const plugin = LSPPlugin.get(view)
  if (!plugin) return []
  const result: lsp.Diagnostic[] = []
  // Lint drops markers whose text was deleted. Only offer actions for surviving
  // diagnostics, preserving opaque server data while updating their exact range.
  forEachDiagnostic(view.state, diagnostic => {
    const raw = rawDiagnostics.get(diagnostic)
    if (
      !raw ||
      raw.batch.attachment !== attachments.get(plugin) ||
      raw.batch.initializing !== plugin.client.initializing
    )
      return
    const start = raw.batch.changes.mapPos(diagnostic.from, 1)
    const end = Math.max(
      start,
      raw.batch.changes.mapPos(diagnostic.to, diagnostic.from == diagnostic.to ? 1 : -1)
    )
    if (from == to || start == end ? start <= to && end >= from : start < to && end > from) {
      result.push({
        ...raw.item,
        range: { start: plugin.toPosition(start), end: plugin.toPosition(end) }
      })
    }
  })
  return result
}

type PendingSync = {
  timer: ReturnType<typeof setTimeout>
  started: number
  views: Set<EditorView>
}
const pendingSyncs = new WeakMap<LSPClient, PendingSync>()
// Sync is incremental and the server debounces analysis itself, so the client
// only coalesces a burst of keystrokes into one notification. A longer client
// delay adds directly to the time until diagnostics appear.
const syncDelay = 30,
  maxSyncDelay = 100

const autoSync = ViewPlugin.fromClass(
  class {
    client: LSPClient | null = null
    constructor(readonly view: EditorView) {}
    update(update: ViewUpdate) {
      const batch = viewBatches.get(update.view)
      if (batch && update.docChanged) batch.changes = batch.changes.composeDesc(update.changes)
      const plugin = LSPPlugin.get(update.view)
      if (this.client && this.client !== plugin?.client) this.cancel()
      if (!update.docChanged || !plugin) return
      const client = (this.client = plugin.client)
      const pending = pendingSyncs.get(client)
      if (pending) clearTimeout(pending.timer)
      const started = pending?.started ?? Date.now()
      const views = pending?.views ?? new Set<EditorView>()
      views.add(update.view)
      const timer = setTimeout(
        () => {
          pendingSyncs.delete(client)
          client.sync()
        },
        Math.min(syncDelay, Math.max(0, maxSyncDelay - (Date.now() - started)))
      )
      pendingSyncs.set(client, { timer, started, views })
    }
    cancel() {
      const pending = this.client && pendingSyncs.get(this.client)
      if (pending && pending.views.delete(this.view) && !pending.views.size) {
        clearTimeout(pending.timer)
        pendingSyncs.delete(this.client!)
      }
      this.client = null
    }
    destroy() {
      this.cancel()
    }
  }
)

// LSP positions beyond the end of a line refer to its end. Ignore invalid
// line numbers or inverted ranges so one malformed diagnostic cannot prevent
// the remaining diagnostics from appearing.
function diagnosticPosition(doc: Text, position: lsp.Position): number | null {
  if (
    !Number.isInteger(position.line) ||
    position.line < 0 ||
    position.line >= doc.lines ||
    !Number.isInteger(position.character) ||
    position.character < 0
  )
    return null
  const line = doc.line(position.line + 1)
  return line.from + Math.min(position.character, line.length)
}

/** Help text Salp attaches to a diagnostic's `data`. */
function diagnosticHelp(item: lsp.Diagnostic): string | null {
  const help = (item.data as { help?: unknown } | null | undefined)?.help
  return typeof help == 'string' && help.trim() ? help : null
}

function documentationHref(item: lsp.Diagnostic): string | null {
  const href = item.codeDescription?.href
  return typeof href == 'string' && /^https?:\/\//i.test(href) ? href : null
}

function hasDetails(item: lsp.Diagnostic) {
  return !!(diagnosticHelp(item) || documentationHref(item) || item.relatedInformation?.length)
}

function locationLabel(location: lsp.Location) {
  const file = decodeURIComponent(location.uri.split('/').pop() || location.uri)
  return `${file}:${location.range.start.line + 1}:${location.range.start.character + 1}`
}

/** Select a related location, opening its file through the workspace when needed. */
async function revealLocation(view: EditorView, location: lsp.Location) {
  const plugin = LSPPlugin.get(view)
  if (!plugin) return
  const target =
    location.uri == plugin.uri
      ? view
      : await plugin.client.workspace.displayFile(location.uri, location.range.start)
  if (!target) return
  const doc = target.state.doc
  const anchor = diagnosticPosition(doc, location.range.start)
  if (anchor == null) return
  const head = diagnosticPosition(doc, location.range.end) ?? anchor
  target.dispatch({
    selection: { anchor, head: Math.max(anchor, head) },
    scrollIntoView: true,
    userEvent: 'select.diagnostic'
  })
  target.focus()
}

function renderDiagnostic(view: EditorView, item: lsp.Diagnostic, message: string): Node {
  const root = document.createElement('div')
  root.className = 'cm-lsp-diagnostic'
  const text = document.createElement('div')
  text.className = 'cm-lsp-diagnostic-message'
  text.textContent = message
  root.appendChild(text)
  const help = diagnosticHelp(item)
  if (help) {
    const node = document.createElement('div')
    node.className = 'cm-lsp-diagnostic-help'
    node.textContent = help
    root.appendChild(node)
  }
  if (item.relatedInformation?.length) {
    const list = document.createElement('ul')
    list.className = 'cm-lsp-diagnostic-related'
    for (const info of item.relatedInformation) {
      const entry = document.createElement('li')
      const link = document.createElement('button')
      link.type = 'button'
      link.className = 'cm-lsp-diagnostic-location'
      link.textContent = locationLabel(info.location)
      link.title = info.location.uri
      link.addEventListener('click', event => {
        event.preventDefault()
        void revealLocation(view, info.location)
      })
      entry.appendChild(link)
      if (info.message) entry.appendChild(document.createTextNode(` ${info.message}`))
      list.appendChild(entry)
    }
    root.appendChild(list)
  }
  const href = documentationHref(item)
  if (href) {
    const link = document.createElement('a')
    link.className = 'cm-lsp-diagnostic-docs'
    link.href = href
    link.rel = 'noopener noreferrer'
    link.addEventListener('click', event => {
      event.preventDefault()
      const plugin = LSPPlugin.get(view)
      if (plugin) openExternalLink(plugin, href)
    })
    link.textContent = item.code == null ? 'Documentation' : `Documentation for ${item.code}`
    root.appendChild(link)
  }
  return root
}

type Publication = {
  params: lsp.PublishDiagnosticsParams
  version: number
  initializing: Promise<null>
}

export type ServerDiagnosticsOptions = {
  /// Offer a "Quick fix" button in each diagnostic's tooltip. Called with the
  /// diagnostic's current range; the host requests and shows code actions.
  quickFix?: (view: EditorView, from: number, to: number) => void
}

export function serverDiagnostics(options: ServerDiagnosticsOptions = {}): LSPClientExtension {
  // File identity prevents diagnostics leaking across close/reopen (where a
  // workspace may reset versions), and allows closed documents to be collected.
  const published = new WeakMap<WorkspaceFile, Publication>()

  function editorDiagnostics(
    view: EditorView,
    params: lsp.PublishDiagnosticsParams
  ): EditorDiagnostic[] {
    const plugin = LSPPlugin.get(view)
    if (!plugin) return []
    let attachment = attachments.get(plugin)
    if (!attachment) attachments.set(plugin, (attachment = {}))
    const batch: DiagnosticBatch = {
      changes: ChangeSet.empty(view.state.doc.length),
      attachment,
      initializing: plugin.client.initializing
    }
    viewBatches.set(view, batch)
    const result: EditorDiagnostic[] = []
    for (const item of params.diagnostics) {
      const start = diagnosticPosition(plugin.syncedDoc, item.range.start)
      const end = diagnosticPosition(plugin.syncedDoc, item.range.end)
      if (start == null || end == null || end < start) continue
      const from = plugin.unsyncedChanges.mapPos(start, 1)
      const to = Math.max(from, plugin.unsyncedChanges.mapPos(end, start == end ? 1 : -1))
      const code = item.code == null ? '' : String(item.code)
      const message = typeof item.message == 'string' ? item.message : (item.message as any).value
      const diagnostic: EditorDiagnostic = {
        from,
        to,
        severity: toSeverity(item.severity ?? 1),
        message,
        renderMessage: hasDetails(item)
          ? target => renderDiagnostic(target, item, message)
          : undefined,
        actions: options.quickFix
          ? [
              {
                name: 'Quick fix',
                apply: (target, from, to) => options.quickFix!(target, from, to)
              }
            ]
          : undefined,
        source: [item.source, code].filter(Boolean).join(' · ') || undefined,
        markClass: item.tags?.includes(2 as lsp.DiagnosticTag)
          ? 'cm-diagnostic-deprecated'
          : item.tags?.includes(1 as lsp.DiagnosticTag)
            ? 'cm-diagnostic-unnecessary'
            : undefined
      }
      rawDiagnostics.set(diagnostic, { item, batch })
      result.push(diagnostic)
    }
    return result
  }

  function publishToView(view: EditorView, params: lsp.PublishDiagnosticsParams) {
    view.dispatch(setDiagnostics(view.state, editorDiagnostics(view, params)))
  }

  const replay = ViewPlugin.fromClass(
    class {
      destroyed = false
      constructor(readonly view: EditorView) {
        queueMicrotask(() => {
          if (this.destroyed) return
          const plugin = LSPPlugin.get(view)
          const file = plugin?.client.workspace.getFile(plugin.uri)
          const publication = file && published.get(file)
          if (
            plugin &&
            publication &&
            publication.version == file!.version &&
            publication.initializing === plugin.client.initializing
          ) {
            publishToView(view, publication.params)
          }
        })
      }
      destroy() {
        this.destroyed = true
        viewBatches.delete(this.view)
      }
    }
  )

  return {
    clientCapabilities: {
      textDocument: {
        publishDiagnostics: {
          versionSupport: true,
          relatedInformation: true,
          tagSupport: { valueSet: [1, 2] },
          codeDescriptionSupport: true,
          dataSupport: true
        }
      }
    },
    notificationHandlers: {
      'textDocument/publishDiagnostics': (client, params: lsp.PublishDiagnosticsParams) => {
        const file = client.workspace.getFile(params.uri)
        if (!file || (params.version != null && params.version != file.version)) return true
        // Cache only accepted diagnostics. Remember the receipt version even
        // when the server omits one, so replay cannot revive an obsolete result.
        published.set(file, { params, version: file.version, initializing: client.initializing })
        const view = file.getView()
        const views = file.getViews?.() ?? (view ? [view] : [])
        for (const view of views) publishToView(view, params)
        return true
      }
    },
    editorExtension: [autoSync, replay]
  }
}
