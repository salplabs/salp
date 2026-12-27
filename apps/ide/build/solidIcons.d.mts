import type { Plugin } from 'vite'

export type SelectedSolidIcon = {
  body: string
  width: number
  height: number
  left?: number
  top?: number
}
export type SelectedSolidIconCollection = {
  prefix: string
  icons: Record<string, SelectedSolidIcon>
}

export function discoverSolidIcons(root: string): { names: string[]; files: string[] }
export function dynamicSolidIconNames(root: string): { names: string[]; files: string[] }
export function selectedSolidIconCollections(
  root: string,
  names?: readonly string[]
): SelectedSolidIconCollection[]
export function solidIcons(options: { root: string }): Plugin

export function localSolidIconCollection(
  root: string,
  prefix: string
): SelectedSolidIconCollection | undefined
