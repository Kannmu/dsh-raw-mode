import { createHash, randomUUID } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { appendPluginRecord } from '@deepseek-ai/dsh-session'

const RESULT = 'plugin:raw-mode/result'
const cursors = new WeakMap()
const indexes = new WeakMap()
const SCAN_BYTES = 16 * 1024
const FOOTER_OVERLAP = 64
const END_RECORD = /\n<<<END:(\d{1,16})>>>\n/g

const sessionKey = session => createHash('sha256').update(session.id).digest('hex')
const resultPath = (workdir, session, seq) => join(workdir, '.archived_context', 'tool-results', sessionKey(session), `${seq}.log`)

function resultIndex(session) {
  let index = indexes.get(session)
  if (!index) {
    index = new Map()
    for (const event of session.snapshotEvents()) {
      if (event.type === RESULT) index.set(event.data.callSeq, event.data.path)
    }
    indexes.set(session, index)
  }
  return index
}

function renderArgs(raw) {
  let args
  try { args = JSON.parse(raw) } catch { return raw }
  if (args === null || Array.isArray(args) || typeof args !== 'object') return JSON.stringify(args, null, 2)
  return Object.entries(args).map(([name, value]) => typeof value === 'string'
    ? `${JSON.stringify(name)}:\n${value}`
    : `${JSON.stringify(name)}: ${JSON.stringify(value, null, 2)}`).join('\n')
}

// Quote lines that could be mistaken for a record delimiter. This works across
// stream chunks without buffering a line, even if the program emits minified JSON.
async function* quoted(chunks) {
  let lineStart = true
  for await (const chunk of chunks) {
    if (!chunk.length) continue
    let text = chunk.replace(/\n(?=[<\\])/g, '\n\\')
    if (lineStart && (text[0] === '<' || text[0] === '\\')) text = `\\${text}`
    lineStart = text.endsWith('\n')
    yield text
  }
}

async function* base64(chunks) {
  let carry = Buffer.alloc(0)
  for await (const chunk of chunks) {
    const bytes = Buffer.concat([carry, chunk])
    const end = bytes.length - bytes.length % 57
    // 57 bytes encode to one 76-character Base64 line with no padding.
    if (end) yield bytes.subarray(0, end).toString('base64').replace(/.{76}/g, '$&\n')
    carry = bytes.subarray(end)
  }
  if (carry.length) yield `${carry.toString('base64')}\n`
}

async function* renderBlock(attachments, block) {
  if (block.type === 'text') { yield* quoted([block.text]); return }
  if (block.type === 'tool-call') {
    yield* quoted([`Tool: ${block.name}\nCall ID: ${block.id}\n${renderArgs(block.arguments)}`])
    return
  }
  if (block.type === 'image' || block.type === 'file') {
    const { attachmentId: _storageId, ...metadata } = block.attachment
    const data = block.type === 'image'
      ? [(await attachments.readImage(block.attachment)).data]
      : attachments.readFileStream(block.attachment)
    yield `[${block.type}]\n`
    yield* quoted([`${JSON.stringify(metadata, null, 2)}\n`])
    yield '[base64]\n'
    yield* base64(data)
    yield '[/base64]'
    return
  }
  yield* quoted([`[${block.type}] ${JSON.stringify(block, null, 2)}`])
}

async function* renderResult(attachments, result, shell) {
  yield `Error: ${result.isError ? 'yes' : 'no'}\n`
  if (result.error !== undefined) yield* quoted([`[error]\n${JSON.stringify(result.error, null, 2)}\n`])
  if (result.meta !== undefined) yield* quoted([`[presentation]\n${JSON.stringify(result.meta, null, 2)}\n`])
  if (shell) {
    const { stdout, stderr, ...status } = shell
    yield* quoted([`[status]\n${JSON.stringify(status, null, 2)}\n`])
    for (const [name, stream] of Object.entries({ stdout, stderr })) {
      yield `[${name}]\n`
      if (stream.truncated && !stream.spillPath) throw new Error(`Full ${name} was lost before Raw Mode could archive it`)
      yield* quoted(stream.spillPath ? createReadStream(stream.spillPath, { encoding: 'utf8' }) : [stream.text])
      yield '\n'
    }
    if (!result.isError) return
  }
  for (const block of result.content) {
    yield* renderBlock(attachments, block)
    yield '\n'
  }
}

async function writeChunks(file, chunks, position) {
  for await (const chunk of chunks) {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    for (let offset = 0; offset < bytes.length;) {
      const { bytesWritten } = await file.write(bytes, offset, bytes.length - offset, position)
      if (bytesWritten === 0) throw new Error('Could not write the Raw Mode archive')
      offset += bytesWritten
      position += bytesWritten
    }
  }
  return position
}

export async function saveResult(attachments, workdir, session, call, result, shell) {
  const index = resultIndex(session)
  if (index.has(call.seq)) return index.get(call.seq)
  const path = resultPath(workdir, session, call.seq)
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${randomUUID()}.tmp`
  const { turn, step, name, callId, arguments: args } = call.data
  try {
    const file = await open(temporary, 'wx', 0o600)
    try {
      const position = await writeChunks(file, quoted([
        `=== [Turn ${turn} | Step ${step} | ${name}] ===\nCall ID: ${callId}\nTime: ${call.time}\n${renderArgs(args)}\n`,
      ]), 0)
      await writeChunks(file, renderResult(attachments, result, shell), position)
      await file.sync()
    } finally { await file.close() }
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
  appendPluginRecord(session, RESULT, { callSeq: call.seq, path })
  index.set(call.seq, path)
  return path
}

// Captures refusals and cancelled-before-dispatch results that bypass post-execute.
export async function saveUncaptured(attachments, workdir, session, from) {
  const index = resultIndex(session)
  for (const event of session.snapshotEvents(from)) {
    if (event.type !== 'tool/result') continue
    const callSeq = event.sourceEventSeqs?.[0]
    if (callSeq === undefined || index.has(callSeq)) continue
    const { message, error, meta } = event.data
    await saveResult(attachments, workdir, session, session.eventAt(callSeq), { ...message, error, meta })
  }
}

async function* renderRecord(attachments, session, event) {
  const { seq, type, time, data } = event
  const header = `<<<SEQ:${seq} ${type}>>>\nTime: ${time}\n`
  if (type === 'tool/call') {
    yield header
    yield* quoted([`=== [Turn ${data.turn} | Step ${data.step} | ${data.name}] ===\nCall ID: ${data.callId}\n${renderArgs(data.arguments)}`])
  } else if (type === 'tool/result') {
    yield header
    const path = resultIndex(session).get(event.sourceEventSeqs?.[0])
    if (path) yield* createReadStream(path)
    else {
      yield* quoted([`Call ID: ${data.message.toolCallId}\n`])
      yield* renderResult(attachments, { ...data.message, error: data.error, meta: data.meta })
    }
  } else if (type === 'user/message' || type === 'assistant/message') {
    const message = data.message ?? data
    const attachmentsOnly = message.content.filter(block => ['image', 'file'].includes(block.type))
    if (!attachmentsOnly.length) return
    yield header
    yield* quoted([`Message ID: ${message.id}`])
    for (const block of attachmentsOnly) {
      yield '\n'
      yield* renderBlock(attachments, block)
    }
  } else return
  yield `\n<<<END:${seq}>>>\n`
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
    // latin1 gives one character per byte, including across a split UTF-8 character.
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

export async function archive(attachments, workdir, session, through) {
  const path = join(workdir, '.archived_context', 'folded', `${sessionKey(session)}.log`)
  const previous = cursors.get(session)
  const cached = previous?.path === path ? previous : undefined
  if (cached && cached.last >= through) return cached.position ? path : undefined
  const first = (cached?.last ?? -1) + 1
  const events = session.snapshotEvents(first, through + 1)
  const hasRecords = events.some(event => event.type === 'tool/call' || event.type === 'tool/result'
    || (['user/message', 'assistant/message'].includes(event.type)
      && (event.data.message ?? event.data).content.some(block => ['image', 'file'].includes(block.type))))
  if (!hasRecords && !cached) return
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  // Windows append-only descriptors cannot truncate a torn write.
  const file = await open(path, constants.O_RDWR | constants.O_CREAT, 0o600)
  try {
    cursors.delete(session)
    const recovered = cached ?? await recoverArchive(file)
    let { position } = recovered
    for (const event of events) {
      if (event.seq <= recovered.last) continue
      position = await writeChunks(file, renderRecord(attachments, session, event), position)
    }
    await file.sync()
    cursors.set(session, { path, last: Math.max(recovered.last, through), position })
    return position ? path : undefined
  } finally { await file.close() }
}
