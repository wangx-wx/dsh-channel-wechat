/**
 * The channel: the five pieces of M2 wired into one thing.
 *
 * This module owns the wiring and nothing else. Each piece has its own rules
 * and its own suite:
 *
 *  - {@link ./../wechat/inbound} reads one wire message;
 *  - {@link ./../bridge/peer-map} maps a peer to a session and serializes turns;
 *  - {@link ./../bridge/dispatcher} turns a message into agent input;
 *  - {@link ./../bridge/reply} builds and queues what comes back;
 *  - {@link ./monitor} is the poll loop, which does not wait for any of it.
 *
 * Only the two platform boundaries are inputs: the poll and the transport send.
 *
 * @module dsh-channel-wechat/channel/channel
 */

import {
  PeerMap,
  type AgentHandleLike,
  type AgentPresetsLike,
  type AgentRegistryLike,
  type PeerGenerationsLike,
} from '../bridge/peer-map.ts'
import { deliverInbound, deliverInboundBatch, type AgentLike, type InboundInput } from '../bridge/dispatcher.ts'
import { ReplyQueue, extractAssistantText, type ReplySender } from '../bridge/reply.ts'
import { createOutbound } from './outbound.ts'
import { createInboundBuffer, DEFAULT_INBOUND_DEBOUNCE_MAX_WAIT_MS, type InboundBuffer } from './inbound-buffer.ts'
import { OutboxRouter } from '../bridge/outbox.ts'
import { createPeerLifecycle } from './peer-lifecycle.ts'
import { createCommandContext } from './command-context.ts'
import { parseCommandLine } from '../bridge/commands.ts'
import { isSkillInvocation, routeCommandLine } from './command-routing.ts'
import { DEFAULT_TURN_SETTLE_TIMEOUT_MS, settleWithin } from './settle.ts'
import { runLocalCommand, type LocalCommandContext } from '../bridge/local-commands.ts'
import type { NativeCommandRow } from '../bridge/native-commands.ts'
import type { ModelCommandContext } from '../bridge/model-commands.ts'
import { parseInboundMessage, type InboundMedia, type InboundMessage } from '../wechat/inbound.ts'
import { presentedFilesFrom, type PresentedFile } from '../bridge/deliverables.ts'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { monitorLoop, type MonitorResponse } from './monitor.ts'
import { resolveDirectory } from './directory.ts'
import type { AccessPolicy } from './access.ts'

/** The agent inside a handle, as much of it as this module drives. */
type ChannelAgent = AgentLike & { whenIdle?: () => Promise<void> }

/** The event surface the reply path subscribes to. */
export interface SessionEventsLike {
  /** Subscribe to one committed session event. Returns the disposer. */
  on: (event: 'session/event', listener: (session: { id: unknown; header?: { cwd?: string } }, event: unknown) => void) => () => void
}

/**
 * The card answerer the channel routes replies through.
 *
 * Structural rather than the concrete `CardService`, so this module does not
 * depend on the card seams to test the routing between them.
 */
export interface CardAnswererLike {
  /** Whether this text answers an open card, and so must not reach the model. */
  addressesCard: (text: string) => boolean
  /** Answer the open card this text names. Returns whether it was claimed. */
  answer: (peerId: string, text: string) => Promise<boolean>
  /**
   * Drop every card one conversation is being asked to answer.
   *
   * `/stop` needs this: cancelling the turn does not by itself tell this
   * channel, so a card would otherwise stay open - and look answerable - long
   * after the work it asks about has stopped.
   * @param peerId - the conversation whose cards are dropped.
   * @returns how many were dropped, for the reply.
   */
  withdrawAll: (peerId: string) => number
  /** Stop answering cards and reject what is still open. */
  dispose: () => void
}

/**
 * Resolve the skills one peer can invoke.
 *
 * Takes the agent and the peer's current directory: the harness's own skill
 * catalog resolves against both, so a listing that ignored either would show a
 * different set than the model sees.
 */
export type SkillLister = (agent: unknown, cwd: string | undefined) => Promise<readonly string[]>

/** Collaborators the channel needs. */
export interface ChannelOptions {
  /** The agent registry. */
  registry: AgentRegistryLike
  /** Poll the server once, aborting the request when `signal` aborts. */
  poll: (cursor: string | undefined, timeoutMs: number, signal: AbortSignal | undefined) => Promise<MonitorResponse>
  /** Send one reply to WeChat. */
  send: ReplySender
  /** Persist the poll cursor. */
  saveCursor: (cursor: string) => Promise<void> | void
  /** Cursor from a previous run. */
  initialCursor?: string
  /** Probe whether a session already exists, so a restart resumes it. */
  sessionExists?: (sessionId: string) => Promise<boolean>
  /** Pause between polls; defaults to a real timer. */
  sleep?: (ms: number) => Promise<void>
  /** Monotonic milliseconds; defaults to `Date.now`. */
  now?: () => number
  /** Long-poll timeout to request. */
  pollTimeoutMs?: number
  /** Hard limit on one run. */
  maxRunMs?: number
  /**
   * Ends the run when it aborts.
   *
   * The run owner (`SingleRun`) aborts this to replace or stop a run, and a
   * `Channel` that ignored it kept polling: `stop()` was never reached because
   * `run()` never resolved, so a replacement overlapped the run it replaced.
   * A `Channel` with no signal is stopped through {@link Channel.stop} alone,
   * which is what the tests that build one directly rely on.
   */
  signal?: AbortSignal
  /** Observe a reply that exhausted its attempts. */
  onReplyError?: (error: unknown, peerId: string, text: string) => void
  /**
   * Longest text one WeChat message may carry, in characters.
   *
   * A longer reply is split rather than sent as one refused body. Absent uses
   * {@link DEFAULT_MAX_CHARS}.
   */
  maxMessageChars?: number
  /** How long {@link Channel.stop} waits for in-flight turns; see `settle.ts`. */
  turnSettleTimeoutMs?: number
  /** Observe turns `stop` gave up waiting for, by count. */
  onStopStalled?: (pending: number) => void
  /**
   * Smallest gap between two sends to one peer, in milliseconds.
   *
   * The server answers a burst with `ret: -2` / "prepare failed", and that answer
   * arrives only after the burst has already been refused - so the queue paces
   * rather than relying on the retry to discover the limit. Absent disables
   * pacing, which is what the tests that are not about rate use.
   */
  minSendIntervalMs?: number
  /** How many times a throttled reply may be retried; see `ReplyQueue`. */
  maxThrottleAttempts?: number
  /**
   * Debounce window for one peer's consecutive messages, in milliseconds.
   *
   * Positive values hold ordinary messages until the peer has been quiet this
   * long and deliver them as one turn. Commands and card replies always bypass
   * the buffer. Absent (or zero) disables buffering, which is what the tests
   * that are not about debouncing use.
   */
  inboundDebounceMs?: number
  /**
   * Longest a buffered message may wait after the first one, in milliseconds.
   *
   * Caps the sliding window so continuous typing cannot starve the turn.
   * Defaults to {@link DEFAULT_INBOUND_DEBOUNCE_MAX_WAIT_MS}.
   */
  inboundDebounceMaxWaitMs?: number
  /** Observe a handler failure; the loop continues either way. */
  onMessageError?: (error: unknown, message: unknown) => void
  /**
   * Who may drive a conversation through this channel.
   *
   * Required rather than defaulted, and consulted before anything else in the
   * message path: the transport has no owner concept, so a channel without a gate
   * lets any sender reach `/model`, `/cwd` and the agent itself. Making it
   * required is what stops a caller from forgetting it and appearing to work.
   */
  access: AccessPolicy
  /**
   * Observe a message refused by {@link ChannelOptions.access}.
   *
   * Reported rather than answered: the peer id in the line is the value an
   * operator pastes into `allow`, and replying to the stranger would tell them
   * the bot exists.
   */
  onPeerDenied?: (peerId: string) => void
  /**
   * Observe a reference that arrived with unreadable content.
   *
   * The wire has more than one shape here - the content may be inline, or only an
   * id may arrive - and the difference is invisible downstream because both leave
   * the quote empty. Without a line naming which happened, deciding what to do
   * about it requires a phone screenshot rather than a log.
   */
  onUnreadableQuote?: (detail: unknown) => void
  /** Observe a turn beginning, so a caller can tell work is in flight. */
  onTurnStarted?: () => void
  /**
   * Show and withdraw the typing indicator around one delivered turn.
   *
   * Only conversational turns use it: a command is answered locally and a card
   * reply unblocks a turn that is already running, so neither is "the bot is
   * typing". Absent when this deployment composes no typing transport.
   */
  typing?: {
    /** Begin the indicator for one peer. */
    start: (peerId: string) => Promise<void>
    /** Withdraw it. Called even when the turn failed. */
    stop: (peerId: string) => Promise<void>
  }
  /** Cancel one peer's running turn; defaults to cancelling the live agent. */
  cancelRunning?: (peerId: string) => Promise<boolean>
  /**
   * Forward a line to the harness's command runtime.
   *
   * Takes the resolved agent rather than the peer id: this channel owns the
   * peer-to-session mapping, and a bridge that re-derived a session id from the
   * peer would be a second copy of that knowledge - one that goes stale the
   * moment a peer can have more than one conversation.
   */
  executeNativeCommand?: (line: string, agent: unknown) => Promise<{ kind: 'success' | 'error'; text?: string } | undefined>
  /** The account being polled, reported by `/status`. */
  accountId?: string | undefined
  /**
   * Resolve the commands the harness offers one agent, listed by `/help`.
   *
   * Takes the agent rather than the peer id, for the same reason
   * {@link ChannelOptions.executeNativeCommand} does. `undefined` means the peer
   * has no live session, and the lister owns what to answer - so a deployment
   * that can answer without one still may.
   */
  nativeCommands?: (agent: unknown) => Promise<readonly NativeCommandRow[]>
  /**
   * Resolve the skills this peer can invoke, listed by `/skills`.
   *
   * Takes the agent and the peer's current directory: the harness's own skill
   * catalog resolves against both, so a listing that ignored either would show
   * a different set than the model sees. Absent when this deployment composes no
   * skill registry, where the command says so instead of reporting "none".
   */
  skills?: SkillLister
  /**
   * Whether a `/name` line names a user-invocable skill, so it is delivered
   * rather than answered as an unknown command.
   *
   * Takes the same `(agent, cwd)` pair {@link ChannelOptions.skills} does, and
   * for the same reason: a preset can mount skills the global layer lacks, so a
   * lookup that ignored the agent would answer for a different catalog than the
   * one the model sees. Absent means no skills are invocable from chat and
   * every `/name` stays a command line.
   */
  claimsSkill?: (name: string, agent: unknown, cwd: string | undefined) => Promise<boolean>
  /**
   * Provider and model each new session selects.
   *
   * Without this the loop asks the environment's model configuration, which a
   * channel plugin cannot assume is set up for it.
   */
  sessionOptions?: { provider: string; model: string }
  /**
   * What `/models` and `/model` read and write.
   *
   * Optional because a deployment can compose no LLM registry or no writable
   * profile; the commands then say so rather than the plugin refusing to load.
   * Passing it through rather than reading the environment here keeps the
   * channel free of the harness's model services, the same way the command
   * forwarder keeps it free of `ctx.commands`.
   */
  models?: ModelCommandContext
  /**
   * Working directory every session this channel creates records.
   *
   * Creation-only, because the value is immutable once written into a session
   * header. The system prompt's `{{cwd}}` reads it, so a session created without
   * one fails its first turn.
   */
  cwd?: string
  /**
   * The profile's agent-preset registry, when this deployment has one.
   *
   * Without it a session mounts no preset, and on a surface that keeps its
   * model-facing tools behind presets (the web app) the agent then has no tools
   * at all - the model emits raw tool-call syntax that the user reads as garbled
   * text. Absent on a surface that keeps those rows on the host plane.
   */
  presets?: AgentPresetsLike
  /**
   * Where each peer's current conversation generation is kept.
   *
   * Without it `/new` rotates only in memory, so the next restart resumes the
   * conversation the user ended.
   */
  generations?: PeerGenerationsLike
  /**
   * Record this channel's configured permission preset on a session it creates.
   *
   * Creation-only, so a resumed session keeps whatever knobs it recorded -
   * including a preset the user changed from WeChat with `/permission`.
   */
  applyPermission?: (handle: AgentHandleLike) => void
  /**
   * The interaction cards this channel answers.
   *
   * Without it a card reply is delivered to the model as ordinary text and a
   * request with no local answerer waits forever - so an approval or question
   * raised inside a turn hangs that turn with no reply.
   */
  cards?: CardAnswererLike
  /**
   * Turn a message's media into content blocks.
   *
   * Absent means this deployment cannot attach media at all, so a media-only
   * message is delivered as its label. Present but failing is handled inside -
   * it returns notes rather than throwing, because the user's words must still
   * arrive.
   */
  prepareMedia?: (media: readonly InboundMedia[]) => Promise<{ parts: readonly ContentBlock[]; notes: readonly string[] }>
  /**
   * Send the files the agent declared as deliverables.
   *
   * Absent means this deployment cannot send files, and a declaration is simply
   * left alone. Present but failing must not throw into the event dispatch,
   * which is shared with the reply path.
   */
  sendDeliverables?: (peerId: string, files: readonly PresentedFile[], contextToken?: string) => Promise<void>
}

/**
 * One WeChat conversation set, and the loop that feeds it.
 *
 * A peer's context token is remembered as its message arrives, because the
 * token is per-message and only ever comes inbound: a reply that did not keep
 * it would be unauthenticated for that conversation.
 */
export class Channel {
  private readonly options: ChannelOptions
  private readonly peers: PeerMap
  private readonly replies: ReplyQueue
  private readonly cards: CardAnswererLike | undefined
  private readonly tokens = new Map<string, string | undefined>()
  /**
   * How many delivered turns per peer currently hold the typing indicator.
   *
   * Messages that arrive while a turn is running are steered into it instead
   * of waiting for it to end, so their typing lifecycles can overlap. The
   * indicator is shown for the first hold and withdrawn only after the last
   * one has seen the agent go idle.
   */
  private readonly typingHolds = new Map<string, number>()
  private readonly sessionToPeer = new Map<string, string>()
  private controller: AbortController | undefined
  private running: Promise<void> | undefined
  private readonly turnWork = new Set<Promise<void>>()
  /**
   * Command work in flight.
   *
   * A command is deliberately not queued, so the queue cannot be what a caller
   * waits on - without this, `settled` would return while a command was still
   * running and its reply had not been sent.
   */
  private readonly commandWork = new Set<Promise<void>>()
  /** Turns one answer into the messages the transport accepts. */
  private readonly outbound: ReturnType<typeof createOutbound>
  /** Holds a peer's consecutive ordinary messages into one turn; absent when disabled. */
  private readonly inbound: InboundBuffer<unknown> | undefined
  /** Watches the durable outbox tool calls for successful, model-authored bubbles. */
  private readonly outbox = new OutboxRouter()
  /** Ending, moving, and cancelling a peer's conversation. */
  private readonly lifecycle: ReturnType<typeof createPeerLifecycle>

  /**
   * @param options - the poll, the send, and the policy.
   */
  constructor(options: ChannelOptions) {
    this.options = options
    this.cards = options.cards
    this.peers = new PeerMap({
      registry: options.registry,
      // Every session this channel creates must select the configured provider
      // and model; a session that inherits them from the environment would run
      // on whatever the user happens to have configured.
      ...(options.sessionOptions === undefined ? {} : { sessionOptions: options.sessionOptions }),
      ...(options.sessionExists === undefined ? {} : {
        sessionExists: async sessionId => options.sessionExists?.(String(sessionId)) ?? false,
      }),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.presets === undefined ? {} : { presets: options.presets }),
      ...(options.generations === undefined ? {} : { generations: options.generations }),
      ...(options.applyPermission === undefined ? {} : { applyPermission: options.applyPermission }),
    })
    this.replies = new ReplyQueue({
      send: options.send,
      ...(options.maxThrottleAttempts === undefined ? {} : { maxThrottleAttempts: options.maxThrottleAttempts }),
      ...(options.minSendIntervalMs === undefined ? {} : { minIntervalMs: options.minSendIntervalMs }),
      ...(options.onReplyError === undefined ? {} : {
        onGiveUp: (peerId, text, error) => options.onReplyError?.(error, peerId, text),
      }),
    })
    this.outbound = createOutbound({
      queue: this.replies,
      ...(options.maxMessageChars === undefined ? {} : { maxMessageChars: options.maxMessageChars }),
    })
    const debounceMs = options.inboundDebounceMs ?? 0
    this.inbound = debounceMs > 0
      ? createInboundBuffer<unknown>({
          debounceMs,
          maxWaitMs: options.inboundDebounceMaxWaitMs ?? DEFAULT_INBOUND_DEBOUNCE_MAX_WAIT_MS,
          onFlush: (peerId, messages) => this.flushInbound(peerId, messages),
          onError: (error, _peerId, messages) => {
            this.options.onMessageError?.(error, messages[messages.length - 1])
          },
        })
      : undefined
    this.lifecycle = createPeerLifecycle({ peers: this.peers, sessionToPeer: this.sessionToPeer })
  }

  /** Poll until stopped. Resolves when the loop has exited. */
  async run(): Promise<void> {
    if (this.running !== undefined) return this.running
    const controller = new AbortController()
    this.controller = controller
    // Two ways to end this run, one loop: the owner's signal, and `stop()`.
    // Forwarding the owner's abort into the local controller is what makes the
    // two agree - without it the loop only ever watched its own controller,
    // which nothing outside this class can reach.
    const outer = this.options.signal
    if (outer !== undefined) {
      if (outer.aborted) controller.abort()
      else outer.addEventListener('abort', () => controller.abort(), { once: true })
    }
    this.running = monitorLoop({
      initialCursor: this.options.initialCursor,
      poll: this.options.poll,
      onMessage: message => this.handleMessage(message),
      saveCursor: this.options.saveCursor,
      shouldStop: () => controller.signal.aborted,
      // The peer's own queue serializes delivery, not the whole turn: its slot
      // is released once the message has reached the agent. That keeps two of
      // its messages from being delivered out of order while letting the
      // second one find the first turn running and be steered into it.
      serialize: async (message, work) => {
        const peerId = peerIdOf(message)
        if (peerId === undefined) return work()
        // This hook decides *queuing*, not routing: a command must run
        // immediately rather than behind the turn it may be intended to stop,
        // because anything queued behind that turn can never arrive. What the
        // command itself does is `handleMessage`'s decision.
        //
        // A skill invocation is turn input, not a command, so it must go
        // through the delivery queue instead of bypassing it. The same
        // predicate `handleCommand` uses decides, so the two cannot disagree
        // about which lines are commands.
        const text = textOf(message)
        const command = text === undefined ? undefined : parseCommandLine(text)
        // This only classifies; running a skill is `handleMessage`'s job.
        const isSkill = command !== undefined && await isSkillInvocation(command.name, this.skillClaim(peerId))
        if (command !== undefined && !isSkill) {
          // Arrival order: anything the debounce still holds was sent before
          // this command. Triggered, not awaited - a command (`/stop` above
          // all) must never wait behind a running turn.
          void this.inbound?.flush(peerId)
          const ran = work()
          this.commandWork.add(ran)
          void ran.finally(() => this.commandWork.delete(ran))
          await ran
          return
        }
        // A card reply bypasses the queue for a sharper reason than a command
        // does: the turn it must unblock is the one *holding* the queue. The
        // agent sits inside `ask_user_question` waiting for this answer, so
        // anything queued behind that turn can never arrive and the card would
        // deadlock the very conversation it is asking about.
        if (text !== undefined && this.cards?.addressesCard(text) === true) {
          void this.inbound?.flush(peerId)
          const reply = work()
          this.commandWork.add(reply)
          void reply.finally(() => this.commandWork.delete(reply))
          await reply
          return
        }
        // A skill invocation is a turn (so it queues like one), but its line
        // must reach the agent unmixed: the harness recognizes the gesture by
        // scanning the delivered message. Flush what came before it and do not
        // let the debounce absorb it into a numbered batch.
        if (isSkill) {
          void this.inbound?.flush(peerId)
        } else if (this.inbound !== undefined) {
          // Ask access here as well as on delivery, so a refused sender never
          // gets a buffer slot or a timer in the first place.
          if (!this.options.access.allows(peerId)) {
            this.options.onPeerDenied?.(peerId)
            return
          }
          this.inbound.push(peerId, message)
          return
        }
        const task = this.peers.runExclusive(peerId, work)
        this.turnWork.add(task)
        try {
          await task
        } finally {
          this.turnWork.delete(task)
        }
      },
      ...(this.options.onMessageError === undefined ? {} : { onMessageError: this.options.onMessageError }),
      ...(this.options.sleep === undefined ? {} : { sleep: this.options.sleep }),
      ...(this.options.now === undefined ? {} : { now: this.options.now }),
      ...(this.options.pollTimeoutMs === undefined ? {} : { pollTimeoutMs: this.options.pollTimeoutMs }),
      ...(this.options.maxRunMs === undefined ? {} : { maxRunMs: this.options.maxRunMs }),
      signal: controller.signal,
    })
    return this.running
  }

  /**
   * Queue one debounced batch as a turn, behind this peer's earlier work.
   *
   * `runExclusive` is the same per-peer serialization every single message
   * went through; the batch simply takes one slot instead of one per fragment.
   * @param peerId - the conversation the messages came from.
   * @param messages - the raw messages collected by the debounce buffer.
   * @returns when the batch has been handed to the agent; its turn, including
   *   the `whenIdle` wait, is tracked in `turnWork` after that.
   */
  private flushInbound(peerId: string, messages: readonly unknown[]): Promise<void> {
    const task = this.peers.runExclusive(peerId, async () => {
      try {
        await this.handleBatch(peerId, messages)
      } catch (error) {
        this.options.onMessageError?.(error, messages[messages.length - 1])
      }
    })
    this.turnWork.add(task)
    const release = (): void => { this.turnWork.delete(task) }
    void task.then(release, release)
    return task
  }

  /**
   * The peer a session belongs to, or `undefined` when it is not this channel's.
   *
   * Exposed for the card service: a card arrives addressed by session, and the
   * conversation that must receive it is this mapping's answer.
   * @param sessionId - the session that raised the request.
   * @returns the peer id, when this channel owns that session.
   */
  peerOfSession(sessionId: string): string | undefined {
    return this.sessionToPeer.get(sessionId)
  }

  /**
   * Send text to one peer through the queue the replies already use.
   *
   * Routed through that queue rather than sent directly, so a card cannot
   * overtake the reply already in flight for the same conversation.
   * @param peerId - the peer to send to.
   * @param text - the text to send.
   */
  async sendToPeer(peerId: string, text: string): Promise<void> {
    this.enqueueReply(peerId, text)
  }

  /**
   * Queue one reply, split into messages the transport will accept.
   *
   * The cutting and the queueing live in {@link ./outbound}; this is the single
   * door every outbound text goes through, so the length ceiling cannot be
   * forgotten at a call site. Synchronous for the same reason the outbound
   * function is: the queue starts its pump in the same call, and the reply path
   * is detached.
   * @param peerId - the conversation to answer.
   * @param text - the text to send.
   */
  private enqueueReply(peerId: string, text: string): void {
    this.outbound(peerId, text, id => this.tokens.get(id))
  }

  /** Wait for queued work to finish; call after {@link run} in tests. */
  async settled(): Promise<void> {
    await this.running
    // Flush whatever the debounce still holds: the poll loop has ended, so a
    // timer that would fire later would be after the caller stopped waiting.
    await this.inbound?.drain()
    // A delivery adds its `whenIdle` wait to `turnWork` only after it hands
    // the message to the agent. Keep taking snapshots until none is left, or
    // an added wait could be missed and `settled()` could return mid-turn.
    while (this.turnWork.size > 0) await Promise.allSettled([...this.turnWork])
    // Commands may still be running after the loop exits; their replies are
    // queued from inside them, so waiting for the queue first would miss them.
    await Promise.allSettled([...this.commandWork])
    await this.replies.drain()
  }

  /**
   * Stop the loop and release every session this channel owns.
   *
   * The order is what keeps a reply from being lost. Draining the queue first
   * looks right and is not: a turn still in flight commits its
   * `assistant/message` *after* that drain, so the answer is enqueued into a
   * queue nobody waits on again - and WeChat never replays it. So the turns
   * settle first, and only then is the queue drained.
   *
   * The loop is awaited **last**, not first: a poll already in flight is aborted
   * by the controller and resolves on its own, and waiting for the whole loop
   * before the turns would make every stop wait out one more poll cycle before
   * flushing the replies it exists to flush.
   */
  async stop(): Promise<void> {
    // Released before anything is awaited: a card still open holds a turn that
    // is itself holding work `stop` would otherwise wait on, so waiting first
    // would hang the shutdown on the very card being abandoned.
    this.cards?.dispose()
    this.controller?.abort()
    // Deliver what the debounce still holds before waiting on the turns. The
    // cursor already advanced past these messages at the transport, so WeChat
    // will not replay them; dropping them here would lose them. `flushAll`
    // starts every delivery synchronously, so the tasks are in `turnWork`.
    void this.inbound?.flushAll()
    // The turns it started: each one enqueues its answer as it commits, so the
    // drain below has to run after this rather than before it.
    // Bounded, and giving up is reported: the reply is lost either way, and
    // only that line says why the user saw nothing. A delivery in flight adds
    // its `whenIdle` wait only when it finishes, so keep snapshotting rather
    // than miss that wait.
    await this.settleTurnWork(this.options.turnSettleTimeoutMs ?? DEFAULT_TURN_SETTLE_TIMEOUT_MS)
    await Promise.allSettled([...this.commandWork])
    // Now the queue holds everything that will ever be queued for this run.
    await this.replies.drain()
    // Awaited last, so a poll still unwinding cannot queue a reply behind the
    // drain that already ran.
    await this.running?.catch(() => {})
    this.running = undefined
    this.controller = undefined
    await this.peers.disposeAll()
    this.tokens.clear()
    this.typingHolds.clear()
    this.sessionToPeer.clear()
    this.outbox.clear()
  }

  /**
   * Wait for all tracked turn work, bounded by one overall timeout.
   *
   * A snapshot can miss a wait that a delivery adds when it finishes; reusing
   * the remaining time until none is left keeps the bound and counts the work
   * that was still there at the deadline.
   * @param timeoutMs - the longest to wait in total.
   * @returns true when every tracked turn settled in time.
   */
  private async settleTurnWork(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (this.turnWork.size > 0) {
      const pending = [...this.turnWork]
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        this.options.onStopStalled?.(pending.length)
        return false
      }
      if (!await settleWithin(pending, remaining)) {
        this.options.onStopStalled?.(this.turnWork.size)
        return false
      }
    }
    return true
  }

  /**
   * Subscribe to committed session events.
   *
   * This is the production wiring: the reply path reads the durable
   * `assistant/message` event, so without this subscription the model's answer
   * has no route back to WeChat.
   *
   * Returns a disposer rather than relying on the context's own lifetime,
   * because the two differ: a `Channel` is built per run, while the context it
   * subscribes on outlives every run. Relying on the context would leave one
   * listener behind per restart, each holding a channel that has already been
   * stopped.
   * @param events - the event surface to subscribe on.
   * @returns a disposer that unsubscribes.
   */
  attach(events: SessionEventsLike): () => void {
    return events.on('session/event', (session, event) => {
      // The working directory comes off the session header, which is where a
      // presented file's relative path is relative to - this process's own cwd
      // is a different directory.
      this.onSessionEvent(String(session.id), event, session.header?.cwd)
    })
  }

  /**
   * Take one committed session event.
   *
   * Called by {@link attach} for every log append. Exposed separately so the
   * routing can be tested without a session store.
   * @param sessionId - the session the event belongs to.
   * @param event - the committed event.
   * @param cwd - the session's working directory, used to resolve a relative
   *   presented path. Absent leaves such a path unresolved rather than guessing.
   */
  onSessionEvent(sessionId: string, event: unknown, cwd?: string): void {
    // Only sessions this channel created are its to answer for.
    const peerId = this.sessionToPeer.get(sessionId)
    if (peerId === undefined) return

    // An explicitly requested mid-turn bubble: a successful `wechat_say` tool
    // call, never ordinary assistant narration. The text comes from the tool
    // arguments (via the router) and shares the reply queue with final answers.
    const outbox = this.outbox.observe(sessionId, event)
    if (outbox !== undefined) {
      this.enqueueReply(peerId, outbox)
      return
    }

    // A declared deliverable is a second kind of answer, alongside the model's
    // text - so it is routed before the text check, which would otherwise
    // return early for an event that carries no assistant message.
    const files = presentedFilesFrom(event, cwd ?? '')
    if (files !== undefined) {
      this.sendDeliverables(peerId, files)
      return
    }

    const text = extractAssistantText(event as never)
    if (text === undefined) return
    this.enqueueReply(peerId, text)
  }

  /**
   * Send declared deliverables, reporting a failure instead of throwing.
   *
   * Detached because `session/event` is a synchronous emit shared with the reply
   * path: an await here would hold up every other listener, and a rejection
   * would become an unhandled one inside the session service.
   * @param peerId - the conversation that produced the files.
   * @param files - the declared files.
   */
  private sendDeliverables(peerId: string, files: readonly PresentedFile[]): void {
    const send = this.options.sendDeliverables
    if (send === undefined) return
    void send(peerId, files, this.tokens.get(peerId)).catch((error: unknown) => {
      this.options.onReplyError?.(error, peerId, files.map(file => file.path).join(', '))
    })
  }
  /**
   * Answer one slash command for a peer, outside the peer's queue and without
   * delivering it to the model: the reply is the command's own output.
   * @param peerId - the peer whose message carried the command.
   * @param text - the command line.
   * @returns whether the line was a command, rather than a skill invocation to
   *   be delivered as a turn.
   */
  private async handleCommand(peerId: string, text: string): Promise<boolean> {
    const { outcome } = await routeCommandLine(text, {
      handleLocal: command => runLocalCommand(command, this.localCommandContext(peerId)),
      executeNative: async line => {
        const execute = this.options.executeNativeCommand
        if (execute === undefined) return undefined
        // The harness resolves a command against an agent's own scoped view, so
        // a native command needs a session even when it is the peer's first
        // message. Creating it here is what lets `/goal …` open a conversation.
        const handle = await this.peers.sessionFor(peerId)
        return execute(line, handle.agent)
      },
      claimsSkill: this.skillClaim(peerId),
    })
    // `undefined` means the line belongs to the agent - a skill invocation. The
    // caller delivers it like ordinary text rather than answering it here.
    if (outcome === undefined) return false
    this.enqueueReply(peerId, outcome.text ?? `${outcome.kind === 'success' ? '完成' : '失败'}`)
    return true
  }

  /**
   * The skill predicate for one peer, bound to its conversation.
   *
   * A preset can mount skills the global layer lacks, so the answer needs the
   * peer's live agent and directory - not just the line.
   * @param peerId - the peer whose line is being classified.
   * @returns the predicate, or `undefined` when this deployment has no skills.
   */
  private skillClaim(peerId: string): ((name: string) => Promise<boolean>) | undefined {
    const claims = this.options.claimsSkill
    if (claims === undefined) return undefined
    return async name => {
      const handle = this.peers.handleFor(peerId)
      return await claims(name, handle?.agent, await this.peers.cwdFor(peerId))
    }
  }

  /**
   * The context this channel's own commands run against.
   * @param peerId - the peer whose command is running.
   * @returns the command context.
   */
  private localCommandContext(peerId: string): LocalCommandContext {
    return createCommandContext({
      peerId,
      peers: this.peers,
      ...(this.options.accountId === undefined ? {} : { accountId: this.options.accountId }),
      ...(this.options.cancelRunning === undefined ? {} : { cancelRunning: this.options.cancelRunning }),
      cancel: peer => this.lifecycle.cancel(peer),
      ...(this.cards === undefined ? {} : { cancelCards: (peer: string) => this.cards!.withdrawAll(peer) }),
      endSession: peer => this.lifecycle.end(peer),
      changeCwd: async (peer, path) => {
        // Validated before anything is torn down: a typo must cost the user a
        // message, not the conversation they were in.
        const resolved = await resolveDirectory(path)
        await this.lifecycle.endIn(peer, resolved)
        return resolved
      },
      ...(this.options.nativeCommands === undefined ? {} : { nativeCommands: this.options.nativeCommands }),
      ...(this.options.skills === undefined ? {} : { skills: this.options.skills }),
      ...(this.options.models === undefined ? {} : { models: this.options.models }),
    })
  }

  /** Options passed to every `create`/`resume` for a peer's session. */
  private get createOptions(): { provider?: string; model?: string } {
    const options = this.options.sessionOptions
    return options === undefined ? {} : { provider: options.provider, model: options.model }
  }

  /**
   * Prepare a message's media, when this deployment can.
   *
   * Inlined rather than delegated, and the no-media case returns **before any
   * `await`**. That is not a micro-optimisation: an extra suspension point here
   * defers the delivery of the inbound message by a microtask, which is enough to
   * change when the turn's `assistant/message` is committed relative to the reply
   * subscription - and a real test caught exactly that.
   *
   * A deployment with no preparer delivers the label alone rather than failing:
   * the text the user typed must still arrive.
   * @param media - the descriptors the parser found, if any.
   * @returns the content blocks and notes, both empty when there is no media.
   */
  private async prepareMedia(media: readonly InboundMedia[] | undefined): Promise<{ parts: readonly ContentBlock[]; notes: readonly string[] }> {
    if (media === undefined || media.length === 0) return { parts: [], notes: [] }
    const prepare = this.options.prepareMedia
    if (prepare === undefined) return { parts: [], notes: [] }
    return await prepare(media)
  }

  /**
   * Take one hold on a peer's typing indicator.
   *
   * A delivery that steers a running turn overlaps the turn it joins: the
   * indicator must stay up until every hold has seen the agent go idle, and a
   * second hold must not replace the first one's renewal timer. The first hold
   * starts it; the last release withdraws it.
   * @param peerId - the conversation the indicator belongs to.
   */
  private async beginTyping(peerId: string): Promise<void> {
    const holds = (this.typingHolds.get(peerId) ?? 0) + 1
    this.typingHolds.set(peerId, holds)
    if (holds > 1) return
    try {
      // Awaited so the indicator is visible before the first model token could
      // be. The production indicator is silent on failure because the
      // decoration must never cost a reply; a fake that throws is a caller bug.
      await this.options.typing?.start(peerId)
    } catch (error) {
      this.typingHolds.delete(peerId)
      throw error
    }
  }

  /**
   * Release one hold; the last one withdraws the indicator.
   * @param peerId - the conversation the indicator belongs to.
   */
  private async endTyping(peerId: string): Promise<void> {
    const holds = this.typingHolds.get(peerId) ?? 0
    if (holds > 1) {
      this.typingHolds.set(peerId, holds - 1)
      return
    }
    this.typingHolds.delete(peerId)
    await this.options.typing?.stop(peerId)
  }

  /**
   * Deliver one message to its agent, then wait for the turn off the queue.
   *
   * The hand-off is the whole serialized part: once it has returned, the
   * message is in the agent's inbox, so the next same-peer message can reach
   * the dispatcher and be steered into this turn while it is still running.
   * The wait for `whenIdle` is tracked in `turnWork` instead, which is what
   * keeps `settled()` and `stop()` waiting for the committed answer without
   * holding up the next delivery.
   * @param peerId - the conversation being answered.
   * @param message - the raw message, for error reporting.
   * @param agent - the agent the delivery goes to.
   * @param deliver - the synchronous hand-off to the agent.
   */
  private async deliverTurn(
    peerId: string,
    message: unknown,
    agent: ChannelAgent,
    deliver: () => void,
  ): Promise<void> {
    await this.beginTyping(peerId)
    try {
      deliver()
    } catch (error) {
      await this.endTyping(peerId)
      throw error
    }
    this.waitForTurn(peerId, message, agent)
  }

  /**
   * Wait for a delivered turn to settle and track it in `turnWork`.
   *
   * `whenIdle` is whole-agent silence: while it waits, another message for the
   * same peer must still be able to arrive and be steered, so the wait cannot
   * own the peer's delivery slot. Errors are reported the way the in-handler
   * wait used to report them, through `onMessageError`.
   * @param peerId - the conversation being answered.
   * @param message - the raw message, for error reporting.
   * @param agent - the agent the delivery went to.
   */
  private waitForTurn(peerId: string, message: unknown, agent: ChannelAgent): void {
    const wait = (async () => {
      try {
        await agent.whenIdle?.()
      } finally {
        // In `finally` because a turn that failed still has to take the
        // indicator down; an indicator left running reads as a hung bot.
        await this.endTyping(peerId)
      }
    })()
    let tracked: Promise<void>
    tracked = wait.catch((error: unknown) => {
      this.options.onMessageError?.(error, message)
    }).finally(() => {
      this.turnWork.delete(tracked)
    })
    this.turnWork.add(tracked)
  }

  /** Read, parse, and deliver one polled message. */
  private async handleMessage(message: unknown): Promise<void> {
    const parsed = parseInboundMessage(message as never)
    if (parsed === undefined) return

    // Asked before **anything** else in this method, and that position is the
    // rule rather than a detail. A command is answered below by the channel's own
    // runtime - `/model` rewrites this plugin's provider and model, `/cwd` moves
    // the conversation to any directory on the host, `/new` ends it - so a gate
    // placed after the command routing would leave a stranger able to change the
    // operator's configuration while merely being refused a conversation. Before
    // `sessionFor` for the same reason: a refused peer must not get a session
    // created for it, or the refusal leaks an agent into the registry.
    //
    // Nothing is sent back. Answering "not authorized" would confirm to the
    // sender that the bot is alive, and a stranger has no way to act on it; the
    // operator learns the peer id from the report instead, which is exactly the
    // string to paste into `allow`.
    if (!this.options.access.allows(parsed.peerId)) {
      this.options.onPeerDenied?.(parsed.peerId)
      return
    }

    // Remembered before delivery: the token belongs to this inbound message, and
    // the reply it triggers reads it back.
    this.tokens.set(parsed.peerId, parsed.contextToken)

    // A command is answered here rather than delivered: the channel knows the
    // answer, so running a turn for it would burn the user's tokens answering
    // a question this plugin already knows.
    //
    // A `/name` that turns out to be a **skill** is the exception, and the
    // reason the answer is a boolean: the harness recognizes that gesture by
    // scanning the delivered message, so the line has to reach the agent or the
    // invocation `/skills` advertises can never work from WeChat.
    if (parseCommandLine(parsed.text) !== undefined) {
      if (await this.handleCommand(parsed.peerId, parsed.text)) return
    }

    // A card reply is answered here too, and for a stronger reason: it is the
    // answer to a question the *running* turn is blocked on. Delivering it would
    // both queue it behind that turn and hand the model text it should not see.
    if (this.cards !== undefined && await this.cards.answer(parsed.peerId, parsed.text)) return

    const handle = await this.peers.sessionFor(parsed.peerId)
    this.sessionToPeer.set(String(handle.agent.id), parsed.peerId)
    this.peers.require(handle)
    // Prepared before the turn starts, so the first thing the model sees is the
    // complete message rather than an image arriving as a second turn.
    // A reference whose text never arrived is reported, because "quoted nothing"
    // and "quoted something unreadable" are indistinguishable in the delivered
    // message and need different fixes.
    if (parsed.quoted === true && parsed.quote === undefined) {
      this.options.onUnreadableQuote?.(`from ${parsed.peerId}`)
    }
    const prepared = await this.prepareMedia(parsed.media)
    this.options.onTurnStarted?.()
    // Started only now: the commands and card replies above returned already,
    // and neither is the bot working on a prompt.
    const agent = agentOf(handle)
    await this.deliverTurn(parsed.peerId, message, agent, () => {
      deliverInbound(agent, { ...parsed, ...prepared }, { isLive: () => this.peers.has(parsed.peerId) })
    })
  }

  /**
   * Deliver one debounced batch of a peer's messages as a single turn.
   *
   * These are only ordinary messages: commands, card replies and skill lines
   * bypass the buffer in `serialize` using the same classification this file's
   * single-message path uses. So a batch keeps the sequence a single message
   * has - access gate, token, session, media, typing, one delivery (steer or
   * followup) - and the only thing new is that the user message carries every
   * item in arrival order. The wait for idle is scheduled after the delivery
   * like the single-message path's, off the peer's delivery queue.
   * @param peerId - the conversation the messages came from.
   * @param messages - the raw messages collected by the debounce buffer.
   */
  private async handleBatch(peerId: string, messages: readonly unknown[]): Promise<void> {
    const parsed: InboundMessage[] = []
    for (const message of messages) {
      const p = parseInboundMessage(message as never)
      if (p === undefined) continue
      if (!this.options.access.allows(p.peerId)) {
        this.options.onPeerDenied?.(p.peerId)
        continue
      }
      parsed.push(p)
    }
    if (parsed.length === 0) return

    // The reply must echo the newest token in the batch: it is the most recent
    // credential the conversation issued, and the others may already be stale.
    const last = parsed[parsed.length - 1] as InboundMessage
    this.tokens.set(peerId, last.contextToken)

    for (const p of parsed) {
      if (p.quoted === true && p.quote === undefined) {
        this.options.onUnreadableQuote?.(`from ${p.peerId}`)
      }
    }

    const handle = await this.peers.sessionFor(peerId)
    this.sessionToPeer.set(String(handle.agent.id), peerId)
    this.peers.require(handle)

    const inputs: InboundInput[] = []
    for (const p of parsed) {
      const prepared = await this.prepareMedia(p.media)
      inputs.push({
        peerId: p.peerId,
        text: p.text,
        contextToken: p.contextToken,
        messageId: p.messageId,
        ...(p.quote === undefined ? {} : { quote: p.quote }),
        ...(p.quoted === true ? { quoted: true as const } : {}),
        ...(prepared.parts.length === 0 ? {} : { parts: prepared.parts }),
        ...(prepared.notes.length === 0 ? {} : { notes: prepared.notes }),
      })
    }

    this.options.onTurnStarted?.()
    const agent = agentOf(handle)
    await this.deliverTurn(peerId, messages[messages.length - 1], agent, () => {
      deliverInboundBatch(agent, inputs, { isLive: () => this.peers.has(peerId) })
    })
  }
}

/** The text a raw message carries, when it has any. */
function textOf(message: unknown): string | undefined {
  return parseInboundMessage(message as never)?.text
}

/** The peer id a raw message claims to come from, when it has one. */
function peerIdOf(message: unknown): string | undefined {
  const parsed = parseInboundMessage(message as never)
  return parsed?.peerId
}

/** The agent inside a handle, as this module uses it. */
function agentOf(handle: AgentHandleLike): ChannelAgent {
  return handle.agent as unknown as ChannelAgent
}
