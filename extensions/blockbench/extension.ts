import { useDialogs, useFileActions, useFileOpeners, useFiles } from '@salplabs/ide-extension-api'

const BBMODEL = ['**/*.bbmodel']

/** Unwrap a Blockbench project into pack files once, instead of at every build. */
export function activate() {
  const files = useFiles()
  const dialogs = useDialogs()

  async function unwrap(path: string, open: boolean) {
    const [source, { unwrapProject }] = await Promise.all([
      files.readText(path),
      import('./unwrap')
    ])
    if (source === null) throw new Error(`${path} no longer exists`)
    await unwrapProject(files, dialogs, path, open, source)
  }

  useFileActions().register({
    id: 'unwrap',
    title: 'Unwrap Blockbench Model',
    icon: 'i-lucide-package-open',
    files: BBMODEL,
    run: path => unwrap(path, false)
  })
  useFileOpeners().register({
    id: 'model-studio',
    title: 'Model Studio',
    icon: 'i-lucide-box',
    files: BBMODEL,
    default: true,
    open: path => unwrap(path, true)
  })
}
