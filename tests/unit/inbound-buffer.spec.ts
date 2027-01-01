/**
 * Timing and batching rules for the inbound debounce buffer.
 *
 * The clock is manual: a wall-clock test would either be slow or flaky, and
 * these suites are about the window arithmetic (quiet period, sliding cap,
 * per-peer independence) rather than about timers.
 */

import { describe, expect, it } from 'vitest'
import { createInboundBuffer } from '../../src/channel/inbound-buffer.ts'

interface ScheduledTask {
  at: number
  work: () => void
  cancelled: boolean
}

/** A clock whose timers only fire when the test advances it. */
function manualClock(start = 0) {
  let clock = start
  const tasks: ScheduledTask[] = []
  return {
    now: () => clock,
    schedule: (work: () => void, ms: number) => {
      const task: ScheduledTask = { at: clock + ms, work, cancelled: false }
      tasks.push(task)
      return task
    },
    cancel: (handle: unknown) => { (handle as ScheduledTask).cancelled = true },
    advance(ms: number) {
      const target = clock + ms
      while (true) {
        const due = tasks
          .filter(task => !task.cancelled && task.at <= target)
          .sort((a, b) => a.at - b.at)[0]
        if (due === undefined) break
        tasks.splice(tasks.indexOf(due), 1)
        clock = due.at
        due.work()
      }
      clock = target
    },
  }
}

describe('a per-peer inbound debounce buffer', () => {
  it('delivers consecutive messages as one batch after the quiet window', () => {
    const clock = manualClock()
    const batches: { peerId: string; items: string[] }[] = []
    const buffer = createInboundBuffer<string>({
      debounceMs: 3_000,
      maxWaitMs: 10_000,
      now: clock.now,
      schedule: clock.schedule,
      cancel: clock.cancel,
      onFlush: (peerId, items) => { batches.push({ peerId, items: [...items] }) },
    })

    buffer.push('u', 'a')
    clock.advance(1_000)
    buffer.push('u', 'b')
    // The second message resets the quiet window: 3s after the last one.
    clock.advance(2_999)
    expect(batches).toEqual([])
    clock.advance(1)
    expect(batches).toEqual([{ peerId: 'u', items: ['a', 'b'] }])
  })

  it('caps the total wait at maxWaitMs while messages keep arriving', () => {
    const clock = manualClock()
    const batches: string[][] = []
    const buffer = createInboundBuffer<string>({
      debounceMs: 100,
      maxWaitMs: 250,
      now: clock.now,
      schedule: clock.schedule,
      cancel: clock.cancel,
      onFlush: (_peerId, items) => { batches.push([...items]) },
    })

    buffer.push('u', 'a') // deadline 100
    clock.advance(90)
    buffer.push('u', 'b') // deadline 190
    clock.advance(90)
    buffer.push('u', 'c') // remaining cap 70 -> deadline 250
    clock.advance(69)
    expect(batches).toEqual([])
    clock.advance(1)
    expect(batches).toEqual([['a', 'b', 'c']])
  })

  it('keeps different peers on independent windows', () => {
    const clock = manualClock()
    const batches: string[] = []
    const buffer = createInboundBuffer<string>({
      debounceMs: 3_000,
      maxWaitMs: 10_000,
      now: clock.now,
      schedule: clock.schedule,
      cancel: clock.cancel,
      onFlush: (peerId, items) => { batches.push(`${peerId}:${items.join(',')}`) },
    })

    buffer.push('a', '1')
    clock.advance(1_000)
    buffer.push('b', '2')
    clock.advance(2_000)
    expect(batches).toEqual(['a:1'])
    clock.advance(1_000)
    expect(batches).toEqual(['a:1', 'b:2'])
  })

  it('flush delivers pending items immediately and does not repeat them', async () => {
    const clock = manualClock()
    const batches: string[][] = []
    const buffer = createInboundBuffer<string>({
      debounceMs: 3_000,
      maxWaitMs: 10_000,
      now: clock.now,
      schedule: clock.schedule,
      cancel: clock.cancel,
      onFlush: (_peerId, items) => { batches.push([...items]) },
    })

    buffer.push('u', 'a')
    await buffer.flush('u')
    expect(batches).toEqual([['a']])
    await buffer.flush('u')
    expect(batches).toEqual([['a']])
    clock.advance(10_000)
    expect(batches).toEqual([['a']])
  })

  it('flushAll hands every peer’s batch to onFlush', async () => {
    const clock = manualClock()
    const batches: string[] = []
    const buffer = createInboundBuffer<string>({
      debounceMs: 3_000,
      maxWaitMs: 10_000,
      now: clock.now,
      schedule: clock.schedule,
      cancel: clock.cancel,
      onFlush: (peerId, items) => { batches.push(`${peerId}:${items.join(',')}`) },
    })

    buffer.push('a', '1')
    buffer.push('b', '2')
    expect(buffer.pending).toBe(2)
    await buffer.flushAll()
    expect(batches.sort()).toEqual(['a:1', 'b:2'])
    expect(buffer.pending).toBe(0)
  })

  it('dispose cancels timers and drops buffered items', () => {
    const clock = manualClock()
    const batches: string[][] = []
    const buffer = createInboundBuffer<string>({
      debounceMs: 3_000,
      maxWaitMs: 10_000,
      now: clock.now,
      schedule: clock.schedule,
      cancel: clock.cancel,
      onFlush: (_peerId, items) => { batches.push([...items]) },
    })

    buffer.push('u', 'a')
    buffer.dispose()
    clock.advance(10_000)
    expect(batches).toEqual([])
    expect(buffer.pending).toBe(0)
  })

  it('reports a failing delivery and keeps accepting later batches', async () => {
    const clock = manualClock()
    const errors: unknown[] = []
    const batches: string[][] = []
    let fail = true
    const buffer = createInboundBuffer<string>({
      debounceMs: 100,
      maxWaitMs: 1_000,
      now: clock.now,
      schedule: clock.schedule,
      cancel: clock.cancel,
      onError: error => { errors.push(error) },
      onFlush: (_peerId, items) => {
        if (fail) throw new Error('boom')
        batches.push([...items])
      },
    })

    buffer.push('u', 'a')
    await buffer.flush('u')
    expect(errors).toHaveLength(1)

    fail = false
    buffer.push('u', 'b')
    await buffer.flush('u')
    expect(batches).toEqual([['b']])
  })

  it('drain flushes pending items and awaits an asynchronous delivery', async () => {
    const clock = manualClock()
    const batches: string[][] = []
    const buffer = createInboundBuffer<string>({
      debounceMs: 3_000,
      maxWaitMs: 10_000,
      now: clock.now,
      schedule: clock.schedule,
      cancel: clock.cancel,
      onFlush: async (_peerId, items) => {
        await Promise.resolve()
        batches.push([...items])
      },
    })

    buffer.push('u', 'a')
    await buffer.drain()
    expect(batches).toEqual([['a']])
    expect(buffer.pending).toBe(0)
  })
})
