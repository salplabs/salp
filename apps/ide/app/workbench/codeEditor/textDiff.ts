import { DiffView } from '@salpland/pegea/extensions/diff'
import { languageFromPath } from './editorLanguage'
import './editorTheme.css'
import { followGpuPreference } from './gpu'
import { codeLanguage } from './languages'

/** Shows how a file changed. The caller updates and disposes of the view. */
export const createTextDiff = (
  parent: HTMLElement,
  path: string,
  original: string,
  modified: string,
  onComment?: (line: number, text: string) => void
): DiffView => {
  const diff = new DiffView(parent, original, modified, {
    language: codeLanguage(languageFromPath(path)),
    onComment
  })
  followGpuPreference(diff.view)
  return diff
}
