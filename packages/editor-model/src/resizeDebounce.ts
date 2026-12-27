type TrailingDebouncer = {
  schedule: () => void
  cancel: () => void
}

/** Coalesce repeated layout notifications into one trailing callback. */
export function createTrailingDebouncer(callback: () => void, delay = 100): TrailingDebouncer {
  let timer: ReturnType<typeof setTimeout> | null = null

  return {
    schedule() {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        callback()
      }, delay)
    },
    cancel() {
      if (!timer) return
      clearTimeout(timer)
      timer = null
    }
  }
}
