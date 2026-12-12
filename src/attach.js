import { isAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { readMedia } from './media.js'
import { TemporaryFiles } from './files.js'
import { responsesRoute, responsesStream } from './responses.js'

const capabilities = new Map([
  ['gpt-6.3-astra', { inputs: ['image', 'audio', 'video'], videoRead: true }],
])

function routeFor(llm, info) {
  const native = {
    inputs: (info.inputModalities ?? []).filter(input => ['image', 'audio', 'video'].includes(input)),
    videoRead: false,
  }
  const selected = capabilities.get(info.id) ?? native
  if (!selected.videoRead && !selected.inputs.includes('audio')) return { ...info, ...selected }
  const pi = responsesRoute(llm, info)
  // A pi-ai Chat Completions route cannot use Responses media parts.
  if (pi && pi.model.api !== 'openai-responses') return { ...info, ...native }
  return { ...info, ...selected, pi }
}

export function registerAttach(ctx) {
  // A preset generation is shared. Keep selection and uploads per live session.
  const routes = new WeakMap()
  const files = new TemporaryFiles(ctx)
  const tool = defineTool({
    name: 'attach', description: 'Attach a local media file.',
    parameters: { path: { type: 'string', required: true } },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          type: { type: 'string', enum: ['image', 'audio', 'video'], required: true },
          attachment: { type: 'object', additionalProperties: true, required: true },
          mediaType: { type: 'string' }, decodedBytes: { type: 'integer' },
        },
      },
      // The store owns the branded attachment reference; the tool schema only sees JSON.
      render: (_, /** @type {unknown} */ block) => [/** @type {Awaited<ReturnType<typeof readMedia>>} */ (block)],
    },
    async execute(args, exec) {
      if (!args.path.trim() || Object.keys(args).length !== 1) throw new Error('attach requires only a non-empty path.')
      if (!exec.agent) throw new Error('attach requires a session.')
      const route = routes.get(exec.agent.session)
      try {
        const block = await readMedia(ctx, exec, args.path, route)
        return { ...block, attachment: { ...block.attachment } }
      } catch (error) {
        exec.signal.throwIfAborted()
        throw new Error(`Cannot attach ${args.path}: ${error instanceof Error ? error.message : error} Use pwsh if needed.`)
      }
    },
  })
  ctx.tools.register(tool, {
    async when({ agent, modelSelection: { provider, model }, signal }) {
      const info = await ctx.llm.resolveModelInfo(provider, model, signal)
      const route = routeFor(ctx.llm, info)
      routes.set(agent.session, route)
      return route.inputs.length > 0
    },
  })
  // NativeToolExecutor.describe has no model context. Project the admitted tool
  // here instead of mutating its shared definition between concurrent agents.
  ctx.systemPrompt.tools(({ scope, toolSet }) => {
    if (toolSet?.view(scope).get('attach') !== tool) return { schemas: [] }
    const { inputs } = routes.get(scope.session)
    return { schemas: [{
      name: tool.name, parameters: { ...tool.parameters, additionalProperties: false },
      description: `Attach a local file for native ${inputs.join(' / ')} input.`,
    }] }
  })
  ctx.on('llm/stream', (request, next) => {
    if (!isAgentLoopRequest(request)) return next()
    const session = ctx.sessions.get(request.sessionId)
    const route = routes.get(session)
    if (!route?.pi || route.provider !== request.provider || route.id !== request.model) return next()
    return responsesStream(ctx, request, route, session, files)
  })
  ctx.on('session/disposed', session => { routes.delete(session); void files.close(session) })
  ctx.effect(() => () => files.dispose())
}
