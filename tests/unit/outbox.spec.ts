/**
 * The mid-turn outbox reads only explicit `wechat_say` tool calls.
 *
 * These are unit checks of the event grammar: which events complete an
 * outbox message, and which must stay silent (failed calls, wrong tool names,
 * narration).
 */

import { describe, expect, it } from 'vitest'
import { OutboxRouter, outboxTextFromArguments, OUTBOX_TOOL_NAME } from '../../src/bridge/outbox.ts'

const call = (callId: string, text: string, name = OUTBOX_TOOL_NAME) => ({
  type: 'tool/call',
  data: { turn: 1, step: 1, callId, name, arguments: JSON.stringify({ text }) },
})

const result = (callId: string, isError = false) => ({
  type: 'tool/result',
  data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: callId, isError, content: [] } },
})

const dispatch = (text: string, isError = false) => ({
  type: 'tool/ptc-dispatch',
  data: { rootCallId: 'root', parentCallId: 'root', subCallId: 'sub', name: OUTBOX_TOOL_NAME, arguments: { text }, isError, content: [] },
})

describe('reading outbox text from tool arguments', () => {
  it('accepts the JSON string a native tool call carries', () => {
    expect(outboxTextFromArguments(JSON.stringify({ text: '先去查一下' }))).toBe('先去查一下')
  })

  it('accepts the already-parsed object a PTC dispatch carries', () => {
    expect(outboxTextFromArguments({ text: '还差最后一步' })).toBe('还差最后一步')
  })

  it('ignores malformed, empty, or non-text arguments', () => {
    expect(outboxTextFromArguments('not json')).toBeUndefined()
    expect(outboxTextFromArguments({ text: '   ' })).toBeUndefined()
    expect(outboxTextFromArguments({ text: 42 })).toBeUndefined()
    expect(outboxTextFromArguments(null)).toBeUndefined()
  })
})

describe('the outbox router', () => {
  it('sends only when the outbox tool call succeeds', () => {
    const router = new OutboxRouter()
    expect(router.observe('s1', call('c1', '先看这个'))).toBeUndefined()
    expect(router.observe('s1', result('c1'))).toBe('先看这个')
  })

  it('does not speak for a failed or denied call', () => {
    const router = new OutboxRouter()
    router.observe('s1', call('c1', '不该发出去'))
    expect(router.observe('s1', result('c1', true))).toBeUndefined()
    // The pending entry was consumed; a stray second result cannot trigger it.
    expect(router.observe('s1', result('c1'))).toBeUndefined()
  })

  it('ignores other tools’ calls and narration', () => {
    const router = new OutboxRouter()
    expect(router.observe('s1', call('c1', 'x', 'bash'))).toBeUndefined()
    expect(router.observe('s1', result('c1'))).toBeUndefined()
    expect(router.observe('s1', {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '让我先看一下：' }] }, turn: 1, step: 1 },
    })).toBeUndefined()
  })

  it('reads a successful PTC dispatch directly, and ignores an errored one', () => {
    const router = new OutboxRouter()
    expect(router.observe('s1', dispatch('run_code 里说一句'))).toBe('run_code 里说一句')
    expect(router.observe('s1', dispatch('不该发出去', true))).toBeUndefined()
  })

  it('keeps pending calls per session', () => {
    const router = new OutboxRouter()
    router.observe('s1', call('c1', '给 s1'))
    expect(router.observe('s2', result('c1'))).toBeUndefined()
    expect(router.observe('s1', result('c1'))).toBe('给 s1')
  })

  it('drops abandoned calls when their turn ends', () => {
    const router = new OutboxRouter()
    router.observe('s1', call('c1', '被取消了'))
    router.observe('s1', { type: 'turn/end', data: { turn: 1, reason: 'cancelled' } })
    expect(router.observe('s1', result('c1'))).toBeUndefined()
  })

  it('ignores malformed outbox calls without throwing', () => {
    const router = new OutboxRouter()
    expect(router.observe('s1', { type: 'tool/call', data: { name: OUTBOX_TOOL_NAME, arguments: '{bad json', callId: 'c1' } })).toBeUndefined()
    expect(router.observe('s1', { type: 'tool/result', data: {} })).toBeUndefined()
    expect(router.observe('s1', null)).toBeUndefined()
  })
})
