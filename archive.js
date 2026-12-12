import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const cursors = new WeakMap()
const SCAN_BYTES = 16 * 1024
// A complete footer fits in the overlap even when it straddles two reads.
const FOOTER_OVERLAP = 64
const END_RECORD = /\n<<<END:(\d{1,16})>>>\n/g

function renderArgs(raw) {
  let args
  try { args = JSON.parse(raw) } catch { return raw }
  if (args === null || Array.isArray(args) || typeof args !== 'object') return raw
  return Object.entries(args).map(([name, value]) => typeof value === 'string'
    ? `${JSON.stringify(name)}:\n${value}`
    : `${JSON.stringify(name)}: ${JSON.stringify(value)}`).join('\n')
}

function renderBlock(block) {
  if (block.type === 'text') return block.text
  if (block.type === 'tool-call') return `Tool: ${block.name}\nCall ID: ${block.id}\n${renderArgs(block.arguments)}`
  return `[${block.type}] ${JSON.stringify(block)}`
}

function renderRecord(event) {
  const { seq, type, time, data } = event
  const lines = [`Time: ${time}`]
  if (type === 'tool/call') {
    lines.push(`Tool: ${data.name}`, `Call ID: ${data.callId}`, renderArgs(data.arguments))
  } else if (type === 'tool/result') {
    const { message, error, meta } = data
    lines.push(`Call ID: ${message.toolCallId}`, `Error: ${message.isError ? 'yes' : 'no'}`)
    if (error) lines.push(JSON.stringify(error))
    if (meta !== undefined) lines.push(`Presentation: ${JSON.stringify(meta)}`)
    lines.push(...message.content.map(renderBlock))
  } else if (type === 'user/message' || type === 'assistant/message') {
    const message = data.message ?? data
    const attachments = message.content.filter(block => block.type === 'image' || block.type === 'tool-call')
    if (!attachments.length) return
    lines.push(`Message ID: ${message.id}`, ...attachments.map(renderBlock))
  } else return

  // Quote reserved prefixes so literal tool output cannot forge a record boundary.
  const body = lines.join('\n').replace(/^\\*<<<(?:SEQ|END):/gm, '\\$&')
  return Buffer.from(`<<<SEQ:${seq} ${type}>>>\n${body}\n<<<END:${seq}>>>\n`)
}

async function recoverArchive(file) {
  const { size } = await file.stat()
  let overlap = Buffer.alloc(0)
  for (let end = size; end > 0;) {
    const start = Math.max(0, end - SCAN_BYTES)
    const chunk = Buffer.alloc(end - start)
    const { bytesRead } = await file.read(chunk, 0, chunk.length, start)
    if (bytesRead !== chunk.length) throw new Error('Raw Mode archive changed during recovery')
    const sample = Buffer.concat([chunk, overlap])
    // latin1 gives one character per byte, including when a UTF-8 character straddles reads.
    let latest
    for (const match of sample.toString('latin1').matchAll(END_RECORD)) latest = match
    if (latest) {
      const position = start + latest.index + latest[0].length
      if (position < size) await file.truncate(position)
      return { last: Number(latest[1]), position }
    }
    overlap = sample.subarray(0, FOOTER_OVERLAP)
    end = start
  }
  if (size) await file.truncate(0)
  return { last: -1, position: 0 }
}

export async function archive(session, through) {
  // TEMP may be shared across users on Unix. Never follow a pre-existing directory link.
  const uid = process.getuid?.()
  const dir = join(tmpdir(), uid === undefined ? 'dsh-raw-mode-archives' : 'dsh-raw-mode-archives-' + uid)
  const path = join(dir, `${createHash('sha256').update(session.id).digest('hex')}.log`)
  const cached = cursors.get(session)
  const entries = []
  for (let seq = (cached?.last ?? -1) + 1; seq <= through; seq++) {
    const record = renderRecord(session.eventAt(seq))
    if (record) entries.push({ seq, record })
  }
  if (!entries.length) return cached?.path
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const directory = await lstat(dir)
  if (!directory.isDirectory() || (uid !== undefined && (directory.uid !== uid || (directory.mode & 0o077)))) {
    throw new Error('Raw Mode needs a private temporary directory: ' + dir)
  }
  // Windows append-only descriptors cannot truncate a torn write. The session driver is the only writer.
  const file = await open(path, constants.O_RDWR | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o600)
  try {
    cursors.delete(session)
    const recovered = cached ?? await recoverArchive(file)
    let { position } = recovered
    for (const { seq, record } of entries) {
      if (seq <= recovered.last) continue
      for (let offset = 0; offset < record.length;) {
        const { bytesWritten } = await file.write(record, offset, record.length - offset, position)
        if (bytesWritten === 0) throw new Error('Could not append to the Raw Mode archive')
        offset += bytesWritten
        position += bytesWritten
      }
    }
    if (position !== recovered.position) await file.sync()
    cursors.set(session, { path, last: Math.max(recovered.last, through), position })
    return path
  } finally { await file.close() }
}
