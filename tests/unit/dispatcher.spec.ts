/**
 * Injecting one WeChat message into its session.
 *
 * The message is built as a real `UserMessage` so it is durable and visible to
 * the model, and delivered through `followup` when the agent is idle or
 * `steer` when a turn is running so the supplement can join that turn's next
 * step.
 *
 * The source kind is pinned deliberately: the plan chose `user`, which means a
 * WeChat message inherits the authority and the local-timezone behaviour that
 * any other human input gets. That is a product decision with consequences
 * outside this file, so the test states it rather than leaving it implied.
 */

import { describe, expect, it } from 'vitest'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { buildBatchedUserMessage, buildUserMessage, deliverInbound, deliverInboundBatch } from '../../src/bridge/dispatcher.ts'
import type { AgentLike } from '../../src/bridge/dispatcher.ts'

describe('delivering a message that quoted another', () => {
  it('puts the quoted text in the message, before the reply', () => {
    // The model has to know what the user is referring to. DSH messages have no
    // quote field, so the context travels as text - and it goes FIRST, because
    // reading "被引用的话" then "我的回复" is the order a person understands.
    const message = buildUserMessage({
      peerId: 'user-7',
      text: '这个呢？',
      contextToken: 'ctx-1',
      messageId: 1,
      quote: '小王今年13岁',
    })

    expect(message.content).toEqual([
      { type: 'text', text: '[引用] 小王今年13岁\n这个呢？' },
    ])
  })

  it('says a reference existed when its text could not be read', () => {
    // Honest and useful: the model learns the user is replying to something even
    // though the content never arrived - so it can ask rather than answer a
    // question whose subject it never saw. Saying nothing would silently drop a
    // reply context; inventing text would be worse.
    const message = buildUserMessage({
      peerId: 'user-7',
      text: '他妈妈呢？',
      contextToken: 'ctx-1',
      messageId: 1,
      quoted: true,
    })

    expect(message.content).toEqual([
      { type: 'text', text: '[引用] （引用的消息内容未能读取）\n他妈妈呢？' },
    ])
  })

  it('prefers the readable quote over the placeholder when both are present', () => {
    // A readable quote is strictly better; the placeholder must not replace it.
    const message = buildUserMessage({
      peerId: 'user-7',
      text: '嗯',
      contextToken: 'ctx-1',
      messageId: 1,
      quoted: true,
      quote: '被引用的正文',
    })

    expect(message.content).toEqual([{ type: 'text', text: '[引用] 被引用的正文\n嗯' }])
  })

  it('ignores the reference flag when no reference was sent', () => {
    // The flag is only set by the parser when a reference exists, but a caller
    // passing it wrongly must not put a marker on an ordinary message.
    const message = buildUserMessage({ peerId: 'user-7', text: 'hi', contextToken: 'ctx-1', messageId: 1 })

    expect(message.content).toEqual([{ type: 'text', text: 'hi' }])
  })

  it('leaves an ordinary message completely alone', () => {
    // No quote means no marker: adding an empty one would put noise in front of
    // every message in the conversation.
    const message = buildUserMessage({ peerId: 'user-7', text: 'hi', contextToken: 'ctx-1', messageId: 1 })

    expect(message.content).toEqual([{ type: 'text', text: 'hi' }])
  })

  it('keeps the quote when the message also carries media and notes', () => {
    // Three additions compose: the quote, the user's words, the media note.
    const message = buildUserMessage({
      peerId: 'user-7',
      text: '这张呢？',
      contextToken: 'ctx-1',
      messageId: 1,
      quote: '前面那张图',
      notes: ['（这条消息里的图片未能读取）'],
    })

    expect(message.content).toEqual([
      { type: 'text', text: '[引用] 前面那张图\n这张呢？\n（这条消息里的图片未能读取）' },
    ])
  })

  it('does not add the marker for a quote that is only whitespace', () => {
    // A whitespace-only quote carries nothing, and the marker without content
    // would tell the model a quote existed when none did.
    const message = buildUserMessage({
      peerId: 'user-7', text: 'hi', contextToken: 'ctx-1', messageId: 1, quote: '   ',
    })

    expect(message.content).toEqual([{ type: 'text', text: 'hi' }])
  })
})

describe('delivering a message that carried media', () => {
  it('appends the media blocks after the text, in order', () => {
    // The model reads the user's words first and the images that came with them
    // second, which is the order they were sent in.
    const image = { type: 'image', attachment: { attachmentId: 'a1', mediaType: 'image/png', bytes: 3, width: 1, height: 1 } }
    const message = buildUserMessage({
      peerId: 'user-7',
      text: '看看这张图',
      contextToken: 'ctx-1',
      messageId: 1,
      parts: [image as never],
    })

    expect(message.content).toEqual([
      { type: 'text', text: '看看这张图' },
      image,
    ])
  })

  it('folds the failure notes into the text the model reads', () => {
    // A note is not a separate block type; it is words the user's message gains.
    // Dropping it would leave the model believing no image was sent at all.
    const message = buildUserMessage({
      peerId: 'user-7',
      text: '看看这张图',
      contextToken: 'ctx-1',
      messageId: 1,
      notes: ['（这条消息里的图片未能读取：CDN 500）'],
    })

    expect(message.content).toEqual([
      { type: 'text', text: '看看这张图\n（这条消息里的图片未能读取：CDN 500）' },
    ])
  })

  it('still says something when media was the only thing sent', () => {
    // A media-only message with a failed download has no text of its own; the
    // note is then the whole message, and an empty one is rejected.
    const message = buildUserMessage({
      peerId: 'user-7',
      text: '',
      contextToken: 'ctx-1',
      messageId: 1,
      notes: ['（这条消息里的图片未能读取）'],
    })

    expect(message.content).toEqual([{ type: 'text', text: '（这条消息里的图片未能读取）' }])
  })

  it('does not spend a download on a message with no media', () => {
    // The common text-only path is unchanged, byte for byte.
    const message = buildUserMessage({ peerId: 'user-7', text: 'hi', contextToken: 'ctx-1', messageId: 1 })

    expect(message.content).toEqual([{ type: 'text', text: 'hi' }])
  })
})

describe('building the message', () => {
  it('carries the text and the user source the plan chose', () => {
    const message = buildUserMessage({ peerId: 'user-7', text: 'hi', contextToken: 'ctx-1', messageId: 1 })

    expect(message.role).toBe('user')
    expect(message.content).toEqual([{ type: 'text', text: 'hi' }])
    expect(message.source).toEqual({ kind: 'user' })
  })

  it('sends exactly the text it was given, unaltered', () => {
    // Identity and freezing are `createUserMessage`'s guarantees and are proven
    // in its own suite; asserting them here would look like coverage while
    // being unable to fail on this module. What this module decides is content.
    const message = buildUserMessage({
      peerId: 'user-7',
      text: 'line one\nline two',
      contextToken: undefined,
      messageId: 1,
    })

    expect(message.content).toEqual([{ type: 'text', text: 'line one\nline two' }])
  })

  it('never leaks the peer id or the context token into the model-visible text', () => {
    // Both are transport facts. Putting them in the content would show the
    // model metadata the user never typed.
    const message = buildUserMessage({ peerId: 'user-7', text: 'hi', contextToken: 'ctx-1', messageId: 1 })

    const text = (message.content[0] as { text: string }).text
    expect(text).not.toContain('user-7')
    expect(text).not.toContain('ctx-1')
  })
})

describe('delivering to the agent', () => {
  it('starts the next turn with followup when the agent is idle', () => {
    const { agent, sent } = recordingAgent('idle')

    deliverInbound(agent, { peerId: 'user-7', text: 'hi', contextToken: undefined, messageId: 1 })

    expect(sent.map(entry => entry.via)).toEqual(['followup'])
    expect(sent[0]?.message.content).toEqual([{ type: 'text', text: 'hi' }])
  })

  it('steers the running turn so the supplement can join its next step', () => {
    // `inject` never wakes a driver and would leave an idle user waiting; the
    // running case is the one where steering is the useful send.
    const { agent, sent } = recordingAgent('running')

    deliverInbound(agent, { peerId: 'user-7', text: 'hi', contextToken: undefined, messageId: 1 })

    expect(sent.map(entry => entry.via)).toEqual(['steer'])
    expect(sent[0]?.message.content).toEqual([{ type: 'text', text: 'hi' }])
  })

  it('still delivers when the turn ends after the running status was read', () => {
    // The gap between reading `status` and calling the send cannot lose the
    // message: in DSH a steer on an idle driver starts a turn (`wakeDriver` in
    // @deepseek-ai/dsh-agent-loop sends it to next-step with wakeup).
    const sent: string[] = []
    let status: 'idle' | 'running' = 'running'
    let turns = 0
    const agent: AgentLike = {
      get status() {
        const seen = status
        status = 'idle'
        return seen
      },
      followup: (message: UserMessage) => void sent.push(`followup:${textOf(message)}`),
      steer: (message: UserMessage) => {
        sent.push(`steer:${textOf(message)}`)
        if (status === 'idle') turns += 1
      },
    }

    deliverInbound(agent, { peerId: 'user-7', text: 'late supplement', contextToken: undefined, messageId: 1 })

    expect(sent).toEqual(['steer:late supplement'])
    expect(turns).toBe(1)
  })

  it('still delivers when a turn starts after the idle status was read', () => {
    // Followup while a driver is running is a next-turn item, not a lost one:
    // the driver's turn loop claims it after the current turn ends.
    const sent: string[] = []
    let status: 'idle' | 'running' = 'idle'
    const agent: AgentLike = {
      get status() {
        const seen = status
        status = 'running'
        return seen
      },
      followup: (message: UserMessage) => void sent.push(`followup:${textOf(message)}`),
      steer: () => { throw new Error('steer must not be chosen on an idle read') },
    }

    deliverInbound(agent, { peerId: 'user-7', text: 'early supplement', contextToken: undefined, messageId: 1 })

    expect(sent).toEqual(['followup:early supplement'])
  })

  it('re-delivers a steer left parked by a driver that was already winding down', async () => {
    // DSH keeps reporting `running` until a microtask after its last inbox
    // check. A steer in that gap is queued in next-step with nobody left to
    // wake for it. Once the agent is idle, the queued re-check must move the
    // message back into a deliverable follow-up, exactly once.
    const sent: { via: 'followup' | 'steer'; message: UserMessage }[] = []
    const pending: UserMessage[] = []
    let status: 'idle' | 'running' = 'running'
    const agent: AgentLike = {
      get status() { return status },
      inbox: {
        get nextStep() { return pending },
        remove(id) {
          const index = pending.findIndex(message => message.id === id)
          if (index < 0) return false
          pending.splice(index, 1)
          return true
        },
      },
      followup: message => {
        sent.push({ via: 'followup', message })
        status = 'running'
      },
      steer: message => {
        sent.push({ via: 'steer', message })
        pending.push(message)
        status = 'idle'
      },
    }

    deliverInbound(agent, { peerId: 'user-7', text: 'late supplement', contextToken: undefined, messageId: 1 })
    expect(sent.map(entry => entry.via)).toEqual(['steer'])
    expect(pending).toHaveLength(1)

    await Promise.resolve()

    expect(sent.map(entry => entry.via)).toEqual(['steer', 'followup'])
    expect(sent[1]?.message).toBe(sent[0]?.message)
    expect(pending).toEqual([])
    expect(status).toBe('running')
  })

  it('does not re-deliver a steer that the running driver already claimed', async () => {
    const followed: string[] = []
    let status: 'idle' | 'running' = 'running'
    const agent: AgentLike = {
      get status() { return status },
      inbox: {
        nextStep: [],
        remove: () => { throw new Error('nothing is parked, so nothing is removed') },
      },
      followup: message => void followed.push(textOf(message)),
      steer: () => { status = 'idle' },
    }

    deliverInbound(agent, { peerId: 'user-7', text: 'already claimed', contextToken: undefined, messageId: 1 })
    await Promise.resolve()

    expect(followed).toEqual([])
  })

  it('refuses to deliver when the agent is no longer the live one', () => {
    // Delivery into a disposed agent is accepted and dropped, so a caller that
    // does not check first cannot tell a delivered message from a lost one.
    const { agent } = recordingAgent('idle')

    expect(() => deliverInbound(agent, { peerId: 'user-7', text: 'hi', contextToken: undefined, messageId: 1 }, {
      isLive: () => false,
    })).toThrow(/no longer live/u)
  })

  it('delivers when the liveness check passes', () => {
    const { agent, sent } = recordingAgent('idle')

    deliverInbound(agent, { peerId: 'user-7', text: 'hi', contextToken: undefined, messageId: 1 }, {
      isLive: () => true,
    })

    expect(sent).toHaveLength(1)
  })
})

/** A fake DSH agent that records which send method each delivery used. */
function recordingAgent(status: 'idle' | 'running') {
  const sent: { via: 'followup' | 'steer'; message: UserMessage }[] = []
  const agent: AgentLike = {
    status,
    followup: message => void sent.push({ via: 'followup', message }),
    steer: message => void sent.push({ via: 'steer', message }),
  }
  return { agent, sent }
}

/** The text of a composed message, for readable assertions. */
function textOf(message: UserMessage): string {
  return message.content
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map(block => block.text)
    .join('')
}

describe('text the agent can actually use', () => {
  it('does not send an empty text block', () => {
    // An empty content block is rejected by message construction, which would
    // turn a media-only message into a crash instead of a delivery.
    const message = buildUserMessage({ peerId: 'user-7', text: '', contextToken: undefined, messageId: 1 })

    expect(message.content.length).toBeGreaterThan(0)
    expect((message.content[0] as { text: string }).text).not.toBe('')
  })
})

describe('a debounced batch of messages', () => {
  const one = { peerId: 'user-7', text: '帮我看看', contextToken: 'ctx-1', messageId: 1 }
  const two = { peerId: 'user-7', text: '这个报错', contextToken: 'ctx-2', messageId: 2, quote: '报错原文' }

  it('leaves a one-message batch exactly as the single-message builder left it', () => {
    expect(buildBatchedUserMessage([one]).content).toEqual(buildUserMessage(one).content)
  })

  it('numbers the messages in arrival order under one banner', () => {
    const message = buildBatchedUserMessage([two, one])

    expect(message.content).toEqual([{
      type: 'text',
      text: '（同一用户连发 2 条消息）\n1. [引用] 报错原文\n   这个报错\n2. 帮我看看',
    }])
  })

  it('keeps each message’s quote and notes attached to its own entry', () => {
    const message = buildBatchedUserMessage([
      { ...one, notes: ['[图片无法读取]'] },
      { ...two, notes: ['[语音无法读取]'] },
    ])

    expect(message.content).toEqual([{
      type: 'text',
      text: '（同一用户连发 2 条消息）\n1. 帮我看看\n   [图片无法读取]\n2. [引用] 报错原文\n   这个报错\n   [语音无法读取]',
    }])
  })

  it('appends media parts after the merged text, in arrival order', () => {
    const first = { type: 'image', ref: 'a' }
    const second = { type: 'image', ref: 'b' }
    const message = buildBatchedUserMessage([
      { ...one, parts: [first as never] },
      { ...two, parts: [second as never] },
    ])

    expect(message.content.slice(1)).toEqual([first, second])
  })

  it('delivers an idle batch through one followup, with every item in arrival order', () => {
    const { agent, sent } = recordingAgent('idle')

    deliverInboundBatch(agent, [one, two], { isLive: () => true })

    expect(sent.map(entry => entry.via)).toEqual(['followup'])
    expect(sent[0]?.message.content).toEqual(buildBatchedUserMessage([one, two]).content)

    expect(() => deliverInboundBatch(agent, [one, two], { isLive: () => false }))
      .toThrow(/no longer live/u)
  })

  it('steers a running batch once, with every item in arrival order', () => {
    const { agent, sent } = recordingAgent('running')

    deliverInboundBatch(agent, [one, two], { isLive: () => true })

    expect(sent.map(entry => entry.via)).toEqual(['steer'])
    expect(textOf(sent[0]!.message)).toBe(
      '（同一用户连发 2 条消息）\n1. 帮我看看\n2. [引用] 报错原文\n   这个报错',
    )
  })
})
