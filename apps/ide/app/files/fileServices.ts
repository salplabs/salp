import { isOpenedFilePath, type OpenedFileStore } from './openedFiles'
import type { ProjectController } from '~/workbench/editor/useIdeWorkspace'
import type { FileServices } from '~/workbench/resources/editorServices'
import { createOpenedFileServices } from './openedFileServices'
import {
  projectReader,
  createProjectFileServices,
  type ProjectReader,
  type ProjectFileDependencies
} from './projectFileServices'

/**
 * Access to the files of the open project and to those that were opened without one. It ends with
 * `controller`: reads that are running fail, but a write that has started reports how it went.
 */
export function createFileServices(
  controller: ProjectController,
  options: ProjectFileDependencies & {
    openedFiles: OpenedFileStore
  }
): FileServices & { reader: ProjectReader | null } {
  const { openedFiles } = options
  const opened = createOpenedFileServices(openedFiles, controller)
  const reader = controller.project && projectReader(controller.project, controller)
  const project = reader && createProjectFileServices(reader, options)
  // Files beside an opened file are never looked for in the project.
  const at = (path: string) =>
    !project || openedFiles.has(path) || isOpenedFilePath(path) ? opened : project
  const { run, runWrite, own, assertCurrent } = controller.captureOperation()
  return {
    reader,
    readText: path => run(() => at(path).readText(path)),
    readBytes: path => run(() => at(path).readBytes(path)),
    readExternalText: path => run(() => at(path).readExternalText(path)),
    readExternalBytes: path => run(() => at(path).readExternalBytes(path)),
    subscribeBytes: (path, listener) => own(at(path).subscribeBytes(path, listener)),
    publishOverlay: (path, source, dirty) =>
      runWrite(() => at(path).publishOverlay(path, source, dirty)),
    publishBinaryOverlay: (path, bytes, dirty, ownership) =>
      runWrite(() => at(path).publishBinaryOverlay(path, bytes, dirty, ownership)),
    saveText: (document, text) => {
      assertCurrent()
      return at(document.path).saveText(document, text)
    },
    saveBytes: (file, bytes) => runWrite(() => at(file.path).saveBytes(file, bytes)),
    createText: (path, text) => runWrite(() => at(path).createText(path, text)),
    createBytes: (path, bytes) => runWrite(() => at(path).createBytes(path, bytes)),
    deleteFile: (path, discarded) => runWrite(() => at(path).deleteFile(path, discarded))
  }
}
