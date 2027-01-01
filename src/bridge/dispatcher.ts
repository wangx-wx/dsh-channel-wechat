/**
 * Turning one parsed WeChat message into agent input.
 *
 * The message is a real `UserMessage`, so it lands in the durable session log
 * and is visible to the model like any other input. An idle agent gets it as a
 * `followup` (a new turn, as before); an agent already running a turn gets it
 * as `steer`, so the supplement is read at the running turn's next step
 * boundary and the model can fold it into its answer. `inject` is not used: it
 * never wakes the driver, so an idle agent would never read the message.
 *
 * The status read and the send are synchronous, so nothing interleaves in
 * between. The choice is also lossless if the state moves under it: DSH's
 * `steer` starts a turn when the driver is idle, and `followup` while a driver
 * is running queues a next-turn item that the driver claims after the current
 * turn. One corner remains: DSH reports `running` until a microtask after its
 * last inbox check, so a steer that lands in that gap is parked in next-step
 * without a wake. {@link sendToAgent} puts such a message back in the inbox as
 * a follow-up once the agent has gone idle.
 *
 * The source is `{ kind: 'user' }`, which is the plan's decision (Q37) and not
 * an oversight: a WeChat message then inherits the authority and the local
 * timezone that any other human input gets. The channel is single-party and the
 * operator is the user, so that inheritance is what was asked for. If this ever
 * serves a group or an untrusted source, this kind must become its own
 * declare-merged source instead.
 *
 * @module dsh-channel-wechat/bridge/dispatcher
 */

import { createUserMessage, type ContentBlock, type UserMessage } from '@deepseek-ai/dsh-llm'

/** What one inbound message contributes. */
export interface InboundInput {
  /** The other party. */
  peerId: string
  /** The text to deliver. */
  text: string
  /** The token a reply must echo; unused here, carried for the reply path. */
  contextToken: string | undefined
  /** The message this delivery correlates with. */
  messageId: number | undefined
  /**
   * Media blocks to append after the text, already admitted by the store.
   *
   * Admitted rather than raw because the store's durable references are what a
   * message may legally cite; raw bytes cannot reach a model.
   */
  parts?: readonly ContentBlock[]
  /**
   * Notes for media that could not be attached.
   *
   * Folded into the text rather than added as their own block, because they are
   * words for the model to read and the message has exactly one text block.
   */
  notes?: readonly string[]
  /**
   * The text of the message this one quotes.
   *
   * DSH messages have no quote field, so the context travels as text. It is
   * placed FIRST, because reading the quoted words and then the reply is the
   * order a person understands.
   */
  quote?: string
  /**
   * Whether the message referenced another, even if its text never arrived.
   *
   * Without this a reply whose quoted content was omitted reaches the model as a
   * bare question with no subject, and nothing distinguishes it from an ordinary
   * message.
   */
  quoted?: true
}

/** The marker that sets a quoted passage apart from the user's own words. */
const QUOTE_PREFIX = '[引用] '

/**
 * What to show when a reference existed but its content could not be read.
 *
 * Said plainly rather than omitted: the model then knows the user is replying to
 * something and can ask, instead of answering a question whose subject it never
 * saw. Named as a constant so this string cannot drift from the parser's.
 */
const UNREADABLE_QUOTE = '（引用的消息内容未能读取）'

/** The subset of `Agent` this module sends through. */
export interface AgentLike {
  /** DSH's lifecycle state: whether a turn is running right now. */
  readonly status: 'idle' | 'running'
  /**
   * The slice of DSH's inbox needed to spot a steer parked by the
   * running→idle transition (optional so tests can supply a small fake).
   */
  readonly inbox?: {
    /** Messages awaiting the next step boundary. */
    readonly nextStep: readonly UserMessage[]
    /** Remove one pending message by identity; true when it was still pending. */
    remove(messageId: UserMessage['id']): boolean
  }
  /** Queue a message as the next turn and wake the loop. */
  followup(message: UserMessage): void
  /** Put a message on the running turn's next step; starts a turn when idle. */
  steer(message: UserMessage): void
}

/** Options for one delivery. */
export interface DeliverOptions {
  /** Whether the agent is still the live one for its session. */
  isLive?: () => boolean
}

/**
 * Compose the text one inbound input contributes.
 *
 * Shared by the single-message and batched builders so the quote and notes
 * rules cannot drift apart: a batch changes the envelope, never what one
 * message meant.
 * @param input - the parsed inbound message.
 * @returns the text block's content.
 */
function composeText(input: InboundInput): string {
  // Notes are appended to the user's own words, so one text block still carries
  // everything they said plus whatever could not be attached.
  const notes = input.notes ?? []
  // A quote that is only whitespace carries nothing, and its marker would claim
  // a quote existed when none did.
  const readable = input.quote !== undefined && input.quote.trim() !== '' ? input.quote.trim() : undefined
  // A readable quote wins; otherwise a reference that existed is still reported,
  // because that is information the model would otherwise lose.
  const quote = readable ?? (input.quoted === true ? UNREADABLE_QUOTE : undefined)
  const body = [input.text, ...notes].filter(part => part !== '').join('\n')
  // The quoted words come first, on their own line, so the model reads the thing
  // being referred to before the reply that refers to it.
  const text = quote === undefined ? body : `${QUOTE_PREFIX}${quote}\n${body}`
  return text === '' ? '(空消息)' : text
}

/**
 * Build the user message for one inbound input.
 * @param input - the parsed inbound message.
 * @returns a frozen user message with a fresh identity.
 */
export function buildUserMessage(input: InboundInput): UserMessage {
  return createUserMessage({
    // An empty text block is rejected by message construction, so a body that
    // parsed to nothing still has to carry something rather than crash.
    content: [
      { type: 'text', text: composeText(input) },
      ...(input.parts ?? []),
    ],
    source: { kind: 'user' },
  })
}

/** The banner that tells the model the numbered entries were separate messages. */
const BATCH_HEADER = (count: number): string => `（同一用户连发 ${count} 条消息）`

/**
 * Build one user message for a debounced batch of inbound messages.
 *
 * A single item is passed through {@link buildUserMessage} unchanged - the
 * debounce feature must not alter an ordinary one-message conversation. Two or
 * more are numbered in arrival order under a one-line banner, so the model sees
 * the messages were separate but consecutive; each keeps its own quote prefix
 * and its own notes, and all media parts follow in arrival order.
 *
 * @param inputs - the batch's messages, in arrival order.
 * @returns a frozen user message with a fresh identity.
 */
export function buildBatchedUserMessage(inputs: readonly InboundInput[]): UserMessage {
  if (inputs.length === 0) throw new Error('channel-wechat: cannot build a message from an empty batch')
  if (inputs.length === 1) return buildUserMessage(inputs[0] as InboundInput)

  const numbered = inputs.map((input, index) => {
    const lines = composeText(input).split('\n')
    return lines
      .map((line, lineIndex) => lineIndex === 0
        ? `${String(index + 1)}. ${line}`
        : `   ${line}`)
      .join('\n')
  })
  const text = [BATCH_HEADER(inputs.length), ...numbered].join('\n')
  const parts = inputs.flatMap(input => input.parts ?? [])
  return createUserMessage({
    content: [
      { type: 'text', text },
      ...parts,
    ],
    source: { kind: 'user' },
  })
}

/**
 * Send one composed message to the agent.
 *
 * A running turn takes it as steering for its next step; an idle agent takes
 * it as a follow-up turn. Both calls are synchronous with the status read, so
 * the branch cannot go stale between them. If the state did move anyway, DSH's
 * `steer` starts a turn when the driver is idle, and its `followup` while a
 * driver is running queues another turn for that driver. The one lossy corner
 * is DSH reporting `running` while its driver is already past the last inbox
 * check and about to flip to `idle`: that `steer` is queued in next-step but
 * nothing wakes the driver. The queued microtask below re-sends such a message
 * as a follow-up once the agent really is idle.
 * @param agent - the live agent for the message's session.
 * @param message - the composed message to deliver.
 */
function sendToAgent(agent: AgentLike, message: UserMessage): void {
  if (agent.status !== 'running') {
    agent.followup(message)
    return
  }
  agent.steer(message)
  queueMicrotask(() => {
    if (agent.status !== 'idle') return
    const inbox = agent.inbox
    if (inbox === undefined || !inbox.nextStep.some(pending => pending.id === message.id)) return
    inbox.remove(message.id)
    agent.followup(message)
  })
}

/**
 * Deliver one inbound message: steering a running turn, else the next turn.
 * @param agent - the live agent for the message's session.
 * @param input - the parsed inbound message.
 * @param options - the liveness check, when the caller can supply one.
 * @throws when the liveness check reports the agent is gone, because the
 *   message would otherwise be accepted and silently dropped.
 */
export function deliverInbound(agent: AgentLike, input: InboundInput, options: DeliverOptions = {}): void {
  if (options.isLive !== undefined && !options.isLive()) {
    throw new Error(`channel-wechat: dropped message ${String(input.messageId)}; the agent for ${input.peerId} is no longer live`)
  }
  sendToAgent(agent, buildUserMessage(input))
}

/**
 * Deliver a debounced batch: steering a running turn, else the next turn.
 * @param agent - the live agent for the messages' session.
 * @param inputs - the batch's parsed messages, in arrival order.
 * @param options - the liveness check, when the caller can supply one.
 * @throws when the liveness check reports the agent is gone, because the
 *   messages would otherwise be accepted and silently dropped.
 */
export function deliverInboundBatch(agent: AgentLike, inputs: readonly InboundInput[], options: DeliverOptions = {}): void {
  if (inputs.length === 0) return
  if (options.isLive !== undefined && !options.isLive()) {
    const ids = inputs.map(input => String(input.messageId)).join(', ')
    throw new Error(`channel-wechat: dropped messages ${ids}; the agent for ${inputs[0]?.peerId ?? ''} is no longer live`)
  }
  sendToAgent(agent, buildBatchedUserMessage(inputs))
}
