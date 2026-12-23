import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2, StreamifyHandler } from 'aws-lambda'
import type { Env, Hono, Schema } from 'hono'
import type { ResultOptions } from './common'
import type { AdapterEvent, LambdaContext, LambdaHandler, LambdaHandlerResult, LambdaRequestEvent } from './types'
import { Buffer } from 'node:buffer'
import { Readable } from 'stream'
import { pipeline } from 'stream/promises'
import { getProcessor, isRequestEvent } from './common'
import { assertTriggerSucceeded, trackTrigger } from './trigger'
import { minimalEvent } from './utils/event'

function resultToStreamMetadata(result: APIGatewayProxyStructuredResultV2) {
  return {
    statusCode: result.statusCode,
    headers: result.headers,
    cookies: result.cookies,
  }
}

function responseToStreamMetadata(res: Response) {
  const headers: Record<string, string> = {}
  const cookies: string[] = []

  res.headers.forEach((value, name) => {
    if (name === 'set-cookie')
      cookies.push(value)
    else
      headers[name] = value
  })

  return {
    statusCode: res.status,
    headers,
    cookies,
  }
}

function createEnv(event: AdapterEvent, context?: LambdaContext) {
  // `requestContext` is what the official `getConnInfo` reads.
  return { event, requestContext: (event as LambdaRequestEvent).requestContext, context }
}

function requestErrorResponse(error: unknown): Response {
  console.error('Error processing request:', error)
  return error instanceof TypeError
    ? new Response('Invalid request', { status: 400 })
    : new Response('Internal Server Error', { status: 500 })
}

export interface HandleConfigOptions {
  /**
   * This allows you to easier invoke HTTP routes manually by parsing `event.routeKey` for method and path.
   */
  easyRouteKey?: boolean
  /**
   * Overrides the default binary content-type detection.
   * Defaults to `defaultIsContentTypeBinary`.
   */
  isContentTypeBinary?: (contentType: string) => boolean
}

export function streamHandle<
  E extends Env = Env,
  S extends Schema = {},
  BasePath extends string = '/',
>(app: Hono<E, S, BasePath>, handleConfig?: HandleConfigOptions): StreamifyHandler<AdapterEvent, void> {
  return awslambda.streamifyResponse<AdapterEvent>(async (event, responseStream, context) => {
    let metadata: Record<string, unknown>
    let body: Readable
    let isHttp = true
    try {
      await processConfig(event, context, handleConfig)
      isHttp = isRequestEvent(event)
      const processor = getProcessor(event)
      let request: Request | Response
      try {
        request = processor.createRequest(event)
      }
      catch (error) {
        request = requestErrorResponse(error)
      }
      const triggerRun = request instanceof Response ? undefined : trackTrigger(event, request)
      const res = request instanceof Response ? request : await app.fetch(request, createEnv(event, context))
      if (triggerRun)
        assertTriggerSucceeded(event, triggerRun, res)

      if (res.headers.get('$HAAL-returnBody')) {
        const result = await res.json() as APIGatewayProxyStructuredResultV2
        metadata = resultToStreamMetadata(result)
        body = Readable.from(Buffer.from(result.body ?? '', result.isBase64Encoded ? 'base64' : 'utf8'))
      }
      else {
        metadata = responseToStreamMetadata(res)
        // Lambda emits metadata on the first write, even for a bodyless 204.
        body = res.body ? Readable.fromWeb(res.body) : Readable.from(Buffer.alloc(0))
      }
    }
    catch (error) {
      if (!isHttp)
        throw error
      console.error('Error processing request:', error)
      metadata = { statusCode: 500 }
      body = Readable.from('Internal Server Error')
    }

    // After committing metadata, a stream failure must abort the response.
    await pipeline(body, awslambda.HttpResponseStream.from(responseStream, metadata))
  })
}

/**
 * Accepts events from API Gateway/ELB(`APIGatewayProxyEvent`) and directly through Function Url(`APIGatewayProxyEventV2`)
 */
export function handle<E extends Env = Env, S extends Schema = {}, BasePath extends string = '/'>(app: Hono<E, S, BasePath>, handleConfig?: HandleConfigOptions): LambdaHandler<AdapterEvent, LambdaHandlerResult> {
  return async (event, context?) => {
    await processConfig(event, context, handleConfig)

    const processor = getProcessor(event)

    const resultOptions: ResultOptions | undefined = handleConfig?.isContentTypeBinary
      ? { isContentTypeBinary: handleConfig.isContentTypeBinary }
      : undefined

    let req: Request
    try {
      req = processor.createRequest(event)
    }
    catch (error) {
      return processor.createResult(event, requestErrorResponse(error), resultOptions)
    }

    const triggerRun = trackTrigger(event, req)
    const res = await app.fetch(req, createEnv(event, context))
    if (triggerRun)
      assertTriggerSucceeded(event, triggerRun, res)

    if (res.headers.get('$HAAL-returnBody'))
      return (await res.json()) as LambdaHandlerResult

    return processor.createResult(event, res, resultOptions)
  }
}

async function processConfig(event: AdapterEvent, context?: LambdaContext, handleConfig?: HandleConfigOptions) {
  const _eventCastV2 = event as APIGatewayProxyEventV2
  if (handleConfig?.easyRouteKey) {
    if (!_eventCastV2.routeKey)
      return

    if (!_eventCastV2.requestContext?.http?.path && !_eventCastV2.requestContext?.http?.method) {
      const [method, path] = _eventCastV2.routeKey.split(' ')
      minimalEvent(method, path, _eventCastV2)
    }
  }
}
