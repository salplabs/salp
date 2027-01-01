type GetModuleInfo = (id: string) => { importedIds: readonly string[] } | null

/** These modules and everything they import statically. */
export function withStaticImports(roots: Iterable<string>, getModuleInfo: GetModuleInfo) {
  const found = new Set(roots)
  // A set also visits what is added on the way.
  for (const id of found)
    for (const imported of getModuleInfo(id)?.importedIds ?? []) found.add(imported)
  return found
}
