import type { PluginFactory } from '../plugin'

/** `.ts` files become `.js`; declaration files are omitted. */
export function typeScript(
  transpile: (path: string, source: string, mapped: boolean) => string
): PluginFactory {
  return ({ options, getFileMetadata }) => ({
    ignore: path => !path.endsWith('.ts'),
    transformPath(path) {
      if (path.endsWith('.d.ts')) return null
      if (path.endsWith('.ts')) return `${path.slice(0, -3)}.js`
    },
    async read(_path, file) {
      return (await file?.getFile())?.text()
    },
    load(path, content) {
      // An earlier generator may already have replaced the source with plain text.
      if (getFileMetadata(path).get('salp:generatorOutput')) return
      if (typeof content === 'string') return transpile(path, content, !!options.inlineSourceMap)
    },
    finalizeBuild(_path, content) {
      // Components and commands are no longer text and write themselves.
      if (typeof content === 'string') return content
    }
  })
}
