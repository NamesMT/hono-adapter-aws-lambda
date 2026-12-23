import type { Handler } from 'hono'
import { Buffer } from 'node:buffer'
import { Writable } from 'node:stream'
import { Hono } from 'hono'
import { afterEach, expect, it, vi } from 'vitest'
import { streamHandle } from '#src/handler.js'
import event from './sample-event-v2.json'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function setup(response: Response | Handler) {
  const app = new Hono().get('/', typeof response === 'function' ? response : () => response)
  const from = vi.fn((stream: Writable, _metadata: unknown) => stream)
  vi.stubGlobal('awslambda', { streamifyResponse: (handler: unknown) => handler, HttpResponseStream: { from } })
  const chunks: Buffer[] = []
  const sink = new Writable({
    highWaterMark: 1,
    write(chunk, _, done) {
      chunks.push(chunk)
      setImmediate(done)
    },
  })
  const end = vi.spyOn(sink, 'end')
  const handler = streamHandle(app) as unknown as (input: typeof event, output: Writable) => Promise<void>
  return { run: (input = event) => handler(input, sink), sink, from, end, chunks }
}

it('waits for a slow destination to finish and ends exactly once', async () => {
  const response = new Response('hello', { status: 201 })
  response.headers.append('set-cookie', 'one=1')
  response.headers.append('set-cookie', 'two=2')
  const { run, sink, from, end, chunks } = setup(response)
  await run()
  expect(from).toHaveBeenCalledWith(sink, expect.objectContaining({ statusCode: 201, cookies: ['one=1', 'two=2'] }))
  expect(end).toHaveBeenCalledTimes(1)
  expect(sink.writableFinished).toBe(true)
  expect(Buffer.concat(chunks).toString()).toBe('hello')
})

it('decodes a forwarded Lambda binary result before streaming it', async () => {
  const bytes = Buffer.from([0, 128, 255])
  const result = { statusCode: 206, isBase64Encoded: true, body: bytes.toString('base64') }
  const { run, chunks, end } = setup(Response.json(result, { headers: { '$HAAL-returnBody': '1' } }))
  await run()
  expect(Buffer.concat(chunks)).toEqual(bytes)
  expect(end).toHaveBeenCalledTimes(1)
})

it('sends a 500 for malformed forwarded results before headers are committed', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const { run, sink, from, chunks } = setup(new Response('invalid', { headers: { '$HAAL-returnBody': '1' } }))
  await run()
  expect(from).toHaveBeenCalledWith(sink, expect.objectContaining({ statusCode: 500 }))
  expect(Buffer.concat(chunks).toString()).toBe('Internal Server Error')
})

it('propagates a broken body without appending a second response', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const failure = new Error('upstream failed')
  const body = new ReadableStream({ start: controller => controller.error(failure) })
  const { run, chunks, from } = setup(new Response(body))
  await expect(run()).rejects.toThrow('upstream failed')
  expect(from).toHaveBeenCalledTimes(1)
  expect(chunks).toHaveLength(0)
})

it('finishes a 204 without a payload', async () => {
  const { run, chunks, sink } = setup(new Response(null, { status: 204 }))
  await run()
  expect(chunks).toEqual([Buffer.alloc(0)])
  expect(sink.writableFinished).toBe(true)
})

it('cancels the web stream if the destination disconnects', async () => {
  const cancel = vi.fn()
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([1]))
    },
    cancel,
  })
  const { run, sink } = setup(new Response(body))
  sink.once('drain', () => sink.destroy(new Error('disconnected')))
  await expect(run()).rejects.toThrow('disconnected')
  expect(cancel).toHaveBeenCalledTimes(1)
})

it('limits reads while a client is still draining the first chunk', async () => {
  let produced = 0
  const body = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(64 * 1024))
      if (++produced === 32)
        controller.close()
    },
  })
  const { run, sink, chunks } = setup(new Response(body))
  let atFirstDrain = 0
  sink.once('drain', () => { atFirstDrain = produced })
  await run()
  expect(atFirstDrain).toBeGreaterThan(0)
  expect(atFirstDrain).toBeLessThan(32)
  expect(Buffer.concat(chunks).byteLength).toBe(32 * 64 * 1024)
})

it('answers 400 for an invalid host', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const { run, sink, from, chunks } = setup(new Response('ok'))
  await run({ ...event, requestContext: { ...event.requestContext, domainName: 'x/admin#' } })
  expect(from).toHaveBeenCalledWith(sink, expect.objectContaining({ statusCode: 400 }))
  expect(Buffer.concat(chunks).toString()).toBe('Invalid request')
})

it('keeps a TypeError thrown after routing a 500', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const { run, sink, from } = setup(new Response('null', { headers: { '$HAAL-returnBody': '1' } }))
  await run()
  expect(from).toHaveBeenCalledWith(sink, expect.objectContaining({ statusCode: 500 }))
})

it('exposes requestContext to the app', async () => {
  const { run, chunks } = setup(c => c.text(c.env.requestContext.http.sourceIp))
  await run()
  expect(Buffer.concat(chunks).toString()).toBe(event.requestContext.http.sourceIp)
})
