/**
 * The mid-turn outbox: messages the model explicitly asks to send while a turn
 * is still running.
 *
 * **Only an explicit `wechat_say` tool call is a bubble.** The channel's answer
 * path still reads one final `assistant/message`; the prose a model writes
 * beside a tool call is narration ("let me check:"), and sending it is the
 * incident `extractAssistantText` exists to prevent. So this module never
 * looks at assistant text. It watches the durable `tool/call` / `tool/result`
 * pair (or the PTC `tool/ptc-dispatch` event) for the outbox tool and turns a
 * **successful** invocation's `text` argument into a message.
 *
 * Waiting for the result is what keeps a denied or failed call from speaking.
 * `tool/call` is appended before policy runs, so reacting there would send a
 * bubble the tool was never allowed to deliver.
 *
 * @module dsh-channel-wechat/bridge/outbox
 */

/** The one tool whose call is an outbox message. */
export const OUTBOX_TOOL_NAME = 'wechat_say'

/** Whether a runtime value is a plain record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Read the message text out of a `wechat_say` arguments value.
 *
 * The native `tool/call` event carries the raw JSON string the model produced;
 * a PTC dispatch carries the JSON-normalized object. Both spellings are
 * accepted, and anything that is not `{ text: string }` with non-blank text is
 * ignored rather than sent.
 *
 * @param value - the event's `arguments` field, in either spelling.
 * @returns the text to send, or `undefined` when there is none.
 */
export function outboxTextFromArguments(value: unknown): string | undefined {
  let args = value
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args) as unknown
    } catch {
      return undefined
    }
  }
  if (!isRecord(args)) return undefined
  const text = args['text']
  if (typeof text !== 'string' || text.trim() === '') return undefined
  return text
}

/**
 * Watches committed session events for successful outbox calls.
 *
 * One instance belongs to a channel (whose sessions it answers for); pending
 * calls are kept per session until their `tool/result` arrives or the turn
 * ends.
 */
export class OutboxRouter {
  /** session id -> call id -> text of an outbox call whose result is still pending. */
  private readonly pending = new Map<string, Map<string, string>>()

  /**
   * Observe one committed session event.
   * @param sessionId - the session the event belongs to.
   * @param event - the committed event.
   * @returns the text to send now, or `undefined` when nothing completes.
   */
  observe(sessionId: string, event: unknown): string | undefined {
    if (!isRecord(event)) return undefined
    const data = event['data']
    if (!isRecord(data)) return undefined

    switch (event['type']) {
      case 'tool/call': {
        if (data['name'] !== OUTBOX_TOOL_NAME) return undefined
        const callId = data['callId']
        const text = outboxTextFromArguments(data['arguments'])
        if (typeof callId !== 'string' || callId === '' || text === undefined) return undefined
        let calls = this.pending.get(sessionId)
        if (calls === undefined) {
          calls = new Map<string, string>()
          this.pending.set(sessionId, calls)
        }
        calls.set(callId, text)
        return undefined
      }

      case 'tool/result': {
        const message = data['message']
        if (!isRecord(message)) return undefined
        const callId = message['toolCallId']
        if (typeof callId !== 'string') return undefined
        const calls = this.pending.get(sessionId)
        const text = calls?.get(callId)
        if (text === undefined) return undefined
        calls?.delete(callId)
        if (calls?.size === 0) this.pending.delete(sessionId)
        // A failed or denied call said nothing to the user; it does not speak.
        return message['isError'] === true ? undefined : text
      }

      // PTC sub-calls settle with one event that already carries name,
      // arguments and isError - no pending map is needed for that path.
      case 'tool/ptc-dispatch': {
        if (data['name'] !== OUTBOX_TOOL_NAME) return undefined
        if (data['isError'] === true) return undefined
        return outboxTextFromArguments(data['arguments'])
      }

      // A turn ends only after its tool results. Anything still pending was
      // abandoned (cancel/abort) and must not leak into a later turn.
      case 'turn/end': {
        this.pending.delete(sessionId)
        return undefined
      }

      default:
        return undefined
    }
  }

  /** Drop the pending state for one session. */
  forget(sessionId: string): void {
    this.pending.delete(sessionId)
  }

  /** Drop all pending state (the channel is stopping). */
  clear(): void {
    this.pending.clear()
  }
}
