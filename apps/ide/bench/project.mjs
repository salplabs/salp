/**
 * A made-up add-on as large as a big real one, with `more` files as `[path, content]`, binary ones as
 * `[path, base64, true]`. Runs in the page, so it can't use anything outside.
 */
export async function createProject(name, count, more = []) {
  const root = await navigator.storage.getDirectory()
  const projects = await root.getDirectoryHandle('projects', { create: true })
  const project = await projects.getDirectoryHandle(name, { create: true })
  const folders = new Map([['', Promise.resolve(project)]])
  const folder = path => {
    if (!folders.has(path)) {
      const slash = path.lastIndexOf('/')
      folders.set(
        path,
        folder(slash < 0 ? '' : path.slice(0, slash)).then(parent =>
          parent.getDirectoryHandle(path.slice(slash + 1), { create: true })
        )
      )
    }
    return folders.get(path)
  }
  const files = [
    [
      'config.json',
      { type: 'minecraftBedrock', name, packs: { behaviorPack: './BP', resourcePack: './RP' } }
    ]
  ]
  for (const [index, pack] of ['BP', 'RP'].entries())
    files.push([
      `${pack}/manifest.json`,
      {
        format_version: 2,
        header: {
          name: `${name} ${pack}`,
          description: '',
          min_engine_version: [1, 21, 0],
          uuid: `00000000-0000-4000-8000-00000000000${index}`,
          version: [1, 0, 0]
        },
        modules: [
          {
            type: index ? 'resources' : 'data',
            uuid: `00000000-0000-4000-8000-00000000001${index}`,
            version: [1, 0, 0]
          }
        ]
      }
    ])
  const kinds = [
    [
      'BP/items',
      '.json',
      id => ({
        format_version: '1.21.0',
        'minecraft:item': {
          description: { identifier: id, menu_category: { category: 'items' } },
          components: { 'minecraft:max_stack_size': 16, 'minecraft:icon': 'apple' }
        }
      })
    ],
    [
      'BP/loot_tables',
      '.json',
      id => ({
        pools: Array.from({ length: 80 }, () => ({
          rolls: 1,
          entries: [{ type: 'item', name: id, weight: 1 }]
        }))
      })
    ],
    [
      'BP/entities',
      '.json',
      id => ({
        format_version: '1.21.0',
        'minecraft:entity': {
          description: { identifier: id, is_spawnable: true, is_summonable: true },
          components: {
            'minecraft:health': { value: 10, max: 10 },
            'minecraft:physics': {},
            'minecraft:movement': { value: 0.25 }
          }
        }
      })
    ],
    [
      'RP/entity',
      '.entity.json',
      id => ({
        format_version: '1.10.0',
        'minecraft:client_entity': { description: { identifier: id, materials: {}, textures: {} } }
      })
    ]
  ]
  for (let index = files.length; index < count; index++) {
    const [path, ending, content] = kinds[index % kinds.length]
    const file = `thing_${String(index).padStart(4, '0')}`
    files.push([`${path}/${file}${ending}`, content(`bench:${file}`)])
  }
  files.push(...more)
  let next = 0
  await Promise.all(
    Array.from({ length: 12 }, async () => {
      while (next < files.length) {
        const [path, content, isBinary] = files[next++]
        const slash = path.lastIndexOf('/')
        const parent = await folder(slash < 0 ? '' : path.slice(0, slash))
        const handle = await parent.getFileHandle(path.slice(slash + 1), { create: true })
        const writer = await handle.createWritable()
        await writer.write(
          isBinary
            ? Uint8Array.from(atob(content), char => char.charCodeAt(0))
            : JSON.stringify(content, null, 2)
        )
        await writer.close()
      }
    })
  )
  localStorage.setItem('salp-ide-editor-workflow', 'coder')
  localStorage.setItem('salp-ide-editor-workflow-chosen', 'true')
  localStorage.setItem('salp-ide-guided-tours-offered', '["first-mob","get-started"]')
}
