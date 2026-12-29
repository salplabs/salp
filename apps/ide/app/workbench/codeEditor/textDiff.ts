import { plainText, type EditorDocument } from '@salpland/pegea'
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
  modified: string | EditorDocument,
  onComment?: (line: number, text: string) => void
): DiffView => {
  const language = codeLanguage(languageFromPath(path))
  if (typeof modified !== 'string' && modified.language === plainText) modified.language = language
  const diff = new DiffView(parent, original, modified, {
    language,
    onComment
  })
  followGpuPreference(diff.view)
  return diff
}
