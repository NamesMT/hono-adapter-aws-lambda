import type { Context, MiddlewareHandler } from 'hono'
import type { AdapterEvent, LambdaContext } from '#src/types.js'
import { Writable } from 'node:stream'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { handle, streamHandle } from '#src/handler.js'
import { createTriggerFactory } from '#src/trigger.js'

const event = { Records: [{ eventSource: 'aws:sqs' }, { eventSource: 'aws:sqs' }] } as unknown as AdapterEvent

function setup() {
  const app = new Hono()
  const factory = createTriggerFactory(app)
  const run = async (input = event) => handle(app)(input, {} as LambdaContext, () => {})
  return { app, factory, run }
}

function fail(): never {
  throw new Error('db down')
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('a failed trigger rejects the invocation', () => {
  it.each(['$!', '$=', 'a'])('with the original error when route %s throws', async (id) => {
    const { factory, run } = setup()
    factory.on('aws:sqs', id, fail)
    await expect(run()).rejects.toThrow('db down')
  })

  it('when a route throws an HTTPException', async () => {
    const { factory, run } = setup()
    factory.on('aws:sqs', '$!', () => {
      throw new HTTPException(422, { message: 'bad record' })
    })
    await expect(run()).rejects.toThrow('bad record')
  })

  it('when the main app turns errors into 200 responses', async () => {
    const { app, factory, run } = setup()
    app.onError((_, c) => c.json({ ok: false }))
    factory.on('aws:sqs', 'a', fail)
    await expect(run()).rejects.toThrow('db down')
  })

  it('and runs the other ids when internalApp.onError rethrows', async () => {
    const { app, factory, run } = setup()
    const last = vi.fn((c: Context) => c.text('ok'))
    app.onError((_, c) => c.json({ ok: false }))
    factory.internalApp.onError((error) => {
      throw error
    })
    factory.on('aws:sqs', 'a', fail).on('aws:sqs', 'b', last)
    await expect(run()).rejects.toThrow('db down')
    expect(last).toHaveBeenCalledTimes(1)
  })

  it('after running every id, reporting each error', async () => {
    const { factory, run } = setup()
    const last = vi.fn((c: Context) => c.text('ok'))
    factory.on('aws:sqs', 'a', fail).on('aws:sqs', 'b', c => c.text('no', 503)).on('aws:sqs', 'c', last)
    const error = await run().catch(error => error)
    expect(error).toBeInstanceOf(AggregateError)
    expect(error.message).toBe('2 trigger routes failed: a: db down; b: Trigger "aws:sqs/b" responded with status 503')
    expect(last).toHaveBeenCalledTimes(1)
  })

  it('even if $= returns a raw success', async () => {
    const { factory, run } = setup()
    const last = vi.fn((c: Context) => c.json({ batchItemFailures: [] }, 200, { '$HAAL-returnBody': '1' }))
    factory.on('aws:sqs', 'a', fail).on('aws:sqs', '$=', last)
    await expect(run()).rejects.toThrow('db down')
    expect(last).toHaveBeenCalledTimes(1)
  })

  it.each([400, 500] as const)('when a route responds with %i', async (status) => {
    const { factory, run } = setup()
    factory.on('aws:sqs', '$!', c => c.text('no', status))
    await expect(run()).rejects.toThrow(`"aws:sqs" responded with status ${status}`)
  })

  it.each<[string, (app: Hono) => void]>([
    ['nothing else handles it', () => {}],
    ['app.notFound answers 200', app => app.notFound(c => c.text('spa'))],
    ['app.all answers 200', app => app.all('*', c => c.text('spa'))],
  ])('when no trigger route matches and %s', async (_, configure) => {
    const { app, run } = setup()
    configure(app)
    await expect(run()).rejects.toThrow('No trigger route ran for "aws:sqs"')
  })

  it.each<[string, MiddlewareHandler, string]>([
    ['before', fail, 'No trigger route ran for "aws:sqs"'],
    ['after', async (_, next) => {
      await next()
      fail()
    }, 'db down'],
  ])('when main app middleware throws %s the route and app.onError answers 200', async (_, middleware, message) => {
    const { app, run } = setup()
    app.use(middleware)
    app.onError((_, c) => c.text('handled'))
    createTriggerFactory(app).on('aws:sqs', '$!', c => c.text('ok'))
    await expect(run()).rejects.toThrow(message)
  })

  it('when a named route returns malformed JSON and app.onError answers 200', async () => {
    const { app, factory, run } = setup()
    app.onError((_, c) => c.text('handled'))
    factory.on('aws:sqs', 'a', c => c.body('{', 200, { 'content-type': 'application/json' }))
    await expect(run()).rejects.toThrow()
  })

  it.each<[string, (app: Hono) => void]>([
    ['middleware replaces env', app => app.use(async (c, next) => {
      c.env = { ...c.env as object, db: 1 }
      await next()
    })],
    ['app.fetch is wrapped', (app) => {
      const fetch = app.fetch
      app.fetch = (request, env, ctx) => fetch(new Request(request), { ...env as object, db: 1 }, ctx)
    }],
  ])('even if %s and $= succeeds', async (_, configure) => {
    const { app, run } = setup()
    configure(app)
    createTriggerFactory(app).on('aws:sqs', 'a', fail).on('aws:sqs', '$=', c => c.text('ok'))
    await expect(run()).rejects.toThrow('db down')
  })

  it('when the last handler calls next() and returns nothing', async () => {
    const { factory, run } = setup()
    factory.on('aws:sqs', 'a', async (_, next) => {
      await next()
    })
    await expect(run()).rejects.toThrow('"aws:sqs/a" responded with status 404')
  })

  it('when the event type is not recognized', async () => {
    await expect(setup().run({ awslogs: { data: '' } } as unknown as AdapterEvent)).rejects.toThrow('Unsupported Lambda event')
  })
})

describe('a handled trigger resolves', () => {
  it.each([true, false])('without errors from other invocations (same event object: %s)', async (sameEvent) => {
    const { factory, run } = setup()
    const gate = Promise.withResolvers<void>()
    let calls = 0
    factory.on('aws:sqs', 'a', async () => {
      const call = ++calls
      await gate.promise
      if (call % 2)
        fail()
    }).on('aws:sqs', '$=', c => c.text('ok'))
    const next = () => sameEvent ? event : structuredClone(event)
    const concurrent = Promise.allSettled([run(next()), run(next())])
    gate.resolve()
    expect((await concurrent).map(result => result.status)).toEqual(['rejected', 'fulfilled'])
    await expect(run(next())).rejects.toThrow('db down')
    await expect(run(next())).resolves.toMatchObject({ statusCode: 200 })
  })

  it('when middleware drops the event from env', async () => {
    const { app, run } = setup()
    app.use(async (c, next) => {
      c.env = {}
      await next()
    })
    createTriggerFactory(app).on('aws:sqs', 'a', c => c.text('ok'))
    await expect(run()).resolves.toMatchObject({ statusCode: 200 })
  })

  it('when middleware answers for the route with a raw result', async () => {
    const { app, run } = setup()
    app.use(c => Promise.resolve(c.json({ batchItemFailures: [] }, 200, { '$HAAL-returnBody': '1' })))
    await expect(run()).resolves.toEqual({ batchItemFailures: [] })
  })

  it('when a route returns nothing', async () => {
    const { factory, run } = setup()
    factory.on('aws:sqs', '$!', () => {}).on('aws:s3', 'a', async () => {})
    await expect(run()).resolves.toMatchObject({ statusCode: 204, body: '' })
    await expect(run({ eventSource: 'aws:s3' } as unknown as AdapterEvent)).resolves.toMatchObject({ statusCode: 200, body: '{"a":""}' })
  })

  it('when internalApp.onError recovers', async () => {
    const { factory, run } = setup()
    factory.internalApp.onError((_, c) => c.text('ignored'))
    factory.on('aws:sqs', 'a', fail)
    await expect(run()).resolves.toMatchObject({ statusCode: 200, body: '{"a":"ignored"}' })
  })

  it('when $! returns a raw result, whatever its status', async () => {
    const { factory, run } = setup()
    factory.on('aws:sqs', '$!', c => c.json({ statusCode: 502 }, 502, { '$HAAL-returnBody': '1' }))
    await expect(run()).resolves.toEqual({ statusCode: 502 })
  })
})

describe('streamHandle', () => {
  function runStream(app: Hono, input: AdapterEvent) {
    const from = vi.fn((stream: Writable) => stream)
    vi.stubGlobal('awslambda', { streamifyResponse: (handler: unknown) => handler, HttpResponseStream: { from } })
    const sink = new Writable({ write: (_chunk, _encoding, done) => done() })
    const handler = streamHandle(app) as unknown as (input: AdapterEvent, output: Writable) => Promise<void>
    return { from, result: handler(input, sink) }
  }

  it('rejects a failed trigger without writing a response', async () => {
    const { app, factory } = setup()
    factory.on('aws:sqs', 'a', fail)
    const { from, result } = runStream(app, event)
    await expect(result).rejects.toThrow('db down')
    expect(from).not.toHaveBeenCalled()
  })

  it('rejects an unrecognized event', async () => {
    const { from, result } = runStream(setup().app, { awslogs: { data: '' } } as unknown as AdapterEvent)
    await expect(result).rejects.toThrow('Unsupported Lambda event')
    expect(from).not.toHaveBeenCalled()
  })
})
