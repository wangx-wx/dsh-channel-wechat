/**
 * The model-facing tool that writes an outbox bubble.
 *
 * The tool exists so "send a message now" is an explicit, validated act rather
 * than a convention read out of ordinary narration. Its body does almost
 * nothing: `Channel` reads the durable `tool/call` / `tool/result` pair and
 * sends the text. Keeping the send in the event path means it shares the reply
 * queue (order, split, pacing, retries) with every other outbound message.
 *
 * `tools` is optional: a deployment without a tool registry still runs, and
 * this function simply reports that it could not register.
 *
 * @module dsh-channel-wechat/bridge/outbox-tool
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { OUTBOX_TOOL_NAME } from './outbox.ts'

/** The slice of the tool registry this module uses. */
interface ToolRegistryLike {
  register: (definition: unknown) => () => void
}

/**
 * Register the `wechat_say` tool when the deployment has a tool registry.
 *
 * The service is optional (headless compositions may have none), so it is not
 * in the plugin's top-level `inject`; a child injection registers whenever the
 * service is present, including one that mounts after this plugin.
 *
 * @param ctx - the plugin's cordis context.
 * @param isChannelSession - whether a session id belongs to this WeChat channel.
 */
export function registerOutboxTool(ctx: Context, isChannelSession: (sessionId: string) => boolean): void {
  const definition = defineTool({
    name: OUTBOX_TOOL_NAME,
    description: 'Send a short WeChat bubble to the user immediately, while the current turn is still running. '
      + 'Use only in a WeChat conversation. Send your final answer in the normal final message; do not repeat it here.',
    parameters: {
      text: { type: 'string', required: true, description: 'The short message to show in WeChat now.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { accepted: { type: 'boolean', required: true } },
      },
      render: () => [{ type: 'text', text: '已加入微信出站队列。' }],
    },
    async execute(_args, exec) {
      const sessionId = exec.agent?.session?.id
      if (sessionId === undefined || !isChannelSession(String(sessionId))) {
        throw new Error('wechat_say 只能在微信通道的会话里使用。')
      }
      return { accepted: true }
    },
  })

  ctx.inject(['tools'], toolCtx => {
    const tools = toolCtx.get('tools') as ToolRegistryLike | undefined
    if (tools === undefined) return
    // The registration belongs to this child fiber: a reload of the tools
    // service replaces the definition instead of stacking a duplicate name.
    toolCtx.effect(() => tools.register(definition))
  })
}
