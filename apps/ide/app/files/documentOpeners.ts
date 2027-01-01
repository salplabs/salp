import type { FileOpenerHost, FileOpenRequest } from './fileOpeners'

/** Capture source ownership before IO; a later activation must never receive this open. */
export async function openSourceDocument(
  host: FileOpenerHost,
  path: string,
  failure: string,
  open: (
    input: {
      path: string
      content: string
      dirty: boolean
      preview: boolean
      reuseAcrossGroups?: boolean
    },
    documents: FileOpenerHost['documents']
  ) => void,
  request: Partial<
    Pick<
      FileOpenRequest,
      'beside' | 'split' | 'isCurrent' | 'intent' | 'reuseAcrossGroups' | 'readText'
    >
  > = {}
): Promise<void> {
  const opened = host.project(path)
  if (!opened) return
  const documents = host.documents
  const controller = documents.controller
  const sources = controller.sources
  const isCurrent = () =>
    host.project(path) === opened &&
    host.documents === documents &&
    documents.controller === controller &&
    controller.sources === sources &&
    sources.active &&
    (request.isCurrent?.() ?? true)
  if (!isCurrent()) return
  try {
    let content = await documents.readResourceSource(path)
    if (!isCurrent()) return
    if (content === undefined) {
      content = await (request.readText?.() ?? opened.fs.readText(path))
      if (!isCurrent()) return
      // Prefer a canonical edit that arrived while storage was being read.
      content = (await documents.readResourceSource(path)) ?? content
      if (!isCurrent()) return
    }
    host.showEditor()
    if (!isCurrent()) return
    host.placeEditor({ beside: request.beside, split: request.split })
    if (!isCurrent()) return
    open(
      {
        path,
        content,
        dirty: documents.getResource(path)?.dirty.value ?? false,
        preview: false,
        reuseAcrossGroups:
          request.reuseAcrossGroups !== false &&
          request.intent !== 'explicit' &&
          !request.beside &&
          !request.split
      },
      documents
    )
  } catch (error) {
    if (isCurrent()) host.fail(failure, error)
  }
}
