import type * as lsp from 'vscode-languageserver-protocol'

function decodedPath(uri: string): string {
  try {
    return decodeURIComponent(uri.replace(/^file:\/\//, ''))
  } catch {
    return uri
  }
}

/** Same name + directory split Quick Open uses; files outside the project keep a short tail. */
export function fileParts(
  uri: string,
  root: string
): { name: string; directory: string; path: string } {
  const inside = root.length > 1 && uri.startsWith(root)
  const relative = decodedPath(inside ? uri.slice(root.length) : uri)
  const segments = relative.split('/').filter(Boolean)
  const name = segments.pop() ?? uri
  if (inside) return { name, directory: segments.join('/'), path: relative }
  const directory = segments.slice(-2).join('/')
  return {
    name,
    directory: directory && segments.length > 2 ? `…/${directory}` : directory,
    path: relative
  }
}

/** The file name over its directory, like in Quick Open, with the place behind it. */
export function fileRow(uri: string, root: string, { line, character }: lsp.Position) {
  const { name, directory, path } = fileParts(uri, root)
  return {
    title: name,
    detail: directory || undefined,
    location: `${line + 1}:${character + 1}`,
    filePath: path,
    icon: 'file'
  }
}
