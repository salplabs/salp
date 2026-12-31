declare module 'virtual:salp-solid-icons' {
  const collections: readonly import('@salplabs/ui').IconCollection[]
  export default collections
}

declare module 'virtual:salp-solid-icon-loader' {
  export function loadIcon(name: string): Promise<import('@salplabs/ui').IconData | undefined>
}
