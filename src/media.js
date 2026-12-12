import { Readable } from 'node:stream'
import { fileTypeFromBuffer } from 'file-type'
import { parseStream } from 'music-metadata'

const MiB = 1024 * 1024
const formats = new Map([
  ['png', 'image/png'], ['jpg', 'image/jpeg'], ['gif', 'image/gif'], ['webp', 'image/webp'],
  ['wav', 'audio/wav'], ['mp3', 'audio/mpeg'], ['m4a', 'audio/mp4'], ['ogg', 'audio/ogg'], ['opus', 'audio/ogg'],
  ['mp4', 'video/mp4'], ['webm', 'video/webm'], ['mov', 'video/quicktime'],
])

export function decodedBytes(format, retained = 0) {
  const { duration, sampleRate, numberOfChannels, bitsPerSample } = format
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('Cannot determine audio duration.')
  if (duration > 20 * 60) throw new Error('Audio exceeds 20 minutes.')
  // Count PCM samples, not compressed file bytes or base64 characters.
  const samples = format.numberOfSamples ?? Math.round(duration * sampleRate)
  const bytes = samples * numberOfChannels * Math.ceil((bitsPerSample || 16) / 8)
  if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new Error('Cannot determine decoded audio size.')
  if (retained + bytes > 64 * MiB) throw new Error('Decoded audio in this request would exceed 64 MiB.')
  return bytes
}

async function* chunks(fs, target, info, signal) {
  for (let offset = 0; offset < info.size;) {
    const length = Math.min(MiB, info.size - offset)
    const bytes = await fs.readByteRange(target, { offset, length }, signal)
    if (bytes.length !== length) throw new Error('File changed during attach.')
    yield bytes
    offset += length
  }
  if ((await fs.stat(target, signal))?.version !== info.version) throw new Error('File changed during attach.')
}

/** @returns {Promise<import('@deepseek-ai/dsh-llm').ContentBlockMap['image' | 'audio' | 'video']>} */
export async function readMedia(ctx, exec, path, route) {
  const { fs, attachments } = ctx
  const { signal, agent } = exec
  const cwd = await ctx.workingDirectory.ensure(agent, signal)
  const target = await fs.resolve(path, { cwd, signal })
  const info = await fs.stat(target, signal)
  if (!info) throw new Error(`File not found: ${path}`)
  if (info.type !== 'file' || !info.size) throw new Error('Expected a non-empty regular file.')
  const head = await fs.readByteRange(target, { offset: 0, length: 8192 }, signal)
  const type = await fileTypeFromBuffer(head)
  let mediaType = type && formats.get(type.ext)
  if (!type || !mediaType) throw new Error(`Unsupported file format${type ? ` (${type.mime})` : ''}.`)
  const name = `attachment.${type.ext}`
  const requireInput = kind => {
    if (!route.inputs.includes(kind)) throw new Error(`${route.id} does not support ${kind} input.`)
    if (kind === 'audio' && info.size > 100 * MiB) throw new Error('Audio file exceeds 100 MiB.')
  }
  if (mediaType.startsWith('image/')) {
    requireInput('image')
    const { maxImageBytes, maxMessageImageBytes } = attachments.imageLimits
    const data = await fs.readBytes(target, signal, Math.min(maxImageBytes, maxMessageImageBytes))
    return { type: 'image', attachment: await attachments.saveImage({ data, name, mediaType }) }
  }

  // MP4 and WebM can be audio-only. Inspect tracks without decoding frames.
  const audio = mediaType.startsWith('audio/')
  if (audio) requireInput('audio')
  else if (!route.inputs.includes('audio')) requireInput('video')
  const data = () => chunks(fs, target, info, signal)
  if (audio || type.ext === 'mp4' || type.ext === 'webm') {
    const stream = Readable.from(data(), { objectMode: false, signal })
    const { format } = await parseStream(stream, { mimeType: mediaType, size: info.size }, { duration: true, skipCovers: true })
    if (audio || (!format.hasVideo && format.sampleRate)) {
      if (!audio) requireInput('audio')
      const retained = agent.session.deriveMessages().flatMap(message => message.content)
        .reduce((sum, block) => block.type === 'audio' ? sum + block.decodedBytes : sum, 0)
      const bytes = decodedBytes(format, retained)
      mediaType = mediaType.replace('video/', 'audio/')
      const audioName = mediaType === 'audio/mp4' ? 'attachment.m4a' : name
      const attachment = await attachments.saveFileStream({ data: data(), name: audioName, signal })
      return { type: 'audio', mediaType, decodedBytes: bytes, attachment }
    }
  }
  requireInput('video')
  const attachment = await attachments.saveFileStream({ data: data(), name, signal })
  return { type: 'video', mediaType, attachment }
}
