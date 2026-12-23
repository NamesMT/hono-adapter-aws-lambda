import type { CommonTriggerEventsMap, LambdaTriggerEvent } from '@namesmt/utils-lambda'
import type { APIGatewayProxyStructuredResultV2 } from 'aws-lambda'
import type { Context, Env } from 'hono'
import type { H } from 'hono/types'
import type { EventProcessor } from './common'
import type { AdapterEvent } from './types'
import { Hono } from 'hono'
import { mergePath } from 'hono/utils/url'
import { encodeBody } from './common'

const METHOD = 'TRIGGER'
const JSON_CONTENT_TYPE_REGEX = /^application\/json/

/** Error thrown inside a trigger route, by internal request. */
const thrownErrors = new WeakMap<Request, Error>()
interface TriggerRun {
  errors: { id: string, error: unknown }[]
  /** Main app context, set once a trigger route is reached. */
  context?: Context
  completed?: boolean
}
/**
 * Looked up by request, then by event: middleware or a wrapped `app.fetch` may replace either,
 * and often replaces the env object.
 */
const triggerRuns = new WeakMap<object, TriggerRun>()

function statusError(route: string, status: number) {
  return new Error(`Trigger "${route}" responded with status ${status}`)
}

/** Track the trigger routes that one invocation runs. Returns undefined for HTTP events. */
export function trackTrigger(event: AdapterEvent, request: Request): TriggerRun | undefined {
  if (!isTriggerEvent(event))
    return
  const run: TriggerRun = { errors: [] }
  triggerRuns.set(request, run)
  triggerRuns.set(event, run)
  return run
}

/**
 * Lambda ignores `statusCode` in a trigger result: only a rejected invocation is retried.
 */
export function assertTriggerSucceeded(event: AdapterEvent, run: TriggerRun, res: Response) {
  const { errors, context, completed } = run
  if (errors.length === 1)
    throw errors[0].error
  if (errors.length) {
    const causes = errors.map(({ id, error }) => `${id}: ${error instanceof Error ? error.message : String(error)}`)
    throw new AggregateError(errors.map(({ error }) => error), `${errors.length} trigger routes failed: ${causes.join('; ')}`)
  }
  // Main app middleware failed, even if `app.onError` then answered 200.
  if (context?.error)
    throw context.error
  // A raw result is explicit, wherever it comes from.
  if (res.headers.get('$HAAL-returnBody'))
    return
  const source = getEventSource(event as LambdaTriggerEvent)
  if (!completed)
    throw new Error(`No trigger route ran for "${source}": the app responded with status ${res.status}`)
  if (res.status >= 400)
    throw statusError(source, res.status)
}

export class TriggerFactory<IE extends Env, HE extends Env> {
  private simpleRouter: Record<string, Record<string, true>> = {}

  honoApp: Hono<HE>
  internalApp = new Hono<IE>()

  constructor(app: Hono<HE>) {
    this.honoApp = app
    this.internalApp.use(async (c, next) => {
      await next()
      if (c.error)
        thrownErrors.set(c.req.raw, c.error)
      // Triggers often have nothing to return. Without this Hono reports a missing response as an error.
      else if (!c.finalized)
        c.res = c.body(null, 204)
    })
  }

  /** Runs one route. Failures go to `errors`, so the remaining ids still run. */
  private async run(eventSource: string, id: string, env: any, errors: TriggerRun['errors']): Promise<Response> {
    const request = makeLocalRequest(METHOD, `/${eventSource}/${id}`)
    let res: Response
    try {
      res = await this.internalApp.fetch(request, env)
    }
    catch (error) {
      errors.push({ id, error })
      return new Response('Internal Server Error', { status: 500 })
    }
    const error = thrownErrors.get(request)
    // An `internalApp.onError` that answers below 400 has handled the error.
    // `$` routes are returned as they are, so `assertTriggerSucceeded` checks their status.
    if (res.status >= 400 && (error || id[0] !== '$'))
      errors.push({ id, error: error ?? statusError(`${eventSource}/${id}`, res.status) })
    return res
  }

  on = (eventSource: string, id: string, ...handlers: H<IE>[]) => {
    let thisEventSource = this.simpleRouter[eventSource]
    if (!thisEventSource) {
      this.simpleRouter[eventSource] = thisEventSource = {}

      this.honoApp.on(METHOD, getTriggerPath(eventSource), async (c) => {
        const run = triggerRuns.get(c.req.raw) ?? triggerRuns.get((c.env as any)?.event) ?? { errors: [] }
        run.context = c
        const { errors } = run

        // $!: rootTakeover, this is a special id that will return itself, bypass the execute of the rest of the ids
        if (thisEventSource['$!']) {
          const res = await this.run(eventSource, '$!', c.env, errors)
          run.completed = true
          return res
        }

        const resObj: Record<string, any> = {}
        for (const route in thisEventSource) {
          // Bypass special ids in normal process loop
          if (route[0] === '$')
            continue

          const res = await this.run(eventSource, route, c.env, errors)
          resObj[route] = JSON_CONTENT_TYPE_REGEX.test(res.headers.get('content-type') || '') ? await res.json() : await res.text()
        }

        // $: rootReturn, this is a special id that will always be processed last and return itself instead of an object of all ids result.
        const res = thisEventSource['$=']
          ? await this.run(eventSource, '$=', c.env, errors)
          : c.json(resObj, errors.length ? 500 : 200)
        run.completed = true
        return res
      })
    }

    if (thisEventSource[id])
      throw new Error(`Route ID "${id}" already exists for event source "${eventSource}"`)

    // @ts-expect-error upstream Hono type bug
    this.internalApp.on(METHOD, `/${eventSource}/${id}`, ...handlers)
    thisEventSource[id] = true

    return this
  }
}

type ExtractHonoEnv<A extends Hono> = A extends Hono<infer E> ? E : never

export function createTriggerFactory<E extends Env, A extends Hono<any, any, '/'>>(app: A) {
  return new TriggerFactory<E extends unknown
    ? {
        Bindings: { event: LambdaTriggerEvent }
        Variables: Record<string, unknown>
      }
    : E, ExtractHonoEnv<A>>(app)
}

class TriggerEventProcessor implements EventProcessor<LambdaTriggerEvent> {
  createRequest(event: LambdaTriggerEvent): Request {
    const path = getTriggerPath(getEventSource(event))
    return makeLocalRequest(METHOD, path)
  }

  async createResult(event: LambdaTriggerEvent, res: Response): Promise<any> {
    const { body, isBase64Encoded } = await encodeBody(res)

    const result = {
      body,
      headers: {} as NonNullable<APIGatewayProxyStructuredResultV2['headers']>,
      statusCode: res.status,
      isBase64Encoded,
    } satisfies APIGatewayProxyStructuredResultV2

    res.headers.forEach((value, key) => {
      result.headers[key] = value
    })

    return result
  }
}
export const triggerProcessor: TriggerEventProcessor = new TriggerEventProcessor()

// eslint-disable-next-line node/prefer-global/process
export const triggerPathUUID = `${process.env.HONO_TRIGGER_SALT}-${Date.now()}-${Math.random()}`

export function getTriggerPath(path: string) {
  return mergePath(triggerPathUUID, path)
}

export function getEventSource(event: LambdaTriggerEvent): string {
  const eventSource = (false
    || (event as CommonTriggerEventsMap['eventSource'])?.eventSource
    || (event as CommonTriggerEventsMap['Name'])?.Name
    || (event as CommonTriggerEventsMap['Records.eventSource'])?.Records?.[0]?.eventSource
    || (event as CommonTriggerEventsMap['Records.EventSource'])?.Records?.[0]?.EventSource
    || (event as CommonTriggerEventsMap['source'])?.source
    || (event as CommonTriggerEventsMap['triggerSource'])?.triggerSource
  )

  if (!eventSource)
    throw new Error('Invalid `event`: not LambdaTriggerEvent')

  return eventSource
}

export function isTriggerEvent(event: AdapterEvent): event is LambdaTriggerEvent {
  try {
    return Boolean(getEventSource(event as LambdaTriggerEvent))
  }
  catch {
    return false
  }
}

export function makeLocalRequest(method: string, path: string): Request {
  return new Request(`http://127.0.0.1${path}`, { method })
}
