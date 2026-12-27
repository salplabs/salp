import {
  createEffect,
  createMemo,
  createRoot,
  createSignal,
  onCleanup,
  onSettled,
  deep as storeSnapshot,
  untrack
} from 'solid-js'
import {
  applyFormEditToSource,
  applyFormEditToFrozenValue,
  formEditTarget,
  formIssuesFromLsp,
  humanizeKey,
  isJsonObject,
  type FormEdit,
  type FormIssue
} from '@salpland/editor-json-form'
import {
  escapePointerSegment,
  parentPointerOf,
  pointerSegments,
  valueAtPointer
} from '@salpland/json-source'
import { createEditorPanelLayout } from '../../../app/workbench/panels/createEditorPanelLayout'
import { JSON_FORM_PANEL_DESCRIPTORS } from '../../../app/features/json-form/jsonFormPanels'
import { jsonFormViewState } from '../../../app/features/json-form/jsonFormViewState'
import { expandedGroupPointers } from '../../../app/features/json-form/jsonSchemaModel'
import type { EditorPaneHandle } from '../../../app/workbench/editor/editorRegistry'
import type { JsonFormHandle } from './types'
import type { JsonDocumentSnapshot, JsonModelPorts } from './jsonModelPorts'
import type { JsonVisualModel, JsonVisualSnapshot } from './contracts'
import { abortableDelay, useJsonSchemas } from './useJsonSchemas'
import { useJsonTransformers } from './useJsonTransformers'
import { createJsonSnapshotProjection } from './jsonSnapshotProjection'

const container = (value: unknown) => value !== null && typeof value === 'object'
/** Solid owns every presentation cell. Document writes use the canonical resource. */
export function createJsonVisualModel(ports: JsonModelPorts) {
  const native = createRoot(dispose => {
    let disposed = false,
      form: JsonFormHandle | null = null,
      header: HTMLElement | undefined,
      element: HTMLElement | undefined
    const initial = jsonFormViewState(ports.viewState)
    const listeners = new Set<() => void>()
    const [document, setDocument] = createSignal(ports.initial, { ownedWrite: true })
    // Copying/freezing a private graph pays off only once whole-document clones
    // are material. Small files keep the original mutable snapshot/edit path.
    const [expansion, setExpansion] = createSignal(
      { expanded: initial.expanded, collapsed: initial.collapsed },
      { ownedWrite: true }
    )
    const [selected, setSelected] = createSignal(initial.selectedPointer, { ownedWrite: true })
    const [query, setQuery] = createSignal(initial.query, { ownedWrite: true })
    const [focus, setFocus] = createSignal(initial.focus, { ownedWrite: true })
    const [showKeys, setShowKeys] = createSignal(initial.showKeys, { ownedWrite: true })
    const [showAll, setShowAll] = createSignal(initial.showAllOptional, { ownedWrite: true })
    const [status, setStatus] = createSignal<string | null>(null, { ownedWrite: true })
    const [optimistic, setOptimistic] = createSignal<{
      value: unknown
    } | null>(null, { ownedWrite: true })
    const layout = createEditorPanelLayout(
      () => JSON_FORM_PANEL_DESCRIPTORS,
      initial.panels,
      { cache: ports.panelCache },
      initial.panels
    )
    const panels = createMemo(() => storeSnapshot(layout.state))
    const current = () => !disposed && ports.current()
    // Preserve null scalar values during optimistic commits.
    const displayValue = createMemo(() => (optimistic() ? optimistic()!.value : document().value))
    const activeFocus = createMemo(() => {
      let pointer = focus()
      while (pointer && !container(valueAtPointer(displayValue(), pointer)))
        pointer = parentPointerOf(pointer)
      return pointer
    })
    const [filter, setFilter] = createSignal(initial.query, { ownedWrite: true })
    const deferredQuery = createMemo(() => {
      const text = query(),
        abort = new AbortController()
      // Query is an async dependency; disposing/replacing its computation cancels it.
      onCleanup(() => abort.abort())
      return text === untrack(filter) ? text : abortableDelay(120, abort.signal).then(() => text)
    })
    createEffect(deferredQuery, text => {
      setFilter(text)
    })
    const searching = createMemo(() => !!filter().trim())
    const pointers = createMemo(() => {
      if (searching()) return expandedGroupPointers(document().value, expansion(), 2)
      const pointer = activeFocus(),
        list = ['']
      let ancestor = pointer
      while (ancestor) {
        list.push(ancestor)
        ancestor = parentPointerOf(ancestor)
      }
      const currentValue = valueAtPointer(displayValue(), pointer)
      if (Array.isArray(currentValue)) list.push(`${pointer}/*`)
      const children = Array.isArray(currentValue)
        ? currentValue.map((child, index) => [String(index), child] as const)
        : container(currentValue)
          ? Object.entries(currentValue as Record<string, unknown>)
          : []
      for (const [key] of children.filter(([, child]) => isJsonObject(child)).slice(0, 24))
        list.push(`${pointer}/${escapePointerSegment(key)}`)
      return list
    })
    const schemas = useJsonSchemas(() => ({
      connection: document().connection,
      uri: document().uri,
      source: document().source,
      value: displayValue(),
      pointers: pointers(),
      publishedDiagnostics: !!(document().workspace && document().uri)
    }))
    const transformers = useJsonTransformers(() => ({
      connection: document().connection,
      uri: document().uri,
      source: document().source
    }))
    const [waitExpired, setWaitExpired] = createSignal(false, { ownedWrite: true })
    onSettled(() => {
      const timer = setTimeout(() => setWaitExpired(true), 150)
      return () => clearTimeout(timer)
    })
    const [published, setPublished] = createSignal<ReturnType<typeof formIssuesFromLsp> | null>(
      null,
      { ownedWrite: true }
    )
    createEffect(
      () => ({ workspace: document().workspace, uri: document().uri }),
      ({ workspace, uri }) => {
        setPublished(null)
        if (!workspace || !uri) return
        const sync = () => {
          if (current()) setPublished(formIssuesFromLsp(workspace.diagnosticsFor(uri)))
        }
        sync()
        return workspace.onDiagnosticsChange(changed => {
          if (changed === uri) sync()
        })
      }
    )
    const issues = createMemo<ReadonlyMap<string, readonly FormIssue[]>>(
      () => published()?.issues ?? schemas.diagnostics()
    )
    const transformerIssues = createMemo(() => published()?.transformers ?? [])
    const diagnostics = createMemo(() => Object.fromEntries(issues()))
    const problemPointers = createMemo(() => [...issues().keys()].sort())
    const problemCount = createMemo(() =>
      [...issues().values()].reduce(
        (count, list) => count + list.length,
        transformerIssues().length
      )
    )
    const labelFor = (pointer: string): string => {
      if (!pointer) return ports.filePath.split('/').at(-1) || 'Document'
      const key = pointerSegments(pointer).at(-1)!
      return Array.isArray(valueAtPointer(displayValue(), parentPointerOf(pointer)))
        ? `Item ${Number(key) + 1}`
        : showKeys()
          ? key
          : schemas.schemaAt(pointer).title || humanizeKey(key)
    }
    const trailFor = (target: string) => {
      let pointer = ''
      const list = ['']
      for (const segment of pointerSegments(target)) {
        pointer += `/${escapePointerSegment(segment)}`
        list.push(pointer)
      }
      return list.map(pointer => ({ pointer, label: labelFor(pointer) }))
    }
    const trail = createMemo(() => trailFor(activeFocus()))
    // A navigation command can retire its view before Solid publishes its next
    // frame. Retain only that accepted intent until the graph catches up.
    let navigationIntent:
      | { focus: string; selectedPointer: string | null; query?: string }
      | undefined
    const persist = () =>
      untrack(() =>
        ports.persist({
          expanded: expansion().expanded,
          collapsed: expansion().collapsed,
          selectedPointer: selected(),
          query: query(),
          showAllOptional: showAll(),
          showKeys: showKeys(),
          focus: focus(),
          panels: layout.snapshot(),
          ...navigationIntent
        })
      )
    const commitNavigation = (
      nextFocus: string,
      nextSelection: string | null,
      nextQuery?: string
    ) => {
      navigationIntent = {
        focus: nextFocus,
        selectedPointer: nextSelection,
        ...(nextQuery !== undefined ? { query: nextQuery } : {})
      }
      setSelected(nextSelection)
      setFocus(nextFocus)
      if (nextQuery !== undefined) setQuery(nextQuery)
      persist()
    }
    createEffect(
      () => ({
        expansion: expansion(),
        selected: selected(),
        query: query(),
        showAll: showAll(),
        showKeys: showKeys(),
        focus: focus(),
        panels: panels()
      }),
      state => {
        if (
          navigationIntent &&
          state.focus === navigationIntent.focus &&
          state.selected === navigationIntent.selectedPointer &&
          (navigationIntent.query === undefined || state.query === navigationIntent.query)
        )
          navigationIntent = undefined
        if (current()) persist()
      },
      { defer: true }
    )
    let historySequence = 0,
      gestureGroup: string | null = null
    const historyOwner = crypto.randomUUID()
    const nextHistory = () => `json-form:${historyOwner}:${++historySequence}`
    const edit = async (change: FormEdit) => {
      if (!current() || untrack(document).readOnly) return
      const beforeValue = untrack(displayValue)
      const preview = applyFormEditToFrozenValue(projectSnapshot.document(beforeValue), change)
      const projection = preview !== null ? { value: preview } : null
      if (projection) {
        projectSnapshot.ownedDocument(projection.value)
        setOptimistic(projection)
      }
      let target: string | null = null
      try {
        const committed = await ports.transform(
          (source, parsed) => {
            if (!current() || untrack(document).readOnly) return null
            const next = applyFormEditToSource(source, change)
            if (next === null) {
              setStatus(
                change.kind === 'rename'
                  ? 'That name is already used here.'
                  : 'This change could not be applied to the file.'
              )
              return null
            }
            setStatus(null)
            const parent =
              change.kind === 'append' ? change.pointer : parentPointerOf(change.pointer)
            target = formEditTarget(change, valueAtPointer(parsed, parent))
            return next
          },
          { historyGroup: gestureGroup ?? nextHistory(), allowInvalid: true }
        )
        if (committed && current() && change.kind !== 'remove') setSelected(target)
      } catch (error) {
        if (current())
          setStatus(
            error instanceof Error ? error.message : 'This change could not be saved. Try again.'
          )
      } finally {
        if (untrack(optimistic) === projection) setOptimistic(null)
      }
    }
    const navigate = (pointer: string | null) =>
      untrack(() => {
        if (!current()) return
        const previousFocus = navigationIntent?.focus ?? activeFocus()
        if (pointer === null && !previousFocus) return
        commitNavigation(
          pointer ?? parentPointerOf(previousFocus),
          pointer === null ? previousFocus : null
        )
      })
    const revealProblem = (pointer: string) =>
      untrack(() => {
        if (!current()) return
        const opensGroup = !pointer || container(valueAtPointer(displayValue(), pointer))
        commitNavigation(
          opensGroup ? pointer : parentPointerOf(pointer),
          opensGroup ? null : pointer,
          ''
        )
        layout.activate('settings')
        queueMicrotask(() => {
          if (!current()) return
          if (opensGroup)
            (header?.closest<HTMLElement>('[data-json-form-viewport]') ?? header)?.scrollTo?.({
              top: 0
            })
          else form?.reveal(pointer)
        })
      })
    let problemCursor = -1,
      version = 0
    // Child schema arrivals must rebuild rows; selection and panel changes do not.
    const schemaVersion = createMemo(() => {
      schemas.entries()
      return ++version
    })
    const projectSnapshot = createJsonSnapshotProjection()
    const snapshot = createMemo<JsonVisualSnapshot>(() => ({
      documentKey: ports.documentKey,
      filePath: ports.filePath,
      readOnly: document().readOnly,
      source: document().source,
      value: displayValue(),
      schemaAvailable: schemas.available(),
      loading: schemas.initializing() && !waitExpired(),
      syntaxError: optimistic() ? null : document().syntaxError,
      status: status(),
      focus: activeFocus(),
      searching: searching(),
      scalar: displayValue() !== undefined && !container(displayValue()),
      trail: trail(),
      focusDescription: activeFocus()
        ? (schemas.schemaAt(activeFocus()).description ?? null)
        : null,
      focusIssues: searching() ? [] : (issues().get(activeFocus()) ?? []),
      diagnostics: diagnostics(),
      transformers: transformers.value(),
      transformerIssues: transformerIssues(),
      problemCount: problemCount(),
      showKeys: showKeys(),
      showAllOptional: showAll(),
      query: query(),
      form: {
        schema: searching() ? schemas.root() : schemas.schemaAt(activeFocus()),
        value: searching() ? displayValue() : valueAtPointer(displayValue(), activeFocus()),
        pointer: searching() ? '' : activeFocus(),
        filter: filter(),
        expansion: expansion(),
        selectedPointer: selected(),
        version: schemaVersion()
      },
      panels: { descriptors: JSON_FORM_PANEL_DESCRIPTORS, state: panels() }
    }))
    createEffect(snapshot, () => {
      for (const listener of listeners) listener()
    })
    const panelCommands = {
      activate: (id: string) => {
        if (current()) layout.activate(id)
      },
      toggle: (id: string) => {
        if (current()) layout.toggle(id)
      },
      setOpen: (id: string, open: boolean) => {
        if (current()) layout.setOpen(id, open)
      },
      setCollapsed: (id: string, collapsed: boolean) => {
        if (current()) layout.setCollapsed(id, collapsed)
      },
      setSize: (id: string, size: number) => {
        if (current()) layout.setSize(id, size)
      },
      resetSize: (id: string) => {
        if (current()) layout.resetSize(id)
      },
      resizeEnd: () => {
        if (current()) layout.notifyResizeEnd()
      }
    }
    const model: JsonVisualModel = {
      getSnapshot: () => {
        const { value, form, ...metadata } = untrack(snapshot)
        const displayed = projectSnapshot.document(value)
        const { value: _focusedValue, ...formMetadata } = form
        // Metadata remains reactive; the focused value borrows the same owned
        // immutable document graph rather than cloning/reconciling it again.
        return {
          ...projectSnapshot(metadata),
          value: displayed,
          form: { ...projectSnapshot(formMetadata), value: valueAtPointer(displayed, form.pointer) }
        }
      },
      subscribe: listener => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
      commands: {
        commandForKey: ports.commandForKey,
        panels: panelCommands,
        edit: change => {
          void untrack(() => edit(change))
        },
        fix: fix => {
          void untrack(() => edit(fix.edit))
        },
        async editTransformers(change) {
          if (!current() || untrack(document).readOnly) return
          try {
            let stale = false
            const committed = await ports.transform(
              source => {
                if (!current()) return null
                const next = transformers.apply(change, source)
                stale = next === null
                return next
              },
              { historyGroup: nextHistory(), allowInvalid: true, deferParse: true }
            )
            if (current()) {
              setStatus(
                stale ? 'The comment at the top of the file changed. Try again in a moment.' : null
              )
              if (!committed) transformers.refresh()
            }
          } catch (error) {
            if (current()) {
              transformers.refresh()
              setStatus(error instanceof Error ? error.message : 'This change could not be saved.')
            }
          }
        },
        navigate,
        focus: pointer => {
          if (current()) {
            commitNavigation(pointer, navigationIntent?.selectedPointer ?? untrack(selected), '')
            layout.activate('settings')
          }
        },
        gesture: phase => {
          if (current()) gestureGroup = phase === 'start' ? nextHistory() : null
        },
        expansion: next => {
          if (current()) setExpansion(next)
        },
        select: pointer => {
          if (current()) setSelected(pointer)
        },
        observeRows: rows => {
          if (current()) schemas.observeRows(rows)
        },
        resolveSchema: (pointer, fallback) =>
          untrack(() => (current() ? schemas.resolve(pointer, fallback) : fallback)),
        schemaAt: pointer => untrack(() => schemas.schemaAt(pointer)),
        isLoading: pointer => untrack(() => current() && schemas.isLoading(pointer)),
        loadOptions: pointer =>
          current()
            ? schemas.loadOptions(pointer)
            : Promise.resolve({ items: [], isIncomplete: false }),
        codeOptions: (_pointer, language) => ports.codeOptions(language),
        attach: (next, nextHeader, nextElement) => {
          if (!current()) return () => {}
          form = next
          header = nextHeader
          element = nextElement
          return () => {
            if (form === next) {
              form = null
              header = undefined
              element = undefined
            }
          }
        },
        openSource: () => {
          if (current()) ports.openSource()
        }
      }
    }
    const handle: EditorPaneHandle = {
      panels: { toggle: panelCommands.toggle, snapshot: () => untrack(panels) },
      focusEditor: () =>
        element?.querySelector<HTMLElement>('[role="tree"]')?.focus({ preventScroll: true }),
      persistTransientState: persist,
      capabilities: {
        jsonForm: {
          runRowCommand: command => {
            if (current()) form?.runRowCommand(command)
          },
          canRunRowCommand: command => current() && (form?.canRunRowCommand(command) ?? false),
          query: () => untrack(query),
          setQuery: text => {
            if (current()) setQuery(text)
          },
          problemCount: () => untrack(problemCount),
          problems: () =>
            untrack(() => {
              const list = [...issues()].flatMap(([pointer, entries]) =>
                entries.map(issue => ({
                  pointer,
                  location: trailFor(pointer)
                    .slice(pointer ? 1 : 0)
                    .map(crumb => crumb.label)
                    .join(' › '),
                  message: issue.message,
                  severity: issue.severity
                }))
              )
              return [
                ...list,
                ...transformerIssues().map(issue => ({
                  pointer: '',
                  location: `@${issue.transformer}`,
                  message: issue.message,
                  severity: issue.severity
                }))
              ]
            }),
          revealProblem,
          nextProblem: () =>
            untrack(() => {
              const pointers = transformerIssues().length
                ? ['', ...problemPointers().filter(Boolean)]
                : problemPointers()
              if (pointers.length) {
                problemCursor = (problemCursor + 1) % pointers.length
                revealProblem(pointers[problemCursor]!)
              }
            }),
          showAllOptional: () => untrack(showAll),
          toggleShowAllOptional: () => {
            if (current()) setShowAll(previous => !previous)
          },
          showKeys: () => untrack(showKeys),
          toggleShowKeys: () => {
            if (current()) setShowKeys(previous => !previous)
          },
          openSource: model.commands.openSource
        }
      }
    }
    return {
      model,
      handle,
      layout,
      update(next: JsonDocumentSnapshot) {
        if (!current()) return
        // Canonical action projection may recreate props after a native notification.
        // Admit document/service changes only, rather than echoing that notification.
        const previous = untrack(document)
        if (
          Object.keys({ ...previous, ...next }).every(key =>
            Object.is(
              previous[key as keyof JsonDocumentSnapshot],
              next[key as keyof JsonDocumentSnapshot]
            )
          )
        )
          return
        // Hosts that publish changed source with a reused parsed object may
        // have changed that object. Ordinary new/optimistic identities stay shared.
        if (previous.source !== next.source && previous.value === next.value)
          projectSnapshot.invalidateDocument(next.value)
        setDocument(next)
      },
      dispose() {
        if (disposed) return
        persist()
        disposed = true
        listeners.clear()
        dispose()
      }
    }
  })
  return native
}
