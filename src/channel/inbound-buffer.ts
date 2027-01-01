/**
 * Debouncing one peer's consecutive messages into a single batch.
 *
 * WeChat users type in fragments: "帮我看看" / "这个报错" / [screenshot]. The
 * channel used to deliver each fragment as its own turn, because the poll loop
 * handed every message straight to the peer queue. A debounce window turns
 * those fragments into one prompt - one turn, one answer - without delaying a
 * command or a card reply, which never enter this buffer at all.
 *
 * The buffer is deliberately transport-agnostic: it knows peer ids, items and
 * a clock, nothing about DSH or WeChat. `Channel` owns the policy (what may be
 * buffered, and what a batch becomes); this module owns the timing.
 *
 * @module dsh-channel-wechat/channel/inbound-buffer
 */

/** An opaque timer handle; tests may replace the scheduler. */
export type InboundTimer = unknown

/** Collaborators and policy for {@link createInboundBuffer}. */
export interface InboundBufferOptions<T> {
  /** Quiet period after the latest message, in milliseconds. */
  debounceMs: number
  /**
   * Longest a message may wait after the FIRST one while more keep arriving.
   *
   * Without this cap a user who types continuously would keep resetting the
   * window and the agent would never start.
   */
  maxWaitMs: number
  /** Deliver one peer's accumulated items as a batch. */
  onFlush: (peerId: string, items: readonly T[]) => Promise<void> | void
  /** Observe a delivery failure the caller's promise could not carry. */
  onError?: (error: unknown, peerId: string, items: readonly T[]) => void
  /** Schedule a callback; defaults to an unref'd timeout. */
  schedule?: (work: () => void, ms: number) => InboundTimer
  /** Cancel a scheduled callback. */
  cancel?: (handle: InboundTimer) => void
  /** Monotonic milliseconds; defaults to `Date.now`. */
  now?: () => number
}

/** A debounce buffer keyed by peer. */
export interface InboundBuffer<T> {
  /** Add one item to its peer's pending batch, opening or extending the window. */
  push: (peerId: string, item: T) => void
  /** Deliver everything pending for this peer now; resolves when the batch settled. */
  flush: (peerId: string) => Promise<void>
  /** Deliver every peer's pending batch now; resolves when they all settled. */
  flushAll: () => Promise<void>
  /** Flush until no items or deliveries remain; convenient in tests and shutdown. */
  drain: () => Promise<void>
  /** Cancel timers and forget buffered items (in-flight deliveries are not awaited). */
  dispose: () => void
  /** Number of buffered items, excluding deliveries already in flight. */
  readonly pending: number
}

interface Pending<T> {
  items: T[]
  /** When this batch's first item arrived; the max-wait deadline counts from here. */
  firstAt: number
  timer: InboundTimer | undefined
}

/** The default pause after the last message before a batch is delivered. */
export const DEFAULT_INBOUND_DEBOUNCE_MS = 3_000

/** The default cap on how far the sliding window may push a batch's deadline. */
export const DEFAULT_INBOUND_DEBOUNCE_MAX_WAIT_MS = 10_000

/**
 * Build a per-peer debounce buffer.
 * @param options - timing, delivery callback, and injectable clock/scheduler.
 * @returns the buffer.
 */
export function createInboundBuffer<T>(options: InboundBufferOptions<T>): InboundBuffer<T> {
  const debounceMs = Math.max(0, options.debounceMs)
  // A cap below the quiet period could only make every batch flush at the cap,
  // which is a different feature than the one asked for. Clamp rather than
  // refuse: the effective policy is "wait the quiet period, never past max".
  const maxWaitMs = Math.max(debounceMs, options.maxWaitMs)
  const now = options.now ?? Date.now
  const schedule = options.schedule ?? ((work, ms) => {
    const handle = setTimeout(work, ms)
    // An idle debounce must not be the last thing holding the process open
    // during shutdown; the poll loop keeps the process alive while it matters.
    ;(handle as { unref?: () => void }).unref?.()
    return handle
  })
  const cancel = options.cancel ?? ((handle) => { clearTimeout(handle as ReturnType<typeof setTimeout>) })

  const entries = new Map<string, Pending<T>>()
  const inFlight = new Set<Promise<void>>()

  /** Call `onFlush` and track its settlement, never letting a rejection escape. */
  const deliver = (peerId: string, items: readonly T[]): Promise<void> => {
    let result: Promise<void> | void
    try {
      result = options.onFlush(peerId, items)
    } catch (error) {
      options.onError?.(error, peerId, items)
      return Promise.resolve()
    }
    const settled = Promise.resolve(result).catch((error: unknown) => {
      options.onError?.(error, peerId, items)
    })
    inFlight.add(settled)
    void settled.then(() => { inFlight.delete(settled) })
    return settled
  }

  /** Remove the pending entry and hand its items to the delivery callback. */
  const takeAndDeliver = (peerId: string, entry: Pending<T>): Promise<void> => {
    entries.delete(peerId)
    if (entry.timer !== undefined) {
      cancel(entry.timer)
      entry.timer = undefined
    }
    return deliver(peerId, entry.items)
  }

  const arm = (peerId: string, entry: Pending<T>): void => {
    const at = now()
    const remaining = Math.max(0, entry.firstAt + maxWaitMs - at)
    const delay = Math.min(debounceMs, remaining)
    entry.timer = schedule(() => {
      // A timer from an earlier window may still fire after a replacement;
      // only the entry's current timer is allowed to flush it.
      const current = entries.get(peerId)
      if (current !== entry) return
      void takeAndDeliver(peerId, entry)
    }, delay)
  }

  return {
    push(peerId: string, item: T): void {
      let entry = entries.get(peerId)
      if (entry === undefined) {
        entry = { items: [], firstAt: now(), timer: undefined }
        entries.set(peerId, entry)
      }
      entry.items.push(item)
      if (entry.timer !== undefined) cancel(entry.timer)
      arm(peerId, entry)
    },

    flush(peerId: string): Promise<void> {
      const entry = entries.get(peerId)
      if (entry === undefined) return Promise.resolve()
      return takeAndDeliver(peerId, entry)
    },

    flushAll(): Promise<void> {
      const peers = [...entries.keys()]
      const pending: Promise<void>[] = []
      for (const peerId of peers) pending.push(this.flush(peerId))
      return Promise.all(pending).then(() => undefined)
    },

    async drain(): Promise<void> {
      while (entries.size > 0 || inFlight.size > 0) {
        if (entries.size > 0) await this.flushAll()
        if (inFlight.size > 0) await Promise.all([...inFlight])
      }
    },

    dispose(): void {
      for (const entry of entries.values()) {
        if (entry.timer !== undefined) cancel(entry.timer)
      }
      entries.clear()
    },

    get pending(): number {
      let total = 0
      for (const entry of entries.values()) total += entry.items.length
      return total
    },
  }
}
