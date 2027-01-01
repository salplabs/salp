import { createMemo, createSignal } from '@solidjs/signals'
import { isProjectPathEqualOrUnder, joinProjectPath } from '@salplabs/ide-runtime/browser/shell'
import {
  splitTextureFileName,
  textureCreateTargetForPath
} from '~/workbench/creation/textureCreateTarget'
import type { ExplorerHost } from './explorerHost'
import type { SidebarProjectOperation } from '~/shell/sidebar/sidebarHost'
import {
  ancestorPaths,
  baseName,
  parentPath,
  renamedFileName,
  validateEntryName,
  type FileTreeEntry
} from './fileTree'
import { projectFormatter } from '~/files/projectFormatting'
import { initialFileContents } from '~/workbench/editor/fileCreation'
import type { ExplorerWrite } from './explorerProgress'

/** Where `directory` creates structures: itself or its pack's structures folder, else null. */
export function structureDirectoryFor(
  host: Pick<ExplorerHost, 'packRoots'>,
  directory: string
): string | null {
  const behaviorPack = host.packRoots.behaviorPack ?? 'BP'
  const structures = joinProjectPath(behaviorPack, 'structures')
  if (isProjectPathEqualOrUnder(directory, structures)) return directory
  return directory === behaviorPack ? structures : null
}

/** The name field in the tree, which creates and renames files and folders. */
export function useExplorerNaming(
  context: ExplorerWrite<
    'createStructure' | 'createTexture' | 'openFile' | 'packRoots',
    | 'expand'
    | 'expandAncestors'
    | 'findEntry'
    | 'pendingCreate'
    | 'remapExpanded'
    | 'renamingPath'
    | 'setFilterInput'
    | 'setPendingCreate'
    | 'setRenamingPath'
    | 'siblingNames'
  >
) {
  const { host, tree, reveal, beginPending, reportError, reportOperationError } = context
  const [inputValue, setInputValue] = createSignal('')
  let inputOwner: SidebarProjectOperation | null = null
  let inputRequest = 0

  async function startCreate(kind: 'file' | 'directory', parent = '') {
    const operation = host.captureProjectOperation()
    if (!operation) return
    const request = ++inputRequest
    inputOwner = operation
    tree.setRenamingPath(() => null)
    tree.setFilterInput('')
    try {
      if (parent) await operation.run(() => tree.expand(parent))
      if (request !== inputRequest || !operation.isCurrent()) return
      setInputValue(() => '')
      tree.setPendingCreate(() => ({ parent, kind }))
    } catch (error) {
      if (operation.isCurrent()) reportError('Could not create file or folder', error)
    }
  }

  const renameInput = (from: string, value: string) =>
    tree.findEntry(from)?.kind === 'file' ? renamedFileName(value, baseName(from)) : value

  const inputMessage = createMemo(() => {
    const create = tree.pendingCreate()
    if (create) {
      return inputValue() ? validateEntryName(inputValue(), tree.siblingNames(create.parent)) : null
    }
    const renaming = tree.renamingPath()
    if (renaming) {
      return validateEntryName(
        renameInput(renaming, inputValue()),
        tree.siblingNames(parentPath(renaming)),
        baseName(renaming)
      )
    }
    return null
  })

  function cancelInput() {
    inputRequest++
    inputOwner = null
    tree.setPendingCreate(() => null)
    tree.setRenamingPath(() => null)
  }

  /** Images and structures need a size first, so their dialog creates them; false for other files. */
  async function openCreateDialog(
    operation: SidebarProjectOperation,
    parent: string,
    typed: string
  ): Promise<boolean> {
    const path = joinProjectPath(parent, typed)
    const name = baseName(path)
    const texture = splitTextureFileName(name)
    if (texture) {
      host.createTexture({
        ...textureCreateTargetForPath(path, 'file', host.packRoots),
        name: texture.stem,
        extension: texture.extension
      })
      return true
    }
    if (!/\.mcstructure$/i.test(name)) return false
    let directory = structureDirectoryFor(host, parentPath(path))
    if (directory === null) {
      // Minecraft only loads structures from this folder, so a name typed elsewhere goes there,
      // along with the folders typed in front of it.
      const behaviorPack = host.packRoots.behaviorPack ?? 'BP'
      if (!(await operation.fs.exists(behaviorPack)))
        throw new Error('Structures belong in a behavior pack, and this project has none.')
      const folders = parentPath(joinProjectPath(typed))
      directory = joinProjectPath(
        behaviorPack,
        'structures',
        folders.startsWith(`${behaviorPack}/`) ? folders.slice(behaviorPack.length + 1) : folders
      )
    }
    // The dialog has no name field to resolve a conflict with.
    const target = joinProjectPath(directory, name)
    if (target !== path && (await operation.fs.exists(target)))
      throw new Error(`“${target}” already exists.`)
    operation.assertCurrent()
    host.createStructure(directory, name.replace(/\.mcstructure$/i, ''))
    return true
  }

  async function commitCreate() {
    const create = tree.pendingCreate()
    const operation = inputOwner
    const name = inputValue().trim()
    cancelInput()
    if (
      !operation?.isCurrent() ||
      !create ||
      !name ||
      validateEntryName(name, tree.siblingNames(create.parent))?.severity === 'error'
    )
      return
    const path = joinProjectPath(create.parent, name)
    const finish = beginPending()
    try {
      if (await operation.fs.exists(path)) throw new Error(`“${path}” already exists.`)
      operation.assertCurrent()
      if (create.kind === 'file' && (await openCreateDialog(operation, create.parent, name))) return
      const created: string[] = []
      for (const directory of ancestorPaths(path)) {
        if (created.length || !(await operation.fs.exists(directory))) created.push(directory)
      }
      const content =
        create.kind === 'file'
          ? await projectFormatter(operation.fs)(path, initialFileContents(path))
          : undefined
      await operation.runWrite(() =>
        host.applyMutation(
          content === undefined
            ? { kind: 'mkdir', path, parents: created }
            : { kind: 'create', path, parents: created, content }
        )
      )
      await operation.run(() =>
        tree.refreshDirectories([create.parent, ...created.map(parentPath), ...created])
      )
      await operation.run(() => tree.expandAncestors(path))
      if (create.kind === 'directory') await operation.run(() => tree.expand(path))
      operation.assertCurrent()
      reveal(path, true)
      if (create.kind === 'file') await operation.run(() => host.openFile(path, { preview: false }))
    } catch (err) {
      reportOperationError(
        operation,
        create.kind === 'directory' ? 'Could not create folder' : 'Could not create file',
        err
      )
    } finally {
      finish()
    }
  }

  function startRename(entry: FileTreeEntry) {
    const operation = host.captureProjectOperation()
    if (!operation) return
    inputRequest++
    inputOwner = operation
    tree.setPendingCreate(() => null)
    setInputValue(() => entry.name)
    tree.setRenamingPath(() => entry.path)
  }

  async function commitRename() {
    const from = tree.renamingPath()
    const operation = inputOwner
    const name = from ? renameInput(from, inputValue()).trim() : ''
    cancelInput()
    if (!operation?.isCurrent() || !from || !name || name === baseName(from)) return
    const to = joinProjectPath(parentPath(from), name)
    if (
      validateEntryName(name, tree.siblingNames(parentPath(from)), baseName(from))?.severity ===
      'error'
    )
      return
    const entry = tree.findEntry(from)
    const finish = beginPending()
    try {
      // The name can lead into another folder. Only the case may differ where that is the same file.
      if (to.toLowerCase() !== from.toLowerCase() && (await operation.fs.exists(to)))
        throw new Error(`“${to}” already exists.`)
      operation.assertCurrent()
      await operation.runWrite(() => host.applyMutation({ kind: 'rename', path: from, to }))
      operation.assertCurrent()
      if (entry?.kind === 'directory') tree.remapExpanded(from, to)
      await operation.run(() => tree.refreshDirectories([parentPath(from), parentPath(to)]))
      reveal(to, true)
    } catch (err) {
      reportOperationError(operation, 'Rename failed', err)
    } finally {
      finish()
    }
  }

  return {
    inputValue,
    setInputValue,
    inputMessage,
    startCreate,
    commitCreate,
    startRename,
    commitRename,
    cancelInput
  }
}
