import { Button, Dialog } from '@salpland/ui'

/** Asks how a folder dropped onto the library should be added. */
export function LibraryFolderDrop(props: {
  folder: FileSystemDirectoryHandle | null
  onClose(): void
  onProject(handle: FileSystemDirectoryHandle): void
  onLibrary(handle: FileSystemDirectoryHandle): void
}) {
  // Permission prompts need the click's user activation, so the commands run before the dialog closes.
  const choose = (action: (handle: FileSystemDirectoryHandle) => void) => {
    const handle = props.folder
    if (!handle) return
    action(handle)
    props.onClose()
  }
  return (
    <Dialog
      open={!!props.folder}
      onOpenChange={open => {
        if (!open) props.onClose()
      }}
      title={`Add “${props.folder?.name ?? ''}”`}
      description="Open this folder as a single project, or link it as a projects folder to list every project inside it."
      footer={
        <div class="flex justify-end gap-2">
          <Button variant="ghost" onClick={props.onClose}>
            Cancel
          </Button>
          <Button variant="outline" icon="folder-tree" onClick={() => choose(props.onLibrary)}>
            Projects folder
          </Button>
          <Button tone="primary" icon="folder-open" onClick={() => choose(props.onProject)}>
            Single project
          </Button>
        </div>
      }
    >
      <p class="text-sm text-[var(--salp-text-muted)]">
        A projects folder keeps your projects under a <code>projects</code> directory inside it.
      </p>
    </Dialog>
  )
}
