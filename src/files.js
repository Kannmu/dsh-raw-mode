import { openAsBlob } from 'node:fs'
import { buffer } from 'node:stream/consumers'

// Files are provider resources, not journal data. Keep the upload promise so
// disposal also covers requests still in flight when a session is detached.
export class TemporaryFiles {
  #sessions = new Map()
  #pending = new Set()
  #disposed = false

  constructor(ctx) { this.ctx = ctx }

  async get(session, ref, mediaType, model, headers, signal) {
    if (this.#disposed || this.ctx.sessions.get(session.id) !== session) throw new Error('Session closed')
    const url = `${model.baseUrl.replace(/\/$/, '')}/files`
    const key = JSON.stringify([model.provider, url, ref.attachmentId])
    let uploads = this.#sessions.get(session)
    if (!uploads) this.#sessions.set(session, uploads = new Map())
    if (!uploads.has(key)) {
      const upload = this.#upload(url, ref, mediaType, headers, signal)
      uploads.set(key, upload)
      upload.catch(() => uploads.delete(key))
    }
    return (await uploads.get(key)).id
  }

  async #upload(url, ref, mediaType, headers, signal) {
    const path = this.ctx.attachments.fileHostPath(ref)
    const blob = path ? await openAsBlob(path, { type: mediaType })
      : new Blob([await buffer(this.ctx.attachments.readFileStream(ref, signal))], { type: mediaType })
    const body = new FormData()
    body.set('purpose', 'user_data')
    body.set('file', blob, ref.name)
    const response = await fetch(url, { method: 'POST', headers, body, signal, redirect: 'error' })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`Files upload failed (HTTP ${response.status})`)
    }
    const { id } = await response.json()
    if (typeof id !== 'string' || !id) throw new Error('Files upload returned no id')
    return { id, url, headers }
  }

  async #remove(upload) {
    const file = await upload.catch(() => undefined)
    if (!file) return
    try {
      const response = await fetch(`${file.url}/${encodeURIComponent(file.id)}`, {
        method: 'DELETE', headers: file.headers, signal: AbortSignal.timeout(10_000), redirect: 'error',
      })
      await response.body?.cancel()
      if (!response.ok && response.status !== 404) throw new Error()
    } catch { this.ctx.logger.warn('Raw Mode: temporary Files API deletion failed') }
  }

  async close(session) {
    const uploads = this.#sessions.get(session)
    if (!uploads) return
    this.#sessions.delete(session)
    const done = Promise.all([...uploads.values()].map(upload => this.#remove(upload)))
    this.#pending.add(done)
    try { await done } finally { this.#pending.delete(done) }
  }

  async dispose() {
    this.#disposed = true
    for (const session of this.#sessions.keys()) void this.close(session)
    await Promise.all(this.#pending)
  }
}

export async function fileHeaders(models, model, options) {
  const headers = new Headers(model.headers)
  for (const [key, value] of Object.entries(options.headers)) headers.set(key, String(value))
  if (!headers.has('authorization')) {
    const auth = options.apiKey ? { apiKey: options.apiKey } : (await models.getAuth(model, { signal: options.signal }))?.auth
    for (const [key, value] of new Headers(auth?.headers)) if (!headers.has(key)) headers.set(key, value)
    if (auth?.apiKey && !headers.has('authorization')) headers.set('authorization', `Bearer ${auth.apiKey}`)
  }
  headers.delete('content-type')
  headers.delete('content-length')
  return headers
}
