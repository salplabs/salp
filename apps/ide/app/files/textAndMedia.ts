import type { Accessor } from '@solidjs/signals'
import type { IdeDocuments } from '~/files/useIdeDocuments'
import { whenSettled } from '~/runtime/settled'
import type { EditorPlacements } from './editorPlacement'
import type { ExplorerOpenOptions, OpenRequests } from './openRequests'

/** Opens files that no feature has an editor for: as text, or to listen to. */
export function createTextAndMedia(options: {
  documents: IdeDocuments
  requests: OpenRequests
  placement: EditorPlacements
  editor: Accessor<{ focusEditor?: () => void } | null>
  fail(title: string, error: unknown): void
}) {
  const { documents, requests, editor, fail } = options
  const { activateExisting, admitRequestedEditor, focusExisting } = options.placement

  async function openMedia(path: string, openOptions: ExplorerOpenOptions & { preview: boolean }) {
    const opened = requests.ownerOf(path)
    const isCurrent = requests.capture(path, openOptions)
    if (!opened || !isCurrent()) return
    try {
      // A file that cannot be read gets no tab.
      await opened.fs.readBytes(path)
      if (!isCurrent()) return
      const existing = activateExisting(path, openOptions, 'audio')
      if (existing) {
        await focusExisting(existing, isCurrent, openOptions)
        return
      }
      admitRequestedEditor(
        openOptions,
        () =>
          documents.openMedia({
            path,
            preview: openOptions.preview,
            activate: openOptions.activate
          }),
        { beside: openOptions.beside }
      )
    } catch (error) {
      if (isCurrent()) fail('Could not open media', error)
    }
  }

  async function openText(
    path: string,
    openOptions: ExplorerOpenOptions & { preview: boolean },
    readText: () => Promise<string>
  ) {
    const opened = requests.ownerOf(path)
    const isCurrent = requests.capture(path, openOptions)
    if (!opened || !isCurrent()) return
    try {
      const existing = documents.getResource(path)
      let content: string | undefined
      if (!existing || !openOptions.preview) {
        content = await documents.readResourceSource(path)
        if (!isCurrent()) return
        if (content === undefined) {
          content = await readText()
          if (!isCurrent()) return
          content = (await documents.readResourceSource(path)) ?? content
          if (!isCurrent()) return
        }
      }
      const active = activateExisting(path, openOptions, 'file')
      if (active) {
        await focusExisting(active, isCurrent, openOptions)
        return
      }
      if (!isCurrent()) return
      admitRequestedEditor(
        openOptions,
        () => {
          if (
            openOptions.activate !== false &&
            documents.groupStore.sourceTabs(path).length &&
            openOptions.preview &&
            openOptions.reuseExisting !== false &&
            !openOptions.beside &&
            !openOptions.targetGroupId
          )
            documents.showFile(path)
          else
            documents.open({
              path,
              content,
              dirty: documents.getResource(path)?.dirty.value ?? false,
              preview: openOptions.preview,
              activate: openOptions.activate,
              reuseAcrossGroups:
                openOptions.reuseExisting !== false &&
                !openOptions.beside &&
                !openOptions.targetGroupId
            })
        },
        { beside: openOptions.beside }
      )
      await whenSettled()
      if (
        isCurrent() &&
        openOptions.activate !== false &&
        !openOptions.preserveFocus &&
        !requests.preservesFocus()
      )
        editor()?.focusEditor?.()
    } catch (error) {
      if (isCurrent()) fail('Could not open file', error)
    }
  }

  return { openText, openMedia }
}
