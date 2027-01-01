/**
 * Files from the browser's own picker, for commands with no button of their
 * own to host a FilePicker, such as menu and toolbar actions. `accept` lists
 * extensions and MIME types, e.g. `.txt,.log`. Resolves empty when the person
 * cancels; a browser without the `cancel` event leaves it pending, which
 * holds nothing.
 */
export function pickBrowserFiles(
  accept: string,
  options: { multiple?: boolean } = {}
): Promise<File[]> {
  return new Promise(resolve => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = accept
    input.multiple = options.multiple ?? false
    input.addEventListener('change', () => resolve(Array.from(input.files ?? [])), { once: true })
    input.addEventListener('cancel', () => resolve([]), { once: true })
    input.click()
  })
}

/** One file from the browser's picker, or null when the person cancels. */
export async function pickBrowserFile(accept: string): Promise<File | null> {
  return (await pickBrowserFiles(accept))[0] ?? null
}
