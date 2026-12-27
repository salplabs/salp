import type { useDialogs, useFiles } from '@salpland/ide-extension-api'
import { unwrapBBModel, unwrapTargets } from './bbmodel'

export async function unwrapProject(
  files: ReturnType<typeof useFiles>,
  dialogs: ReturnType<typeof useDialogs>,
  path: string,
  open: boolean,
  source: string
) {
  const outputs = unwrapBBModel(path, source)
  if (!outputs.length) throw new Error(`${path} has nothing to unwrap.`)
  const writes = await Promise.all(
    outputs.map(async file => ({ ...file, expected: await files.read(file.path) }))
  )
  const replaced = writes.filter(file => file.expected !== null).map(file => file.path)
  const name = path.split('/').at(-1) ?? path
  const confirmed = await dialogs.confirm({
    title: open ? `Open ${name} in Model Studio?` : `Unwrap ${name}?`,
    description: [
      open ? 'Model Studio edits pack files, so Salp first unwraps this Blockbench project.' : '',
      `Salp writes ${listed(outputs.map(file => file.path))} and moves ${name} to the project Trash.`,
      replaced.length ? `This replaces ${listed(replaced)}.` : ''
    ]
      .filter(Boolean)
      .join(' '),
    confirmLabel: open ? 'Unwrap and Open' : 'Unwrap',
    danger: replaced.length > 0
  })
  if (!confirmed) return
  if ((await files.readText(path)) !== source)
    throw new Error(`${name} changed. Unwrap it again to use the latest version.`)
  await files.write(writes)
  if ((await files.readText(path)) !== source)
    throw new Error(
      `${name} changed while Salp wrote the pack files. Salp kept the original project in place.`
    )
  await files.remove(path)
  const geometry = unwrapTargets(path).geometry
  if (outputs.some(file => file.path === geometry))
    await files.open(geometry, open ? { with: 'model-edit' } : {})
}

function listed(paths: readonly string[]) {
  const names = paths.map(path => path.split('/').at(-1) ?? path)
  return names.length > 3
    ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more`
    : names.join(', ').replace(/, ([^,]*)$/, ' and $1')
}
