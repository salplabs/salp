declare module 'virtual:salp-icons' {
  const collections: readonly import('@salplabs/ui').IconCollection[]
  export default collections
}

declare module 'virtual:salp-icon-loader' {
  export function loadIcon(name: string): Promise<import('@salplabs/ui').IconData | undefined>
}

declare module 'virtual:salp-shared-modules' {
  /** Extensions built for another version don't run. */
  export const apiVersion: number
  /** What extensions share with the app, by module. */
  export const modules: Readonly<Record<string, Readonly<Record<string, unknown>>>>
}
