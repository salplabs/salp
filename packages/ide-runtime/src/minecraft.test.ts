import { describe, expect, it } from 'vite-plus/test'
import { minecraftLaunchUri, minecraftWorldUri } from './minecraft'
import { openExternalUri } from './externalUri'

describe('Minecraft deep links', () => {
  it('uses the Minecraft URI for launching the client', () => {
    expect(minecraftLaunchUri()).toBe('minecraft://')
    expect(minecraftLaunchUri('preview')).toBe('minecraft-preview://')
  })

  it('encodes local world IDs for the load handler', () => {
    expect(minecraftWorldUri('demo world/#?')).toBe('minecraft://?load=demo%20world%2F%23%3F')
    expect(minecraftWorldUri('Ab1=', 'preview')).toBe('minecraft-preview://?load=Ab1%3D')
  })

  it('rejects an empty local world ID', () => {
    expect(() => minecraftWorldUri('')).toThrow(/cannot be empty/)
  })

  it('rejects opening links outside a browser or desktop app', async () => {
    await expect(openExternalUri(minecraftLaunchUri())).rejects.toThrow(/browser or desktop app/)
  })
})
