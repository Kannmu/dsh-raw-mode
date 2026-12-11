import { open, stat } from 'node:fs/promises'
import { StringDecoder } from 'node:string_decoder'
import { stripVTControlCharacters } from 'node:util'

// Leave room for the per-step log path and native exit/timeout/sandbox status.
const BUDGET = 32 * 1024
const plain = text => stripVTControlCharacters(text).replace(/[\x1b\x90\x98\x9b-\x9f]/g, '')
export const fullResultNotice = path => `\n[Full tool result: ${path}]`
const previewEdge = budget => Math.floor((budget - 40) / 2)

function headTail(head, tail, size) {
  const start = tail.findIndex(byte => (byte & 0xc0) !== 0x80)
  return `${new StringDecoder('utf8').write(head)}\n[${size - head.length - tail.length} bytes omitted]\n${tail.subarray(start < 0 ? tail.length : start).toString('utf8')}`
}

export function shortenText(text, budget = BUDGET) {
  const bytes = Buffer.from(text)
  if (bytes.length <= budget) return text
  const length = previewEdge(budget)
  return headTail(bytes.subarray(0, length), bytes.subarray(bytes.length - length), bytes.length)
}

async function previewStream(stream, size, budget) {
  if (!stream.spillPath) return { text: shortenText(plain(stream.text), budget), truncated: false }
  const file = await open(stream.spillPath, 'r')
  try {
    if (size <= budget) return { text: plain(await file.readFile('utf8')), truncated: false }
    const length = previewEdge(budget)
    const head = Buffer.alloc(length)
    const tail = Buffer.alloc(length)
    const [first, last] = await Promise.all([
      file.read(head, 0, length, 0), file.read(tail, 0, length, size - length),
    ])
    if (first.bytesRead !== length || last.bytesRead !== length) throw new Error('PowerShell spill changed while reading preview')
    return { text: plain(headTail(head, tail, size)), truncated: false }
  } finally { await file.close() }
}

export async function previewShell({ stdout, stderr }) {
  const streams = [stdout, stderr]
  const sizes = await Promise.all(streams.map(async stream => stream.spillPath
    ? (await stat(stream.spillPath)).size : Buffer.byteLength(plain(stream.text))))
  // Verbose stdout cannot swallow stderr. The other stream may borrow unused space.
  const budgets = sizes.map((_, i) => BUDGET - Math.min(BUDGET / 2, sizes[1 - i]))
  const [out, err] = await Promise.all(streams.map((stream, i) => previewStream(stream, sizes[i], budgets[i])))
  return { stdout: out, stderr: err, shortened: sizes.some((size, i) => size > budgets[i]) }
}
