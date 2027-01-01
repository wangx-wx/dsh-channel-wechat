/**
 * The channel over a real agent loop.
 *
 * Everything else in this suite stubs the registry. This one does not: it
 * mounts the production agent loop, registers a scripted model adapter, and
 * drives a message through to a committed `assistant/message` — which is the
 * event the reply path actually reads. That is the difference between "the
 * pieces are wired to something registry-shaped" and "the pieces are wired to
 * the thing the harness runs".
 *
 * The only stand-ins are the two platform boundaries: the poll and the WeChat
 * send.
 */

import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import { LlmAdapter, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it } from 'vitest'
import { Channel } from '../../src/channel/channel.ts'
import { createNativeCommandExecutor, createNativeCommandLister } from '../../src/bridge/native-commands.ts'
import { deliverInbound, type AgentLike } from '../../src/bridge/dispatcher.ts'
import { openAccess } from '../support/access.ts'

/** A model that answers every call with one fixed line of text. */
class ScriptedAdapter extends LlmAdapter {
  /** @param reply - the text every call produces. */
  constructor(private readonly reply: string) {
    super()
  }

  override async * stream(): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: this.reply }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: this.reply } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const contexts: Context[] = []
const channels: Channel[] = []

afterEach(async () => {
  while (channels.length > 0) await channels.pop()?.stop()
  while (contexts.length > 0) await contexts.pop()?.fiber.dispose()
})

/**
 * Mount a real loop and a channel over it.
 * @param reply - what the scripted model answers.
 * @param messages - the messages the first poll returns.
 */
/**
 * The persona text the web app bundle configures.
 *
 * Copied from `packages/bundle/web-app/cordis.patch.yml`. It matters because
 * the prompts reference `{{model}}` and `{{cwd}}`, and a prompt variable with no
 * value fails the whole turn before the provider is called. The testkit mounts
 * `SystemPrompt` with its defaults, where both persona strings are empty, so
 * with a bare `mountAgentLoopTestDependencies` these references never appear and
 * the failure is invisible.
 *
 * That is exactly how two live defects escaped this file: a session created
 * without a model, and one created without a `cwd`. Both arrived as "the user
 * sent a message and got nothing".
 */
const WEB_APP_SYSTEM_PROMPT = {
  personaPrefix: 'You are a coding agent powered by the {{model}} model.',
  personaSuffix: 'Your working directory is {{cwd}}.',
}

async function boot(reply: string, messages: unknown[]) {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: WEB_APP_SYSTEM_PROMPT })
  const harness = await mountAgentLoopTestHarness(ctx)
  // Registered before any work starts; the loop resolves its adapter per call.
  ctx.llm.registerAdapter(['wechat-scripted'], new ScriptedAdapter(reply))

  const sent: { peerId: string; text: string; token: string | undefined }[] = []
  let clock = 0
  let polls = 0

  const channel = new Channel({
    access: openAccess(),
    registry: ctx.agents as never,
    poll: async () => {
      polls += 1
      return polls === 1 ? { msgs: messages, get_updates_buf: 'c1' } : { msgs: [], get_updates_buf: 'c1' }
    },
    send: async (peerId, text, token) => void sent.push({ peerId, text, token }),
    saveCursor: async () => {},
    sleep: async (ms: number) => { clock += ms },
    now: () => clock,
    pollTimeoutMs: 1_000,
    maxRunMs: 3_000,
    // The session must select the scripted provider; otherwise the loop asks
    // the environment's model configuration and no adapter matches.
    sessionOptions: { provider: 'wechat-scripted', model: 'scripted' },
    cwd: '/work',
  })
  // The production wiring: the channel listens to committed session events, so
  // the model's answer has a route back out.
  channel.attach(ctx as never)
  channels.push(channel)

  return { ctx, channel, sent, harness, polls: () => polls }
}

/** A wire message from one peer. */
function inbound(text: string, token = 'ctx-1') {
  return {
    message_id: 1,
    from_user_id: 'user-7',
    message_type: 1,
    message_state: 2,
    context_token: token,
    item_list: [{ type: 1, text_item: { text } }],
  }
}

describe('a real agent answers a WeChat message', () => {
  it('turns a polled message into the assistant text sent back to WeChat', async () => {
    const { channel, sent } = await boot('hello from the model', [inbound('hi')])

    await channel.run()
    await channel.settled()

    // The whole chain in one assertion: poll -> parse -> session -> real model
    // loop -> committed assistant/message -> reply queue -> WeChat send.
    expect(sent).toEqual([{ peerId: 'user-7', text: 'hello from the model', token: 'ctx-1' }])
  })

  it('commits the user message to the session log', async () => {
    // Delivery is only "durable" if the message actually reaches the log; this
    // is what the plan's requirement of model-visibility means in practice.
    //
    // `snapshotEvents` is deprecated for production use, but reading back a log
    // in a test is exactly the observation it still provides, and the
    // alternative is querying through a wire interface this test does not need.
    const { ctx, channel } = await boot('ok', [inbound('remember me')])

    await channel.run()
    await channel.settled()

    const session = ctx.agents.get(SessionId('channel-wechat-user-7'))
    const events = session?.session.snapshotEvents() ?? []
    const userMessage = events.find(event => event.type === 'user/message')
    expect(JSON.stringify(userMessage)).toContain('remember me')
  })
})

describe('a steer whose status read went stale', () => {
  it('starts a turn on a real idle agent instead of stranding the message', async () => {
    // The dispatcher reads `status` just before sending. If the running turn
    // ends in that gap, the chosen `steer` has to wake the now-idle driver.
    // DSH's loop does: `steer` sends to next-step with wakeup, and an idle
    // driver starts a turn whose first claim drains next-step before next-turn.
    // This pins that guarantee against the real agent loop, not a fake.
    const { ctx, channel } = await boot('hello from the model', [inbound('hi')])
    await channel.run()
    await channel.settled()

    const agent = ctx.agents.get(SessionId('channel-wechat-user-7'))
    expect(agent).toBeDefined()
    if (agent === undefined) return
    // One turn already finished, so the driver is idle and this is the stale
    // read that a turn ending inside the check/send gap would give.
    expect(agent.status).toBe('idle')
    const stale: AgentLike = {
      get status() { return 'running' as const },
      followup: message => agent.followup(message),
      steer: message => agent.steer(message),
    }

    deliverInbound(stale, {
      peerId: 'user-7', text: 'late supplement', contextToken: 'ctx-2', messageId: 2,
    })
    await agent.whenIdle()

    // DSH's steer on an idle driver opened a new turn rather than parking the
    // message: the supplement is in the log and the model answered again.
    const events = agent.session.snapshotEvents()
    expect(events.some(event => event.type === 'user/message'
      && JSON.stringify(event.data).includes('late supplement'))).toBe(true)
    expect(events.filter(event => event.type === 'assistant/message').length).toBeGreaterThanOrEqual(2)
  })

  it('recovers a steer sent while the driver was already winding down', async () => {
    // DSH flips its status to idle one microtask after the last inbox check.
    // A message delivered in between still reads `running`, so it is steered;
    // the exiting driver never wakes for that next-step item and it is parked
    // on the idle agent. The dispatcher's follow-up microtask must spot it
    // there and re-deliver it as a follow-up.
    const { ctx, channel } = await boot('hello from the model', [inbound('hi')])
    await channel.run()
    await channel.settled()

    const agent = ctx.agents.get(SessionId('channel-wechat-user-7'))
    expect(agent).toBeDefined()
    if (agent === undefined) return

    // A listener on `turn/end` runs synchronously before the driver's await
    // resumes to set the phase idle. Its queued microtask therefore reads the
    // exact wind-down state (status still `running`, no pending item).
    let scheduled = false
    ctx.on('session/event', (_session, event) => {
      if (scheduled || event.type !== 'turn/end') return
      scheduled = true
      queueMicrotask(() => {
        deliverInbound(agent, {
          peerId: 'user-7', text: 'late supplement', contextToken: undefined, messageId: 2,
        })
      })
    })

    deliverInbound(agent, {
      peerId: 'user-7', text: 'another question', contextToken: undefined, messageId: 1,
    })
    await agent.whenIdle()

    const events = agent.session.snapshotEvents()
    expect(events.some(event => event.type === 'user/message'
      && JSON.stringify(event.data).includes('late supplement'))).toBe(true)
    expect(events.filter(event => event.type === 'assistant/message').length).toBeGreaterThanOrEqual(2)
  })
})

describe('/stop over a real agent loop', () => {
  it('interrupts a running turn and answers the peer', async () => {
    // M3's acceptance criterion. The turn below never finishes on its own, so
    // the only way this test ends is if /stop actually reaches the live agent
    // while that turn is in flight.
    const ctx = new Context()
    contexts.push(ctx)
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: WEB_APP_SYSTEM_PROMPT })
    await mountAgentLoopTestHarness(ctx)

    // A model that honors cancellation the way a real adapter must.
    class Hanging extends LlmAdapter {
      override async * stream(options: { signal?: AbortSignal }): AsyncIterable<StreamChunk> {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 10_000)
          options.signal?.addEventListener('abort', () => {
            clearTimeout(timer)
            reject(new Error('aborted'))
          }, { once: true })
        })
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.llm.registerAdapter(['wechat-hanging'], new Hanging())

    const sent: { peerId: string; text: string }[] = []
    let clock = 0
    let polls = 0
    // Both messages arrive through the poll, so the test drives the same path a
    // profile does - including the monitor's queue, which is where a command
    // would otherwise wait behind the turn it is meant to stop.
    const channel = new Channel({
    access: openAccess(),
      registry: ctx.agents as never,
      poll: async () => {
        polls += 1
        if (polls === 1) {
          return {
            msgs: [{
              message_id: 1, from_user_id: 'user-7', message_type: 1,
              item_list: [{ type: 1, text_item: { text: 'a very long task' } }],
            }],
            get_updates_buf: 'c1',
          }
        }
        if (polls === 2) {
          return {
            msgs: [{
              message_id: 2, from_user_id: 'user-7', message_type: 1, context_token: 'ctx-1',
              item_list: [{ type: 1, text_item: { text: '/stop' } }],
            }],
            get_updates_buf: 'c2',
          }
        }
        return { msgs: [], get_updates_buf: `c${String(polls)}` }
      },
      send: async (peerId, text) => void sent.push({ peerId, text }),
      saveCursor: async () => {},
      sleep: async (ms: number) => { clock += ms },
      now: () => clock,
      pollTimeoutMs: 1_000,
      maxRunMs: 5_000,
      sessionOptions: { provider: 'wechat-hanging', model: 'hanging' },
    })
    channel.attach(ctx as never)
    channels.push(channel)

    const started = Date.now()
    await channel.run()
    await channel.settled()
    const elapsed = Date.now() - started

    // The hanging model would run for 10 seconds; anything near that means the
    // stop never reached it.
    expect(elapsed).toBeLessThan(5_000)
    expect(sent.map(entry => entry.text).join('')).toContain('停止')
  }, 30_000)
})

describe('the harness\'s own commands over WeChat', () => {
  it('runs a registered harness command and sends its reply', async () => {
    // M3's other acceptance clause: a native command answers over WeChat. The
    // command is registered on a real runtime, so this proves the forwarding
    // reaches the surface the harness actually serves rather than a stub.
    const ctx = new Context()
    contexts.push(ctx)
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: WEB_APP_SYSTEM_PROMPT })
    await ctx.plugin(CommandRuntime)
    await mountAgentLoopTestHarness(ctx)

    const commands = ctx.get('commands') as unknown as { register: (definition: unknown) => void }
    commands.register({
      name: 'probe-native',
      description: 'a command the harness owns',
      handler: () => ({ kind: 'success', text: 'native reply' }),
    })

    // The provider must match what the session selects, even though no model
    // call happens: a session with no adapter would fail to create.
    const sent: { peerId: string; text: string }[] = []
    let clock = 0
    let polls = 0
    const channel = new Channel({
    access: openAccess(),
      registry: ctx.agents as never,
      poll: async () => {
        polls += 1
        if (polls === 1) {
          return {
            msgs: [{
              message_id: 1, from_user_id: 'user-7', message_type: 1, context_token: 'ctx-1',
              item_list: [{ type: 1, text_item: { text: '/probe-native' } }],
            }],
            get_updates_buf: 'c1',
          }
        }
        return { msgs: [], get_updates_buf: `c${String(polls)}` }
      },
      send: async (peerId, text) => void sent.push({ peerId, text }),
      saveCursor: async () => {},
      sleep: async (ms: number) => { clock += ms },
      now: () => clock,
      pollTimeoutMs: 1_000,
      maxRunMs: 3_000,
      sessionOptions: { provider: 'wechat-scripted', model: 'scripted' },
      cwd: '/work',
      executeNativeCommand: createNativeCommandExecutor({ commands: commands as never }),
      nativeCommands: createNativeCommandLister({ commands: commands as never }),
    })
    channel.attach(ctx as never)
    channels.push(channel)

    await channel.run()
    await channel.settled()

    // The command needs a session to resolve against, which the channel
    // creates before forwarding; the reply is the harness's own text.
    expect(sent.map(entry => entry.text).join('')).toContain('native reply')
  }, 30_000)
})

describe('a message with no answer still reaches the agent', () => {
  it('does not send anything when the model produces no text', async () => {
    // A tool-only turn is a real outcome; sending an empty bubble is not.
    const { channel, sent } = await boot('', [inbound('do something')])

    await channel.run()
    await channel.settled()

    expect(sent).toEqual([])
  })
})

describe('the owner ending a run', () => {
  it('stops polling and settles when the signal it was started with aborts', async () => {
    // The Host's shutdown aborts the owner and then waits for the event loop to
    // drain. A Channel that reads only its own controller never notices, so its
    // 35-second poll stays open and the process outlives the Host's graceful
    // deadline - which is what makes the Desktop updater refuse to install.
    //
    // This is the wiring test: the signal is passed in exactly as `runtime`
    // passes it, and the poll is held open exactly as `getUpdates` holds one.
    const ctx = new Context()
    contexts.push(ctx)
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: WEB_APP_SYSTEM_PROMPT })
    await mountAgentLoopTestHarness(ctx)

    const owner = new AbortController()
    let polls = 0
    let sawSignal: AbortSignal | undefined
    const channel = new Channel({
    access: openAccess(),
      registry: ctx.agents as never,
      poll: (_cursor, _timeoutMs, signal) => {
        polls += 1
        sawSignal = signal
        // A held long poll: it settles only when the signal it was given aborts.
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      },
      send: async () => {},
      saveCursor: async () => {},
      sleep: async () => {},
      now: () => 0,
      pollTimeoutMs: 35_000,
      signal: owner.signal,
    })
    channels.push(channel)

    const running = channel.run()
    // Let the first poll start before ending the run, so the case under test is
    // an abort while a request is in flight rather than one before it.
    await Promise.resolve()
    expect(polls).toBe(1)

    owner.abort()

    await expect(running).resolves.toBeUndefined()
    // The request itself must have been handed the abort: racing the loop
    // against a signal it never forwards leaves the socket open.
    expect(sawSignal).toBeDefined()
    expect(sawSignal?.aborted).toBe(true)
  })
})
