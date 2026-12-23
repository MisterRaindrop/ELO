/** Keeps the unread PTY chunks separate until a wire frame needs their text. */
export class TerminalTextQueue {
  private first: string
  private rest?: string[]
  private next = 0
  length: number

  constructor(data = '') {
    this.first = data
    this.length = data.length
  }

  append(data: string): void {
    if (!data.length) return
    if (!this.length) this.first = data
    else (this.rest ??= []).push(data)
    this.length += data.length
  }

  take(limit: number): string {
    const size = Math.min(limit, this.length)
    if (size === this.length && !this.rest) {
      const data = this.first
      this.first = ''
      this.length = 0
      return data
    }

    let remaining = size
    let data = ''
    while (remaining > 0) {
      const chunk = this.first
      let end = Math.min(remaining, chunk.length)
      if (end === remaining && size < this.length) {
        const last = chunk.charCodeAt(end - 1)
        if (last >= 0xd800 && last <= 0xdbff) {
          const next = end < chunk.length ? chunk.charCodeAt(end) : this.rest![this.next].charCodeAt(0)
          if (next >= 0xdc00 && next <= 0xdfff) end--
        }
      }
      if (end < chunk.length) {
        data += chunk.slice(0, end)
        this.first = chunk.slice(end)
        break
      }
      data += chunk
      this.first = this.rest?.[this.next] ?? ''
      if (this.rest) {
        this.rest[this.next++] = ''
        if (this.next === this.rest.length) {
          this.rest = undefined
          this.next = 0
        } else if (this.next >= 256 && this.next * 2 >= this.rest.length) {
          this.rest.splice(0, this.next)
          this.next = 0
        }
      }
      remaining -= end
    }
    this.length -= data.length
    return data
  }
}
