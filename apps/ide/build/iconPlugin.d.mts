import type { Plugin } from 'vite'

type SelectedIcon = {
  body: string
  width: number
  height: number
  left?: number
  top?: number
}
type SelectedIconCollection = {
  prefix: string
  icons: Record<string, SelectedIcon>
}

export function discoverIcons(root: string): { names: string[]; files: string[] }
export function dynamicIconNames(root: string): { names: string[]; files: string[] }
export function selectedIconCollections(
  root: string,
  names?: readonly string[]
): SelectedIconCollection[]
export function iconPlugin(options: { root: string }): Plugin

export function localIconCollection(
  root: string,
  prefix: string
): SelectedIconCollection | undefined
