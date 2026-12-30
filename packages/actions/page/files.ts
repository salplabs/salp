/** The files of a comparison, as the viewers need them. */
import { decodeImage, encodeImage } from '@salpland/image-codec'
import type { CiVisuals } from '@salpland/protocol'

const TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  ogg: 'audio/ogg',
  wav: 'audio/wav',
  mp3: 'audio/mpeg'
}
const extension = (path: string) => path.split('.').pop()!.toLowerCase()

export class Files {
  private readonly urls = new Map<number, Promise<string>>()

  constructor(private readonly files: CiVisuals['files']) {}

  path(index: number) {
    return this.files[index]!.path
  }

  json(index: number): unknown {
    return this.files[index]!.json
  }

  /** An address of the file for images and sounds. TGA becomes PNG. */
  url(index: number): Promise<string> {
    let url = this.urls.get(index)
    if (!url) this.urls.set(index, (url = this.load(index)))
    return url
  }

  async image(index: number): Promise<HTMLImageElement> {
    const image = new Image()
    image.src = await this.url(index)
    await image.decode()
    return image
  }

  bytes(index: number) {
    return Uint8Array.from(atob(this.files[index]!.data ?? ''), char => char.charCodeAt(0))
  }

  private async load(index: number): Promise<string> {
    const { path } = this.files[index]!
    const bytes = this.bytes(index)
    if (extension(path) !== 'tga')
      return URL.createObjectURL(new Blob([bytes], { type: TYPES[extension(path)] }))
    const png = encodeImage('png', decodeImage('tga', bytes))
    return URL.createObjectURL(new Blob([png], { type: TYPES.png }))
  }
}
