// Project-relative `/` paths, with the behaviour of the `pathe` functions
// Dash plugins were written against.

export function normalize(path: string): string {
  const source = path.replaceAll('\\', '/')
  const absolute = source.startsWith('/')
  const parts: string[] = []
  for (const part of source.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..' && parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop()
    else if (part !== '..' || !absolute) parts.push(part)
  }
  const joined = parts.join('/')
  if (joined === '') return absolute ? '/' : source.endsWith('/') ? './' : '.'
  return (absolute ? '/' : '') + joined + (source.endsWith('/') ? '/' : '')
}

export function join(...parts: (string | undefined)[]): string {
  return normalize(parts.filter(part => part).join('/'))
}

export function dirname(path: string): string {
  const end = path.lastIndexOf('/')
  if (end === -1) return '.'
  return path.slice(0, end) || '/'
}

export function basename(path: string, extension = ''): string {
  const name = path.slice(path.lastIndexOf('/') + 1)
  return extension && name.endsWith(extension) ? name.slice(0, -extension.length) : name
}

export function extname(path: string): string {
  const name = basename(path)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot) : ''
}

/** Whether `path` is `directory` or below it. An empty directory is the project. */
export function isInside(path: string, directory: string): boolean {
  return directory === '' || path === directory || path.startsWith(directory + '/')
}

/** The part of `path` below `directory`, which it is inside of. */
export function below(path: string, directory: string): string {
  return directory === '' ? path : path.slice(directory.length + 1)
}

export function relative(from: string, to: string): string {
  const parts = (path: string) => normalize(path).split('/').filter(part => part && part !== '.')
  const source = parts(from)
  const target = parts(to)
  let shared = 0
  while (shared < source.length && source[shared] === target[shared]) shared++
  return [...source.slice(shared).map(() => '..'), ...target.slice(shared)].join('/')
}
