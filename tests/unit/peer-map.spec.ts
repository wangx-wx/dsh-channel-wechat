/**
 * The map from a WeChat peer to the DSH session that serves it.
 *
 * Three failure modes live here and nowhere else:
 *  - creating a second agent for an id already in use throws, so a map that
 *    does not reuse its handles breaks on the second message;
 *  - `followup` on a disposed agent accepts the message and drops it, so a
 *    stale handle looks like a working channel that never answers;
 *  - `resume` throws when the session does not exist, so existence has to be
 *    probed rather than assumed.
 *
 * The registry is injected, so the map's own logic is verified without an
 * agent loop; the real composition is proved separately.
 */

import { describe, expect, it } from 'vitest'
import { PeerMap, sessionIdFor } from '../../src/bridge/peer-map.ts'

/**
 * A stand-in for the pieces of `ctx.agents` the map uses.
 *
 * It mirrors the real registry where it matters: `create` throws for an id that
 * is already live, `get` returns undefined once an agent is gone, and the
 * handle's disposer releases the id. A stub that allowed a duplicate create
 * would hide the reuse bug this suite exists to catch.
 */
function fakeRegistry(options: {
  existingSessions?: string[]
  /** Preset ids the stored sessions recorded, read back on resume. */
  recordedPresets?: Record<string, string>
  /** Directories the stored sessions recorded, read back on resume. */
  recordedCwds?: Record<string, string>
  /**
   * Sessions another owner already holds a write handle for.
   *
   * The real failure is thrown by the persistence backend, before any agent is
   * published: this is the shape a channel sees when the Web app restored the
   * session the GUI had open.
   */
  writeLeaseHeld?: string[]
  /**
   * Whether the lease holder's agent is already published in the registry.
   *
   * `false` models the narrower race: the lease is taken, the owner is still
   * resuming, and the agent appears only after the refusal.
   */
  publishLeaseHolder?: boolean
} = {}) {
  const created: string[] = []
  const resumed: string[] = []
  const disposed: string[] = []
  /** Every selection fragment the registry was handed, create or resume. */
  const asked: { kind: 'create' | 'resume'; sessionId: string; agentOptions?: unknown }[] = []
  /** Every metadata object the registry was handed, create only. */
  const metas: { sessionId: string; meta?: { cwd?: string; agentPreset?: string } }[] = []
  const live = new Map<string, { agent: { id: string }; dispose: () => Promise<void> }>()

  /** The error the persistence backend raises for a second write handle. */
  const leaseHeld = (sessionId: string): Error => {
    const error = new Error(`session "${sessionId}" is already owned by an active write handle`)
    error.name = 'SessionAlreadyOwnedError'
    return error
  }

  const makeHandle = (sessionId: string, cwd?: string) => {
    const handle = {
      // The session is what a permission preset is recorded on, so the fake
      // carries one: a handle without it would make the permission assertions
      // below pass vacuously. Its header is where `/cwd` reads the directory a
      // conversation actually runs in.
      agent: {
        id: sessionId,
        session: { id: sessionId, header: cwd === undefined ? {} : { cwd } },
      },
      dispose: async () => {
        disposed.push(sessionId)
        live.delete(sessionId)
      },
    }
    return handle
  }

  return {
    created,
    resumed,
    disposed,
    asked,
    metas,
    live,
    /**
     * Publish the lease holder's agent, as its own owner would.
     *
     * Exposed so a test can model the narrower race: the lease is taken first
     * and the agent shows up while the channel is already waiting.
     */
    publishLeaseHolder(sessionId: string) {
      live.set(sessionId, makeHandle(sessionId))
    },
    registry: {
      async create({ sessionId, agentOptions, meta }: {
        sessionId: string
        agentOptions?: unknown
        meta?: { cwd?: string; agentPreset?: string }
      }) {
        if (live.has(sessionId)) throw new Error(`already registered: ${sessionId}`)
        created.push(sessionId)
        asked.push({ kind: 'create', sessionId, agentOptions })
        metas.push({ sessionId, ...(meta === undefined ? {} : { meta }) })
        const handle = makeHandle(sessionId, meta?.cwd)
        live.set(sessionId, handle)
        return handle
      },
      async resume({ resumeSessionId, setup, agentOptions }: {
        resumeSessionId: string
        agentOptions?: unknown
        setup?: (agentCtx: unknown, agent: { session: { header: { agentPreset?: string } } }) => unknown
      }) {
        if (!(options.existingSessions ?? []).includes(resumeSessionId)) {
          throw new Error(`session not found: ${resumeSessionId}`)
        }
        if ((options.writeLeaseHeld ?? []).includes(resumeSessionId)) {
          // The refusal comes first and the agent comes later, which is the
          // order the Web app's own resume produces: it takes the lease, then
          // awaits setup, and only then is the agent in the registry.
          if (options.publishLeaseHolder === true) {
            setTimeout(() => { live.set(resumeSessionId, makeHandle(resumeSessionId)) }, 5)
          }
          throw leaseHeld(resumeSessionId)
        }
        resumed.push(resumeSessionId)
        asked.push({ kind: 'resume', sessionId: resumeSessionId, agentOptions })
        const handle = makeHandle(resumeSessionId, options.recordedCwds?.[resumeSessionId])
        live.set(resumeSessionId, handle)
        // The real registry awaits setup before publishing the agent, handing it
        // the session it loaded - which is where a resume reads the recorded
        // preset from.
        const recorded = options.recordedPresets?.[resumeSessionId]
        await setup?.(undefined, {
          session: { header: recorded === undefined ? {} : { agentPreset: recorded } },
        })
        return handle
      },
      get(sessionId: string) {
        return live.get(sessionId)?.agent
      },
    },
  }
}

describe('the model selection handed to the registry', () => {
  it('passes the configured selection to a resume, not only to a create', async () => {
    // The selection is not a creation-time fact: a resumed session's next loop
    // seeds its first request from `agentOptions`, so dropping it on resume
    // would quietly keep the old model after a switch. The same pair goes to
    // both calls.
    const f = fakeRegistry({ existingSessions: ['channel-wechat-user-7'] })
    const map = new PeerMap({
      registry: f.registry as never,
      sessionExists: async id => id === 'channel-wechat-user-7',
      sessionOptions: { provider: 'provider-b', model: 'model-b1' },
    })

    await map.sessionFor('user-7')

    expect(f.asked).toEqual([
      { kind: 'resume', sessionId: 'channel-wechat-user-7', agentOptions: { provider: 'provider-b', model: 'model-b1' } },
    ])
  })

  it('passes the configured selection to a create', async () => {
    const f = fakeRegistry()
    const map = new PeerMap({
      registry: f.registry as never,
      sessionExists: async () => false,
      sessionOptions: { provider: 'provider-b', model: 'model-b1' },
    })

    await map.sessionFor('user-7')

    expect(f.asked).toEqual([
      { kind: 'create', sessionId: 'channel-wechat-user-7', agentOptions: { provider: 'provider-b', model: 'model-b1' } },
    ])
  })

})

describe('reusing a session for one peer', () => {
  it('creates the session on first contact and reuses it afterwards', async () => {
    // Creating a second agent for a live id throws, so returning a fresh handle
    // per message would break the channel from the second message on.
    const f = fakeRegistry()
    const map = new PeerMap({ registry: f.registry as never })

    const first = await map.sessionFor('user-7')
    const second = await map.sessionFor('user-7')

    expect(first).toBe(second)
    expect(f.created).toEqual([first.agent.id])
  })

  it('gives different peers different sessions', async () => {
    const f = fakeRegistry()
    const map = new PeerMap({ registry: f.registry as never })

    const a = await map.sessionFor('user-7')
    const b = await map.sessionFor('user-8')

    expect(a.agent.id).not.toBe(b.agent.id)
    expect(f.created).toHaveLength(2)
  })
})

describe('session identity', () => {
  it('derives an id a restart can find again', async () => {
    // The derivation has to be a pure function of the peer id: a random one
    // would make every restart a new session, losing the conversation.
    const first = new PeerMap({ registry: fakeRegistry().registry as never })
    const second = new PeerMap({ registry: fakeRegistry().registry as never })

    expect((await first.sessionFor('user-7')).agent.id).toBe((await second.sessionFor('user-7')).agent.id)
  })

  it('gives different peers different ids', async () => {
    const map = new PeerMap({ registry: fakeRegistry().registry as never })

    const a = (await map.sessionFor('user-7')).agent.id
    const b = (await map.sessionFor('user-8')).agent.id

    expect(a).not.toBe(b)
  })

  it('keeps generation zero on the id every existing session already has', () => {
    // An untouched peer must keep resuming the conversation it already has, so
    // the first generation cannot shift the id - existing sessions are stored
    // under exactly this name.
    expect(sessionIdFor('user-7', 0)).toBe('channel-wechat-user-7')
  })

  it('gives a later generation an id of its own', () => {
    // `/new` has no way to delete the stored session, so the new conversation
    // can only be a different id. If this collided, `/new` would resume the
    // conversation the user just ended.
    expect(sessionIdFor('user-7', 1)).not.toBe(sessionIdFor('user-7', 0))
    expect(sessionIdFor('user-7', 2)).not.toBe(sessionIdFor('user-7', 1))
  })

  it('does not confuse one peer\u2019s later generation with another peer\u2019s first', () => {
    // A rotated id is `escape(peer)~gN`, so a peer id that literally contains
    // `~g` is the case that could collide with it. Escaping BOTH families is what
    // prevents that: the escape always writes `~7E`, so `~g` can never occur
    // inside an escaped peer id, and the first `~g` in an id is always the
    // separator. Escaping only the rotated family would fail this line.
    expect(sessionIdFor('user~g1', 0)).not.toBe(sessionIdFor('user', 1))
  })

  it('leaves a real peer id untouched, so an existing session is still found', () => {
    // WeChat ids end in `@im.wechat` over `[A-Za-z0-9_.@-]`, none of which is
    // `~`, so the escape is the identity for every id the server actually issues.
    // That is what keeps generation zero byte-identical to the id of every
    // session that already exists on disk.
    const realPeerId = 'o9cq801j8x36C_4pcNTQF6aAqKIg@im.wechat'

    expect(sessionIdFor(realPeerId, 0)).toBe(`channel-wechat-${realPeerId}`)
  })
})

describe('resuming after a restart', () => {
  it('resumes an existing session instead of creating a duplicate', async () => {
    // A create for an id that already has persisted state would either throw
    // or start an empty conversation beside the stored one.
    const f = fakeRegistry({ existingSessions: ['channel-wechat-user-7'] })
    const map = new PeerMap({ registry: f.registry as never, sessionExists: async id => id === 'channel-wechat-user-7' })

    const session = await map.sessionFor('user-7')

    expect(session.agent.id).toBe('channel-wechat-user-7')
    expect(f.resumed).toEqual(['channel-wechat-user-7'])
    expect(f.created).toEqual([])
  })

  it('creates when the session does not exist yet', async () => {
    const f = fakeRegistry()
    const map = new PeerMap({ registry: f.registry as never, sessionExists: async () => false })

    await map.sessionFor('user-7')

    expect(f.created).toHaveLength(1)
    expect(f.resumed).toEqual([])
  })

  it("mounts the preset the session recorded, not the profile's current default", async () => {
    // A resumed session rebuilds the composition it was started with: the preset
    // decides which tools the agent has, and the recorded header is the only
    // durable record of it. Falling back to the profile's default would silently
    // hand an old conversation a different tool set than it ran with.
    const f = fakeRegistry({
      existingSessions: ['channel-wechat-user-7'],
      recordedPresets: { 'channel-wechat-user-7': 'minimal' },
    })
    const resolved: (string | undefined)[] = []
    const mounted: (string | undefined)[] = []
    const map = new PeerMap({
      registry: f.registry as never,
      sessionExists: async id => id === 'channel-wechat-user-7',
      presets: {
        resolve: (id?: string) => {
          resolved.push(id)
          return Promise.resolve({ id: id ?? 'from-profile' })
        },
        mount: (_ctx: unknown, id?: string) => {
          mounted.push(id)
          return Promise.resolve({ id: id ?? 'from-profile' })
        },
      },
    })

    await map.sessionFor('user-7')

    expect(mounted).toEqual(['minimal'])
    // Nothing asked the profile for a default: a resume's source of truth is the
    // session's own record, and `undefined` there is what recovers a session
    // created before this plugin joined a preset.
    expect(resolved).toEqual([])
  })

  it('mounts the profile default when the stored session recorded no preset', async () => {
    // A session created by an older version of this plugin has no recorded
    // preset, and its header cannot be edited. Resolving `undefined` gives it the
    // profile's default, which is how it recovers without being recreated.
    const f = fakeRegistry({ existingSessions: ['channel-wechat-user-7'] })
    const mounted: (string | undefined)[] = []
    const map = new PeerMap({
      registry: f.registry as never,
      sessionExists: async id => id === 'channel-wechat-user-7',
      presets: {
        resolve: (id?: string) => Promise.resolve({ id: id ?? 'from-profile' }),
        mount: (_ctx: unknown, id?: string) => {
          mounted.push(id)
          return Promise.resolve({ id: id ?? 'from-profile' })
        },
      },
    })

    await map.sessionFor('user-7')

    expect(mounted).toEqual([undefined])
  })
})

describe('a session another owner already holds', () => {
  it('adopts the live agent instead of resuming it', async () => {
    // The defect this suite exists for: the Web app restores the conversation
    // the GUI was last looking at, taking the session's write lease. A channel
    // that resumes it then fails with `SessionAlreadyOwnedError`, reports it to
    // a log, and drops every inbound message for its whole lifetime.
    const id = 'channel-wechat-user-7'
    const f = fakeRegistry({ existingSessions: [id] })
    f.publishLeaseHolder(id)
    const map = new PeerMap({ registry: f.registry as never, sessionExists: async () => true })

    const session = await map.sessionFor('user-7')

    // Resuming would have collided with the lease; adopting is what makes the
    // reboot continue the conversation instead of going mute.
    expect(f.resumed).toEqual([])
    expect(f.created).toEqual([])
    expect(session.agent.id).toBe(id)
    expect(map.has('user-7')).toBe(true)
  })

  it('adopts the agent that appears after the lease refused the resume', async () => {
    // The narrower race: the other owner holds the lease but has not published
    // its agent yet. Nothing can be resumed, but the refusal is not the final
    // word either - a short wait is.
    const id = 'channel-wechat-user-7'
    const f = fakeRegistry({ existingSessions: [id], writeLeaseHeld: [id], publishLeaseHolder: true })
    const map = new PeerMap({ registry: f.registry as never, sessionExists: async () => true })

    const session = await map.sessionFor('user-7')

    expect(f.resumed).toEqual([])
    expect(f.created).toEqual([])
    expect(session.agent.id).toBe(id)
  })

  it('does not dispose an adopted agent on shutdown', async () => {
    // A borrowed agent belongs to the owner that opened it. Disposing it would
    // close the user's GUI conversation every time the poll loop restarts - the
    // config page saves a volatile field and `apply` re-runs.
    const id = 'channel-wechat-user-7'
    const f = fakeRegistry({ existingSessions: [id] })
    f.publishLeaseHolder(id)
    const map = new PeerMap({ registry: f.registry as never, sessionExists: async () => true })
    await map.sessionFor('user-7')

    await map.disposeAll()

    expect(f.disposed).toEqual([])
    // The agent is still live for its real owner.
    expect(map.handleFor('user-7')).toBeUndefined()
    expect(f.live.has(id)).toBe(true)
  })

  it('still fails when the lease has no visible owner', async () => {
    // A writer this process cannot see (another window, a stale handle) leaves
    // nothing to adopt. Failing is correct; what must not happen is a silent
    // drop, so the error names the cause and what to do about it.
    const id = 'channel-wechat-user-7'
    const f = fakeRegistry({ existingSessions: [id], writeLeaseHeld: [id] })
    const map = new PeerMap({ registry: f.registry as never, sessionExists: async () => true })

    await expect(map.sessionFor('user-7')).rejects.toThrow(/held by another writer/u)
  })
})

describe('starting a new conversation', () => {
  it('uses a different session for the next message', async () => {
    // What `/new` promises. The session boundary offers no delete, so the only
    // way to start a fresh conversation is to address a different id.
    const f = fakeRegistry()
    const map = new PeerMap({ registry: f.registry as never })

    const before = await map.sessionFor('user-7')
    map.forget('user-7')
    await map.startNew('user-7')
    const after = await map.sessionFor('user-7')

    expect(after.agent.id).not.toBe(before.agent.id)
  })

  it('resumes the new conversation after a restart instead of the old one', async () => {
    // The generation has to be durable: an in-memory counter would honor `/new`
    // until the next restart and then silently resume the ended conversation.
    // A fresh map over a store that already says generation 1 is exactly what the
    // next process sees.
    const rotated = sessionIdFor('user-7', 1)
    const f = fakeRegistry({ existingSessions: [rotated] })
    const map = new PeerMap({
      registry: f.registry as never,
      sessionExists: async existing => existing === rotated,
      generations: { generation: async () => 1, startNew: async () => 2 },
    })

    await map.sessionFor('user-7')

    expect(f.resumed).toEqual([rotated])
    expect(f.created).toEqual([])
  })

  it('carries a rotation into the next process', async () => {
    // The write half of the same guarantee: `/new` must persist the new
    // generation, or the restart above would read the old one back.
    const f = fakeRegistry()
    const advanced: string[] = []
    const map = new PeerMap({
      registry: f.registry as never,
      generations: {
        generation: async () => 0,
        startNew: async peerId => {
          advanced.push(peerId)
          return 1
        },
      },
    })

    await map.startNew('user-7')

    expect(advanced).toEqual(['user-7'])
  })

  it('does not touch another peer\u2019s session', async () => {
    const f = fakeRegistry()
    const map = new PeerMap({ registry: f.registry as never })
    const other = await map.sessionFor('user-8')

    await map.startNew('user-7')
    const rebuiltOther = await map.sessionFor('user-8')

    expect(rebuiltOther).toBe(other)
  })
})

describe('a stale handle', () => {
  it('is not handed back once the agent is gone', async () => {
    // `followup` on a disposed agent accepts the message and drops it, so a
    // stale handle presents as a channel that silently stops answering.
    const f = fakeRegistry()
    const map = new PeerMap({ registry: f.registry as never })
    const session = await map.sessionFor('user-7')

    map.forget('user-7')
    await session.dispose()
    const rebuilt = await map.sessionFor('user-7')

    expect(rebuilt).not.toBe(session)
    expect(f.created).toHaveLength(2)
  })

  it('is not reused when something else disposed the agent', async () => {
    // The map is not told about every disposal: an owner fiber can tear an
    // agent down while this map still holds the handle. Reusing it would
    // deliver the next message into a disposed agent, which accepts it and
    // drops it, so the peer goes quiet with no error anywhere.
    const f = fakeRegistry()
    const map = new PeerMap({ registry: f.registry as never })
    const stale = await map.sessionFor('user-7')

    f.live.clear()

    expect(map.has('user-7')).toBe(false)
    const rebuilt = await map.sessionFor('user-7')
    expect(rebuilt).not.toBe(stale)
    expect(f.created).toEqual(['channel-wechat-user-7', 'channel-wechat-user-7'])
  })
})

describe('shutdown', () => {
  it('disposes every session it owns', async () => {
    const f = fakeRegistry()
    const map = new PeerMap({ registry: f.registry as never })
    await map.sessionFor('user-7')
    await map.sessionFor('user-8')

    await map.disposeAll()

    expect(f.disposed.sort()).toEqual(['channel-wechat-user-7', 'channel-wechat-user-8'])
  })

  it('leaves nothing behind that would block a later create', async () => {
    const f = fakeRegistry()
    const map = new PeerMap({ registry: f.registry as never })
    await map.sessionFor('user-7')
    await map.disposeAll()

    // Re-creating the same id only succeeds if the handle was really released.
    await expect(map.sessionFor('user-7')).resolves.toBeDefined()
  })
})

describe('serialization per peer', () => {
  it('runs one peer\u2019s work in order', async () => {
    // Two messages from one peer must not interleave: `whenIdle` is whole-agent
    // silence and cannot tell whose turn ended.
    const map = new PeerMap({ registry: fakeRegistry().registry as never })
    const order: string[] = []

    const run = (label: string, delay: number): Promise<void> => map.runExclusive('user-7', async () => {
      order.push(`${label}:start`)
      await new Promise(resolve => setTimeout(resolve, delay))
      order.push(`${label}:end`)
    })

    await Promise.all([run('a', 20), run('b', 1)])

    expect(order).toEqual(['a:start', 'a:end', 'b:start', 'b:end'])
  })

  it('lets different peers proceed independently', async () => {
    // Serializing globally would let one slow peer stall every other user.
    const map = new PeerMap({ registry: fakeRegistry().registry as never })
    const order: string[] = []

    const run = (peer: string, label: string, delay: number): Promise<void> => map.runExclusive(peer, async () => {
      order.push(`${label}:start`)
      await new Promise(resolve => setTimeout(resolve, delay))
      order.push(`${label}:end`)
    })

    await Promise.all([run('user-7', 'slow', 30), run('user-8', 'fast', 1)])

    expect(order.slice(0, 2)).toEqual(['slow:start', 'fast:start'])
  })

  it('keeps serving a peer after its work throws', async () => {
    // A rejected turn must not wedge the queue, or the peer is mute until
    // restart.
    const map = new PeerMap({ registry: fakeRegistry().registry as never })

    await expect(map.runExclusive('user-7', async () => { throw new Error('turn failed') })).rejects.toThrow('turn failed')
    await expect(map.runExclusive('user-7', async () => undefined)).resolves.toBeUndefined()
  })
})

describe('calling the agent', () => {
  it('refuses to deliver to a session that is no longer live', async () => {
    // The whole point of the liveness check: without it the message vanishes.
    const f = fakeRegistry()
    const map = new PeerMap({ registry: f.registry as never })
    const session = await map.sessionFor('user-7')
    f.live.clear()

    expect(() => map.require(session)).toThrow(/no longer live/u)
  })

  it('accepts a session the registry still knows', async () => {
    const f = fakeRegistry()
    const map = new PeerMap({ registry: f.registry as never })
    const session = await map.sessionFor('user-7')

    expect(() => map.require(session)).not.toThrow()
  })
})

describe('unknown peers', () => {
  it('reports that a peer has no session yet', () => {
    const map = new PeerMap({ registry: fakeRegistry().registry as never })

    expect(map.has('never-seen')).toBe(false)
  })
})

describe('the permission preset a new session records', () => {
  it('applies the preset to a session it creates', async () => {
    const f = fakeRegistry()
    const applied: { session: unknown; preset: string }[] = []
    const map = new PeerMap({
      registry: f.registry as never,
      applyPermission: handle => { applied.push({ session: handle.agent.session, preset: 'read-only' }) },
    })

    const handle = await map.sessionFor('user-7')

    expect(applied).toEqual([{ session: handle.agent.session, preset: 'read-only' }])
  })

  it('does NOT re-apply the preset when resuming an existing session', async () => {
    // This is the whole reason the callback is creation-only. A resumed session
    // already carries its own durable knobs - including a preset the user changed
    // from WeChat with `/permission` mid-conversation - and the permission
    // service restores those. Re-applying the config here would silently undo the
    // user's own choice on the next restart, which is invisible until they notice
    // the agent asking for approval it should not.
    const f = fakeRegistry({ existingSessions: [sessionIdFor('user-7', 0)] })
    const applied: unknown[] = []
    const map = new PeerMap({
      registry: f.registry as never,
      // The map takes its own existence probe; the fake registry's option only
      // decides which ids a resume is allowed to find.
      sessionExists: async () => true,
      applyPermission: handle => { applied.push(handle.agent.session) },
    })

    await map.sessionFor('user-7')

    expect(f.resumed).toHaveLength(1)
    expect(applied).toEqual([])
  })

  it('applies nothing when the deployment configures no callback', async () => {
    // A deployment with no permission service must keep working; the absent
    // callback is how that is expressed, not an error.
    const f = fakeRegistry()
    const map = new PeerMap({ registry: f.registry as never })

    await expect(map.sessionFor('user-7')).resolves.toBeDefined()
  })
})

describe('the working directory a session records', () => {
  it('records the configured directory when the peer never switched', async () => {
    // The behaviour every existing deployment relies on: `/cwd` not used means
    // nothing changed.
    const f = fakeRegistry()
    const map = new PeerMap({ registry: f.registry as never, cwd: 'D:\\work\\default' })

    await map.sessionFor('user-7')

    expect(f.metas).toEqual([{ sessionId: 'channel-wechat-user-7', meta: { cwd: 'D:\\work\\default' } }])
  })

  it('records the directory the peer switched to instead of the configured one', async () => {
    // The configured `cwd` is the fallback, not an override: a switch that the
    // config outranked would be silently ignored.
    const f = fakeRegistry()
    const map = new PeerMap({
      registry: f.registry as never,
      cwd: 'D:\\work\\default',
      generations: {
        generation: async () => 1,
        startNew: async () => 2,
        cwd: async () => 'D:\\work\\switched',
      },
    })

    await map.sessionFor('user-7')

    expect(f.metas[0]?.meta?.cwd).toBe('D:\\work\\switched')
  })

  it('reports the live session\u2019s own directory', async () => {
    // The header is what tool calls actually use, so it is the only answer that
    // cannot disagree with where the agent is working.
    const f = fakeRegistry()
    const map = new PeerMap({ registry: f.registry as never, cwd: 'D:\\work\\default' })
    await map.sessionFor('user-7')

    expect(await map.cwdFor('user-7')).toBe('D:\\work\\default')
  })

  it('reports the stored directory for a peer with no live session', async () => {
    const f = fakeRegistry()
    const map = new PeerMap({
      registry: f.registry as never,
      cwd: 'D:\\work\\default',
      generations: {
        generation: async () => 0,
        startNew: async () => 1,
        cwd: async () => 'D:\\work\\switched',
      },
    })

    expect(await map.cwdFor('user-7')).toBe('D:\\work\\switched')
  })

  it('falls back to the configured directory when nothing is stored', async () => {
    const f = fakeRegistry()
    const map = new PeerMap({ registry: f.registry as never, cwd: 'D:\\work\\default' })

    expect(await map.cwdFor('user-7')).toBe('D:\\work\\default')
  })

  it('persists the switch and rotates the conversation together', async () => {
    // Both halves are needed: recording the directory alone would leave the
    // current session running where it was, and rotating alone would create the
    // next session in the old directory - a session that cannot be moved after.
    const f = fakeRegistry()
    const recorded: { peerId: string; path: string }[] = []
    const map = new PeerMap({
      registry: f.registry as never,
      cwd: 'D:\\work\\default',
      generations: {
        generation: async () => 0,
        startNew: async () => 1,
        cwd: async () => undefined,
        setCwd: async (peerId, path) => { recorded.push({ peerId, path }) },
      },
    })
    await map.sessionFor('user-7')

    const generation = await map.startNewIn('user-7', 'D:\\work\\next')

    expect(recorded).toEqual([{ peerId: 'user-7', path: 'D:\\work\\next' }])
    expect(generation).toBe(1)
    expect(await map.cwdFor('user-7')).toBe('D:\\work\\next')
  })

  it('makes the next session record the new directory', async () => {
    // End to end through the map: after a switch, the session created for the
    // next message must carry the new directory in its header metadata.
    const f = fakeRegistry()
    const map = new PeerMap({
      registry: f.registry as never,
      cwd: 'D:\\work\\default',
      generations: { generation: async () => 0, startNew: async () => 1 },
    })
    await map.sessionFor('user-7')
    map.forget('user-7')

    await map.startNewIn('user-7', 'D:\\work\\next')
    await map.sessionFor('user-7')

    // The second create is the rotated generation, recording the new directory.
    expect(f.metas).toHaveLength(2)
    expect(f.metas[1]?.meta?.cwd).toBe('D:\\work\\next')
    expect(f.metas[1]?.sessionId).toBe(sessionIdFor('user-7', 1))
  })

  it('still switches when the deployment persists nothing', async () => {
    // A map built without a store cannot persist, but refusing to switch would
    // make `/cwd` silently do nothing - worse than a switch that lasts one
    // process, which is the same trade `/new` already makes.
    const f = fakeRegistry()
    const map = new PeerMap({ registry: f.registry as never, cwd: 'D:\\work\\default' })

    await map.startNewIn('user-7', 'D:\\work\\next')

    expect(await map.cwdFor('user-7')).toBe('D:\\work\\next')
  })

  it('does not hand a resumed session a directory it did not record', async () => {
    // A resume reads the header the session already has. Passing metadata there
    // is silently ignored by the registry, so the map must not claim otherwise.
    const f = fakeRegistry({
      existingSessions: [sessionIdFor('user-7', 0)],
      recordedCwds: { [sessionIdFor('user-7', 0)]: 'D:\\work\\original' },
    })
    const map = new PeerMap({
      registry: f.registry as never,
      sessionExists: async () => true,
      cwd: 'D:\\work\\default',
      generations: {
        generation: async () => 0,
        startNew: async () => 1,
        cwd: async () => 'D:\\work\\switched',
      },
    })

    await map.sessionFor('user-7')

    expect(f.resumed).toHaveLength(1)
    // The resumed session keeps what it recorded, and `/cwd` reports that - not
    // the stored switch, which only applies to a session this map creates.
    expect(await map.cwdFor('user-7')).toBe('D:\\work\\original')
  })
})

describe('the Workspace a session is attached to', () => {
  it('attaches a created session to the Workspace that owns its cwd', async () => {
    // The plugin creates sessions through the registry, so nothing records the
    // Workspace; the map hands the recorded cwd to the attach hook so the GUI
    // does not file every WeChat session under "Ungrouped".
    const f = fakeRegistry()
    const attached: { sessionId: string; cwd: string | undefined }[] = []
    const map = new PeerMap({
      registry: f.registry as never,
      cwd: 'D:\\work\\default',
      attachWorkspace: async (sessionId, cwd) => { attached.push({ sessionId: String(sessionId), cwd }) },
    })

    await map.sessionFor('user-7')

    expect(attached).toEqual([{ sessionId: sessionIdFor('user-7', 0), cwd: 'D:\\work\\default' }])
  })

  it('attaches a resumed session with the cwd it recorded, not the configured one', async () => {
    const sessionId = sessionIdFor('user-7', 0)
    const f = fakeRegistry({
      existingSessions: [sessionId],
      recordedCwds: { [sessionId]: 'D:\\work\\original' },
    })
    const attached: { sessionId: string; cwd: string | undefined }[] = []
    const map = new PeerMap({
      registry: f.registry as never,
      sessionExists: async () => true,
      cwd: 'D:\\work\\default',
      attachWorkspace: async (sid, cwd) => { attached.push({ sessionId: String(sid), cwd }) },
    })

    await map.sessionFor('user-7')

    expect(f.resumed).toHaveLength(1)
    expect(attached).toEqual([{ sessionId, cwd: 'D:\\work\\original' }])
  })

  it('does not let a failing attach cost the session', async () => {
    // Attaching is organisational: a Workspace registry that is absent, a cwd
    // that no longer resolves, or a validation mismatch must never drop a message.
    const f = fakeRegistry()
    const map = new PeerMap({
      registry: f.registry as never,
      cwd: 'D:\\work\\default',
      attachWorkspace: async () => { throw new Error('workspace refuses') },
    })

    const handle = await map.sessionFor('user-7')

    expect(handle.agent.id).toBe(sessionIdFor('user-7', 0))
    // The session is still recorded for reuse despite the attach failure.
    expect(await map.sessionFor('user-7')).toBe(handle)
  })

  it('attaches nothing when the deployment composes no Workspace registry', async () => {
    const f = fakeRegistry()
    const map = new PeerMap({ registry: f.registry as never, cwd: 'D:\\work\\default' })

    await expect(map.sessionFor('user-7')).resolves.toBeDefined()
  })
})
