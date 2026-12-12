import { buffer } from 'node:stream/consumers'
import { fileHeaders } from './files.js'

// DSH rc.5 exposes llm/stream, but does not forward pi-ai's onPayload hook.
// Capture its adapter snapshot for this step. No shared provider, model descriptor
// or global transport is patched. Other adapters keep the normal DSH path.
export function responsesRoute(llm, { provider, id }) {
  const registration = llm.registration(provider)
  const { adapter } = registration
  if (!adapter.streamWithSnapshot || !adapter.current) return
  const snapshot = adapter.current()
  const model = snapshot.models.getModel(provider, id)
  if (model) return { registration, snapshot, model }
}

async function mediaPart(ctx, session, files, models, target, options, block) {
  const { attachment, mediaType, type } = block
  // Audio data URLs have a separate 50 MiB encoded limit, including the prefix.
  const prefix = `data:${mediaType};base64,`
  if (type === 'audio' && prefix.length + Math.ceil(attachment.bytes / 3) * 4 <= 50 * 1024 * 1024) {
    const bytes = await buffer(ctx.attachments.readFileStream(attachment, options.signal))
    return { type: 'input_audio', audio_url: prefix + bytes.toString('base64') }
  }
  const headers = await fileHeaders(models, target, options)
  const file_id = await files.get(session, attachment, mediaType, target, headers, options.signal)
  return type === 'audio' ? { type: 'input_audio', file_id } : { type: 'input_video_reference', execution: 'server', file_id }
}

// Audio/video are user inputs, not function_call_output parts. Leave each call
// paired with its result and insert the associated media at that point in history.
async function projectPayload(payload, route, media, partFor) {
  if (route.videoRead) payload.tools = [...payload.tools ?? [], { type: 'video_read', execution: 'server' }]
  if (!media.size) return
  const input = []
  for (const item of payload.input) {
    input.push(item)
    if (item.type !== 'function_call_output') continue
    const block = media.get(item.call_id)
    if (block) input.push({ role: 'user', content: [await partFor(block)] })
  }
  payload.input = input
}

export function responsesStream(ctx, request, route, session, files) {
  const { registration, snapshot, model } = route.pi
  const { models } = snapshot
  const media = new Map()
  const messages = request.messages.map(message => {
    if (message.role !== 'tool' || message.isError) return message
    const block = message.content.find(part => part.type === 'audio' || part.type === 'video')
    if (!block) return message
    if (!route.inputs.includes(block.type) || (block.type === 'video' && !route.videoRead)) return message
    // pi-ai stores Responses call IDs as call_id|item_id.
    media.set(message.toolCallId.split('|')[0], block)
    return { ...message, content: [{ type: 'text', text: `Attached ${block.mediaType}.` }] }
  })
  const view = {
    getModel: () => ({ ...model, input: route.inputs.includes('image') ? ['text', 'image'] : model.input }),
    streamSimple(selected, context, options) {
      return models.streamSimple(selected, context, {
        ...options,
        onPayload: (payload, target) => projectPayload(payload, route, media,
          block => mediaPart(ctx, session, files, models, target, options, block)),
      })
    },
  }
  // Preserve DSH's file/image projection, tool history, replay and failure handling.
  return ctx.llm.adapterStream({ ...request, messages }, {
    registration, config: request, modelInfo: { ...route, inputModalities: ['text', ...route.inputs] },
    dispatch: options => registration.adapter.streamWithSnapshot(options, { ...snapshot, models: view }),
  })
}
