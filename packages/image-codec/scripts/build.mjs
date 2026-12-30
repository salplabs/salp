#!/usr/bin/env node
import { fileURLToPath } from 'node:url'
import { buildModule, main } from '../../molang/scripts/build-compiler.mjs'

export const build = options =>
  buildModule(
    {
      crate: 'salp_image_codec_wasm',
      directory: fileURLToPath(new URL('../src/generated', import.meta.url)),
      name: 'codec',
      exports: ['allocate', 'encode', 'decode'],
      // PNG and TGA, both ways. Keep it small instead of raising this.
      limit: 21 * 1024,
      // At "s" writing a PNG takes twice as long.
      optLevel: 3
    },
    options
  )

main(import.meta.url, build)
