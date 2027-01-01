import { onCleanup, onSettled } from '@solidjs/signals'

import { classifyBedrockFile } from '@salplabs/ide-runtime/browser'
import { fileImportDirectory } from '@salplabs/ide-runtime/browser/shell'
import { captureProjectOperation } from '~/utils/projectOperation'
import { ensureProjectParentDirectories } from '~/utils/projectAssetWriter'
import { dispatchWorkspaceMutations } from '~/utils/workspaceEvents'
import { nextAvailableCopyPath } from '~/utils/explorerClipboard'
import { PROJECT_ARCHIVE, type OpenedFile, type OpenedFileStore } from '~/utils/openedFiles'
import { takeDropHover, type SalpDropHover } from '~/workbench/editor/dnd'
import { filesFromDrop } from '~/utils/browserOpenedFiles'
import { listenFileLaunch, pickOpenedFiles } from '~/utils/fileLaunch'
import type { IdeDocuments } from './useIdeDocuments'
import type { useProjectWorkspace } from './useProjectWorkspace'
import type { NotificationSink } from '~/utils/notifications'

/**
 * External files (OS launches, drops, Open Files) default to `open`: they stay standalone and
 * keep their original save destination; the shared tab action imports them later.
 * `project` accepts only project archives.
 */
type IntakeIntent = 'import' | 'open' | 'project'
type DropZone = 'editor' | 'library'
/** Editor group and split side that an OS file drop landed on. */
type Placement = Pick<SalpDropHover, 'groupId' | 'mode'>
type IntakeContext = {
  isCurrent(): boolean
  placement?: Placement
  /** Imported copies replace this external tab instead of opening a new one. */
  adoptFrom?: string
}

export function useIdeFileIntake(options: {
  workspace: ReturnType<typeof useProjectWorkspace>
  documents: IdeDocuments
  files: OpenedFileStore
  toast: NotificationSink
  /** OS launches wait for initial catalog/project restore before choosing an owner. */
  initialWorkspaceReady?: Promise<void>
  packRoots(): Record<string, string>
  open(path: string, placement?: Placement): Promise<void>
  withDirtyGuard(action: () => Promise<void>): Promise<boolean>
  changed(path: string, source: string | null): Promise<void>
  refresh(): Promise<void>
}) {
  const { workspace, documents, files } = options
  let active = true
  let stopLaunch: (() => void) | undefined
  let tail = Promise.resolve()
  function report(error: unknown, intent?: IntakeIntent) {
    if (active && !(error instanceof DOMException && error.name === 'AbortError'))
      options.toast.add({
        title: intent === 'import' ? 'Could not import file' : 'Could not open or import file',
        description: error instanceof Error ? error.message : String(error),
        color: 'error'
      })
  }

  function captureContext(): IntakeContext {
    const project = workspace.currentProject()
    const controller = documents.controller
    return controller.captureOperation(
      () => active && workspace.currentProject() === project && documents.controller === controller
    )
  }
  /** Only the first dropped file splits; the rest open as tabs in that group. */
  function takePlacement(context: IntakeContext): Placement | undefined {
    const placement = context.placement
    if (placement) context.placement = { groupId: placement.groupId, mode: 'open' }
    return placement
  }
  function openAt(path: string, context: IntakeContext) {
    const placement = takePlacement(context)
    return placement ? options.open(path, placement) : options.open(path)
  }
  async function openOriginal(file: OpenedFile, context: IntakeContext) {
    const path = files.add(file)
    await openAt(path, context)
  }
  async function openOne(
    file: OpenedFile,
    destination: string | undefined,
    intent: IntakeIntent,
    context: IntakeContext
  ) {
    if (!context.isCurrent()) return
    if (intent === 'project' && !PROJECT_ARCHIVE.test(file.name)) {
      throw new Error(
        `${file.name} is not a project archive. Drop .brproject, .mcaddon, .mcpack, .mctemplate or .zip files here.`
      )
    }
    if (PROJECT_ARCHIVE.test(file.name)) {
      let handoff: IntakeContext | undefined
      await options.withDirtyGuard(async () => {
        if (!context.isCurrent()) return
        const bytes = await file.read()
        if (!context.isCurrent()) return
        const activated = await workspace.importArchive(file.name, bytes)
        if (active && activated && workspace.currentProject() === activated)
          handoff = captureContext()
      })
      return handoff
    }
    const operation = captureProjectOperation(workspace.currentProject, documents, () => active)
    if (!workspace.currentProject()) {
      await openOriginal(file, context)
      return
    }
    if (!operation) return
    // Native files already in this project open their existing document.
    const nativePath = file.path?.replace(/\\/g, '/')
    const root = operation.project.locationKey.replace(/\\/g, '/').replace(/\/+$/, '')
    if (
      intent === 'open' &&
      destination === undefined &&
      operation.project.origin === 'native' &&
      nativePath?.startsWith(`${root}/`)
    ) {
      await operation.run(() => openAt(nativePath.slice(root.length + 1), context))
      return
    }
    if (intent === 'open' && destination === undefined) {
      await openOriginal(file, context)
      return
    }
    const bytes = await operation.run(file.read)
    const source = /\.(?:jsonc?|mcfunction|[cm]?js|ts|molang|lang|txt)$/i.test(file.name)
      ? new TextDecoder().decode(bytes)
      : ''
    const fileType = await operation.run(() => classifyBedrockFile(file.name, source))
    const directory = destination ?? fileImportDirectory(fileType, file.name, options.packRoots())
    const name = file.name.split(/[\\/]/).pop() || 'Untitled'
    const path = await operation.run(() =>
      nextAvailableCopyPath(name, directory, 'file', operation.fs.exists)
    )
    await operation.run(() => ensureProjectParentDirectories(operation.fs, path))
    await operation.controller.write(path, async () => {
      operation.assertCurrent()
      await operation.fs.writeBytes(path, bytes)
      await dispatchWorkspaceMutations(
        {
          session: operation.project.session,
          fs: operation.fs,
          isCurrent: operation.isCurrent,
          notifyLsp: options.changed
        },
        [{ kind: 'add', path, content: source || undefined }]
      )
    })
    operation.assertCurrent()
    await operation.run(options.refresh)
    // Like vanilla imports, the external tab follows its copy; unsaved edits stay unsaved there.
    // A tab closed while the import ran has nothing to adopt, so the copy opens instead.
    operation.assertCurrent()
    if (!context.adoptFrom || !documents.adoptExternalPath(context.adoptFrom, path))
      await operation.run(() => openAt(path, context))
  }

  function acceptInContext(
    entries: readonly OpenedFile[],
    destination: string | undefined,
    intent: IntakeIntent,
    initial: IntakeContext
  ): Promise<void> {
    const pending = tail.then(async () => {
      let context = initial
      for (const file of entries) {
        if (!context.isCurrent()) return
        try {
          const handoff = await openOne(file, destination, intent, context)
          if (handoff) context = handoff
        } catch (error) {
          if (context.isCurrent()) report(error, intent)
        }
      }
    })
    tail = pending.catch(report)
    return tail
  }
  function accept(
    entries: readonly OpenedFile[],
    destination?: string,
    intent: IntakeIntent = 'open'
  ): Promise<void> {
    return acceptInContext(entries, destination, intent, captureContext())
  }
  async function pick(destination?: string, intent: IntakeIntent = 'open') {
    // Deliberate imports stay tied to the project that opened the picker.
    // Open-files rebinds after the dialog so empty-library restores cannot skip archives.
    const pinContext = destination !== undefined || intent === 'import'
    const projectAtClick = pinContext ? workspace.currentProject() : undefined
    const pinned = pinContext ? captureContext() : undefined
    let entries: OpenedFile[] = []
    try {
      // Open the picker on the click's user activation; restore can finish while it is open.
      entries = await pickOpenedFiles()
      await options.initialWorkspaceReady
      if (!active) return
      if (!pinContext) {
        await accept(entries, destination, intent)
        return
      }
      if (pinned!.isCurrent()) {
        await acceptInContext(entries, destination, intent, pinned!)
        return
      }
      // Controller rebinds during restore keep the same project; project switches cancel.
      if (workspace.currentProject() === projectAtClick) {
        await acceptInContext(entries, destination, intent, captureContext())
      }
    } catch (error) {
      report(error)
    } finally {
      files.finishIntake(entries, documents.groupStore.listTabs())
    }
  }
  // WebKit lists Files for in-page drags too, like an image or selected text, so those opt out.
  let internalDrag = false
  let internalDragEnd: ReturnType<typeof setTimeout> | undefined
  let activeZone: Element | null = null
  function hasFiles(event: DragEvent) {
    return !internalDrag && [...(event.dataTransfer?.types ?? [])].includes('Files')
  }
  const dropZones = '[data-salp-drop-zone], [data-salp-editor-group], .salp-code'
  /** The element a drop belongs to: onboarding is not a target, so the page beneath it is. */
  function dropElement(event: DragEvent): Element | null {
    if (!(event.target instanceof Element)) return null
    const through = '[data-drop-through]'
    if (!event.target.closest(through)) return event.target
    const { clientX: x, clientY: y } = event
    const beneath = document.elementsFromPoint(x, y).find(element => !element.closest(through))
    if (beneath?.closest(dropZones)) return beneath
    // A modal dialog makes the page inert, which hit testing skips.
    return (
      [...document.querySelectorAll(dropZones)].findLast(zone => {
        const { left, right, top, bottom } = zone.getBoundingClientRect()
        return zone.closest('[inert]') && x >= left && x < right && y >= top && y < bottom
      }) ?? null
    )
  }
  /** Only these regions accept OS files; the explorer owns its own folder targets. */
  function dropZone(event: DragEvent): { element: Element; zone: DropZone } | null {
    const dropped = dropElement(event)
    if (!dropped || dropped.closest('[data-salp-drop-zone="composer"]')) return null
    const library = dropped.closest('[data-salp-drop-zone="library"]')
    if (library) return { element: library, zone: 'library' }
    const editor = dropped.closest('[data-salp-editor-group], .salp-code')
    return editor ? { element: editor, zone: 'editor' } : null
  }
  function inExplorer(event: DragEvent) {
    return (
      event.target instanceof Element && !!event.target.closest('[data-salp-drop-zone="explorer"]')
    )
  }
  function highlight(element: Element | null) {
    if (activeZone === element) return
    activeZone?.removeAttribute('data-drop-active')
    activeZone = element
    activeZone?.setAttribute('data-drop-active', '')
  }
  function dragStart() {
    clearTimeout(internalDragEnd)
    internalDrag = true
  }
  function finishDrag() {
    clearDrag()
    clearTimeout(internalDragEnd)
    // WebKit may deliver dragend immediately before the matching drop.
    internalDragEnd = setTimeout(() => {
      internalDrag = false
    }, 0)
  }
  function dragOver(event: DragEvent) {
    if (!hasFiles(event)) return
    const target = dropZone(event)
    if (
      !target &&
      (inExplorer(event) ||
        (event.target instanceof Element &&
          event.target.closest('[data-salp-drop-zone="composer"]')))
    )
      return
    // Cancelling the event keeps the browser from navigating to a file dropped outside a target.
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = target ? 'copy' : 'none'
    // Editor groups show their own open/split hint from the drop monitor.
    highlight(target?.zone === 'library' ? target.element : null)
  }
  function dragLeave(event: DragEvent) {
    if (!event.relatedTarget) clearDrag()
  }
  function clearDrag() {
    highlight(null)
  }
  function acceptDrop(event: DragEvent, intent: IntakeIntent) {
    event.preventDefault()
    const base = captureContext()
    // The split monitor's hover is only valid for this drop event.
    const hover = intent === 'open' ? takeDropHover() : null
    const context: IntakeContext = {
      isCurrent: () => base.isCurrent(),
      placement: hover ? { groupId: hover.groupId, mode: hover.mode } : undefined
    }
    // Reading DataTransfer must start while the drop event still owns its data.
    void filesFromDrop(event)
      .then(entries => acceptInContext(entries, undefined, intent, context))
      .catch(report)
  }
  function dropInZone(event: DragEvent) {
    const target = dropZone(event)
    if (!hasFiles(event) || !target) return
    // The library asks how to add folders, so it keeps those drops.
    if (
      target.zone === 'library' &&
      [...(event.dataTransfer?.items ?? [])].some(item => item.webkitGetAsEntry?.()?.isDirectory)
    ) {
      if (!target.element.contains(event.target as Node)) {
        event.preventDefault()
        target.element.dispatchEvent(
          new DragEvent('drop', { cancelable: true, dataTransfer: event.dataTransfer })
        )
      }
      return
    }
    // Claim external files before text or visual editors consume their drops.
    event.stopPropagation()
    acceptDrop(event, target.zone === 'library' ? 'project' : 'open')
  }
  function drop(event: DragEvent) {
    // Drops outside every target are ignored rather than opened or imported.
    if (hasFiles(event) && !event.defaultPrevented) event.preventDefault()
  }
  onSettled(() => {
    if (typeof window === 'undefined') return
    window.addEventListener('dragstart', dragStart, true)
    window.addEventListener('dragover', dragOver)
    window.addEventListener('dragleave', dragLeave)
    window.addEventListener('drop', finishDrag, true)
    window.addEventListener('drop', dropInZone, true)
    window.addEventListener('drop', drop)
    window.addEventListener('dragend', finishDrag, true)
  })
  // PWA launchQueue must be registered during setup, before any project loads.
  void listenFileLaunch(async entries => {
    try {
      await options.initialWorkspaceReady
      if (active) await accept(entries)
    } finally {
      files.finishIntake(entries, documents.groupStore.listTabs())
    }
  }, report)
    .then(stop => {
      if (active) stopLaunch = stop
      else stop()
    })
    .catch(report)
  onCleanup(() => {
    active = false
    stopLaunch?.()
    if (typeof window === 'undefined') return
    clearTimeout(internalDragEnd)
    clearDrag()
    window.removeEventListener('dragstart', dragStart, true)
    window.removeEventListener('dragover', dragOver)
    window.removeEventListener('dragleave', dragLeave)
    window.removeEventListener('drop', finishDrag, true)
    window.removeEventListener('drop', dropInZone, true)
    window.removeEventListener('drop', drop)
    window.removeEventListener('dragend', finishDrag, true)
  })
  return {
    accept,
    pick,
    displayPath: files.displayPath,
    /** Import a standalone file's saved copy and move its tab onto the project path. */
    importOpened(path: string): Promise<void> {
      const file = files.get(path)
      if (!file) return Promise.reject(new Error(`File is not open: ${path}`))
      if (!workspace.currentProject())
        return Promise.reject(new Error('Open a project before importing files'))
      const base = captureContext()
      return acceptInContext([file], undefined, 'import', {
        isCurrent: () => base.isCurrent(),
        adoptFrom: path
      })
    },
    pickImport: (destination?: string) => pick(destination, 'import'),
    importFiles: (entries: readonly File[], destination?: string) =>
      accept(
        entries.map(file => ({
          id: crypto.randomUUID(),
          name: file.name,
          read: async () => new Uint8Array(await file.arrayBuffer()),
          write: async () => {
            throw new Error('Imported files are saved inside the project.')
          }
        })),
        destination,
        'import'
      )
  }
}
