import { cp, lstat, mkdir, readFile, realpath, rename, rm, mkdtemp } from 'node:fs/promises'
import { basename, join, relative, isAbsolute, sep } from 'node:path'

export function inside(root: string, path: string) {
  const part = relative(root, path)
  return !!part && part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part)
}

export async function extensionInfo(source: string) {
  const file = join(source, 'manifest.json')
  if (!(await lstat(source)).isDirectory() || !(await lstat(file)).isFile())
    throw new Error('Choose an extension directory with a regular manifest.json.')
  const manifest = JSON.parse(await readFile(file, 'utf8'))
  if (
    typeof manifest?.id !== 'string' ||
    !/^[a-z0-9][a-z0-9._-]{1,63}$/.test(manifest.id) ||
    typeof manifest.name !== 'string' ||
    typeof manifest.version !== 'string'
  )
    throw new Error('Choose a Salp extension folder with a valid manifest.json.')
  return {
    id: manifest.id as string,
    name: manifest.name as string,
    version: manifest.version as string
  }
}

export async function installFolder(root: string, source: string, id: string) {
  const project = await realpath(root)
  const local = await realpath(source)
  if ((await extensionInfo(source)).id !== id) throw new Error('Extension ID changed.')
  const parent = await extensionDirectory(project, true)
  if (local === parent || inside(local, parent)) throw new Error('Select the extension itself.')
  const target = join(parent, id)
  if (await lstat(target).catch(missing))
    throw new Error('This project already has an extension with that ID.')
  const staging = await mkdtemp(join(project, '.salp-install-'))
  try {
    await cp(local, staging, {
      recursive: true,
      filter: async path => {
        if ((await lstat(path)).isSymbolicLink())
          throw new Error('Extensions cannot contain symbolic links.')
        return !['.git', 'node_modules'].includes(basename(path))
      }
    })
    if ((await extensionInfo(staging)).id !== id)
      throw new Error('Extension ID changed during installation.')
    await rename(staging, target)
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

function missing(error: NodeJS.ErrnoException) {
  if (error.code !== 'ENOENT') throw error
}

export async function extensionDirectory(root: string, create = false) {
  let parent = root
  for (const dir of ['salp', 'extensions']) {
    parent = join(parent, dir)
    if (create) await mkdir(parent, { recursive: true })
    if ((await lstat(parent).catch(missing))?.isSymbolicLink())
      throw new Error('Linked extension directories are unsupported.')
  }
  return parent
}
