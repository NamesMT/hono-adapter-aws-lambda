import type { LambdaRequestEvent } from '@namesmt/utils-lambda'
import type { ALBEvent, APIGatewayProxyEvent, APIGatewayProxyEventV2, APIGatewayProxyResult, APIGatewayProxyStructuredResultV2 } from 'aws-lambda'
import type { EventProcessor, ResultOptions } from './common'

import type { AdapterEvent, LambdaHandlerResult, LatticeProxyEventV2 } from './types'
import { decodeBase64, encodeBase64 } from 'hono/utils/encode'
import { defaultIsContentTypeBinary, isContentEncodingBinary } from './common'

// eslint-disable-next-line no-control-regex
const NON_ASCII_REGEX = /[^\x00-\x7F]/
// Fetch accepts header characters up to U+00FF.
const NON_LATIN1_REGEX = /[\u0100-\uFFFF]/
const NON_LATIN1_RUN_REGEX = /[\u0100-\uFFFF]+/g
// Same rule as upstream's fix for GHSA-fchq-xxfc-3c5m
const VALID_HOST_REGEX = /^(?:[\w.-]+|\[[0-9a-f:.]+\])(?::\d+)?$/i

function sanitizeHeaderValue(value: string): string {
  // Check if the value contains non-ASCII characters (char codes > 127)
  if (!NON_ASCII_REGEX.test(value))
    return value
  return encodeURIComponent(value)
}

/** Encode only the characters Fetch rejects: `=` and `;` must stay readable. */
function sanitizeCookie(value: string): string {
  return value.replace(NON_LATIN1_RUN_REGEX, encodeURIComponent)
}

abstract class RequestEventProcessor<E extends LambdaRequestEvent> implements EventProcessor<E> {
  protected abstract getPath(event: E): string

  protected abstract getMethod(event: E): string

  protected abstract getQueryString(event: E): string

  protected abstract getHeaders(event: E): Headers

  protected abstract setCookiesToResult(
    event: E,
    result: LambdaHandlerResult,
    cookies: string[]
  ): void

  createRequest(event: E): Request {
    const queryString = this.getQueryString(event)
    const headers = this.getHeaders(event)
    const domainName
      = event.requestContext && 'domainName' in event.requestContext
        ? event.requestContext.domainName
        : headers.get('host') ?? undefined
    // The host is joined into the URL as text, so delimiters in it would change the routed path.
    if (domainName !== undefined && !VALID_HOST_REGEX.test(domainName))
      throw new TypeError('Invalid host')

    const path = this.getPath(event)
    const urlPath = `https://${domainName}${path}`
    const url = queryString ? `${urlPath}?${queryString}` : urlPath

    const method = this.getMethod(event)
    const requestInit: RequestInit = {
      headers,
      method,
    }

    // Fetch forbids bodies on GET and HEAD, even if the event includes one.
    if (method.toUpperCase() === 'GET' || method.toUpperCase() === 'HEAD') {
      headers.delete('content-length')
    }
    else if (event.body) {
      const body = event.isBase64Encoded ? decodeBase64(event.body) : new TextEncoder().encode(event.body)
      requestInit.body = body
      headers.set('content-length', body.length.toString())
    }

    return new Request(url, requestInit)
  }

  async createResult(event: E, res: Response, options?: ResultOptions): Promise<LambdaHandlerResult> {
    const contentType = res.headers.get('content-type')
    const isContentTypeBinaryFn = options?.isContentTypeBinary ?? defaultIsContentTypeBinary
    let isBase64Encoded = !!(contentType && isContentTypeBinaryFn(contentType))

    if (!isBase64Encoded) {
      const contentEncoding = res.headers.get('content-encoding')
      isBase64Encoded = isContentEncodingBinary(contentEncoding)
    }

    const body = isBase64Encoded ? encodeBase64(await res.arrayBuffer()) : await res.text()

    const result = {
      body,
      headers: {} as NonNullable<APIGatewayProxyStructuredResultV2['headers']>,
      multiValueHeaders: undefined as APIGatewayProxyResult['multiValueHeaders'],
      statusCode: res.status,
      isBase64Encoded,
    } satisfies APIGatewayProxyResult & APIGatewayProxyStructuredResultV2

    if ('multiValueHeaders' in event) {
      result.multiValueHeaders = {}
    }

    this.setCookies(event, res, result)
    res.headers.forEach((value, key) => {
      if (key === 'set-cookie')
        return
      result.headers[key] = value
      if ('multiValueHeaders' in event) {
        result.multiValueHeaders![key] = [value]
      }
    })

    return result
  }

  setCookies(event: E, res: Response, result: LambdaHandlerResult) {
    if (res.headers.has('set-cookie')) {
      const cookies = res.headers.getSetCookie
        ? res.headers.getSetCookie()
        : Array.from(res.headers.entries()).filter(([k]) => k === 'set-cookie').map(([, v]) => v)

      if (Array.isArray(cookies)) {
        this.setCookiesToResult(event, result, cookies)
      }
    }
  }
}

class EventV2Processor extends RequestEventProcessor<APIGatewayProxyEventV2> {
  protected getPath(event: APIGatewayProxyEventV2): string {
    return event.rawPath
  }

  protected getMethod(event: APIGatewayProxyEventV2): string {
    return event.requestContext.http.method
  }

  protected getQueryString(event: APIGatewayProxyEventV2): string {
    return event.rawQueryString
  }

  protected getCookies(event: APIGatewayProxyEventV2, headers: Headers): void {
    if (Array.isArray(event.cookies)) {
      headers.set('Cookie', sanitizeCookie(event.cookies.join('; ')))
    }
  }

  protected setCookiesToResult(
    _: APIGatewayProxyEventV2,
    result: APIGatewayProxyStructuredResultV2,
    cookies: string[],
  ): void {
    result.cookies = cookies
  }

  protected getHeaders(event: APIGatewayProxyEventV2): Headers {
    const headers = new Headers()
    this.getCookies(event, headers)
    if (event.headers) {
      for (const [k, v] of Object.entries(event.headers)) {
        if (v == null)
          continue
        if (k.toLowerCase() !== 'cookie')
          headers.set(k, NON_LATIN1_REGEX.test(v) ? encodeURIComponent(v) : v)
        else if (!event.cookies?.length)
          headers.set(k, sanitizeCookie(v))
      }
    }
    return headers
  }
}

export const v2Processor: EventV2Processor = new EventV2Processor()

function serializeQuery(
  parameters: Record<string, string | string[] | undefined>,
  encode: (value: string) => string = encodeURIComponent,
): string {
  const pairs: string[] = []
  for (const [key, values] of Object.entries(parameters)) {
    if (values == null)
      continue
    for (const value of Array.isArray(values) ? values : [values])
      pairs.push(`${encode(key)}=${encode(value)}`)
  }
  return pairs.join('&')
}

class EventV1Processor extends RequestEventProcessor<APIGatewayProxyEvent> {
  protected getPath(event: APIGatewayProxyEvent): string {
    return event.path
  }

  protected getMethod(event: APIGatewayProxyEvent): string {
    return event.httpMethod
  }

  protected getQueryString(event: APIGatewayProxyEvent): string {
    return serializeQuery(event.multiValueQueryStringParameters ?? event.queryStringParameters ?? {})
  }

  protected getHeaders(event: APIGatewayProxyEvent): Headers {
    const headers = new Headers()
    if (event.multiValueHeaders) {
      for (const [k, values] of Object.entries(event.multiValueHeaders)) {
        if (values) {
          values.forEach(v => headers.append(k, sanitizeHeaderValue(v)))
        }
      }
    }
    if (event.headers) {
      for (const [k, v] of Object.entries(event.headers)) {
        if (v != null && !headers.has(k)) {
          headers.set(k, sanitizeHeaderValue(v))
        }
      }
    }
    return headers
  }

  protected setCookiesToResult(
    _: APIGatewayProxyEvent,
    result: APIGatewayProxyResult,
    cookies: string[],
  ): void {
    result.multiValueHeaders = {
      'set-cookie': cookies,
    }
  }
}

export const v1Processor: EventV1Processor = new EventV1Processor()

class ALBProcessor extends RequestEventProcessor<ALBEvent> {
  protected getHeaders(event: ALBEvent): Headers {
    const headers = new Headers()
    // if multiValueHeaders is present the ALB will use it instead of the headers field
    // https://docs.aws.amazon.com/elasticloadbalancing/latest/application/lambda-functions.html#multi-value-headers
    if (event.multiValueHeaders) {
      for (const [key, values] of Object.entries(event.multiValueHeaders)) {
        // Fetch joins Cookie with "; " and ordinary list fields with ", ".
        values?.forEach(value => headers.append(key, sanitizeHeaderValue(value)))
      }
    }
    else {
      for (const [key, value] of Object.entries(event.headers ?? {})) {
        if (value != null) {
          headers.set(key, sanitizeHeaderValue(value))
        }
      }
    }
    return headers
  }

  protected getPath(event: ALBEvent): string {
    return event.path
  }

  protected getMethod(event: ALBEvent): string {
    return event.httpMethod
  }

  protected getQueryString(event: ALBEvent): string {
    // ALB passes encoded data. Prefer the full list when a framework supplies both forms.
    return serializeQuery(event.multiValueQueryStringParameters ?? event.queryStringParameters ?? {}, value => value)
  }

  protected setCookiesToResult(
    event: ALBEvent,
    result: APIGatewayProxyResult,
    cookies: string[],
  ): void {
    // when multi value headers is enabled
    if (event.multiValueHeaders && result.multiValueHeaders) {
      result.multiValueHeaders['set-cookie'] = cookies
    }
    else {
      // otherwise serialize the set-cookie
      result.headers!['set-cookie'] = cookies[0]
    }
  }
}

export const albProcessor: ALBProcessor = new ALBProcessor()

class LatticeV2Processor extends RequestEventProcessor<LatticeProxyEventV2> {
  protected getPath(event: LatticeProxyEventV2): string {
    return event.path
  }

  protected getMethod(event: LatticeProxyEventV2): string {
    return event.method
  }

  protected getQueryString(event: LatticeProxyEventV2): string {
    // The documented `path` already carries the raw query; the parameters only repeat it.
    // https://docs.aws.amazon.com/vpc-lattice/latest/ug/lambda-functions.html
    return event.path.includes('?') ? '' : serializeQuery(event.queryStringParameters ?? {})
  }

  protected getHeaders(event: LatticeProxyEventV2): Headers {
    const headers = new Headers()
    if (event.headers) {
      for (const [k, values] of Object.entries(event.headers)) {
        if (values) {
          values.forEach(v => headers.append(k, sanitizeHeaderValue(v)))
        }
      }
    }
    return headers
  }

  protected setCookiesToResult(
    _: LatticeProxyEventV2,
    result: APIGatewayProxyResult,
    cookies: string[],
  ): void {
    result.headers = {
      ...result.headers,
      'set-cookie': cookies[0],
    }
  }
}

export const latticeV2Processor: LatticeV2Processor = new LatticeV2Processor()

export function isProxyEventALB(event: AdapterEvent): event is ALBEvent {
  return Object.hasOwn(event, 'requestContext') && Object.hasOwn((event as LambdaRequestEvent).requestContext, 'elb')
}

export function isProxyEventV2(event: AdapterEvent): event is APIGatewayProxyEventV2 {
  // A V1 (REST API) event behind a custom domain base path mapping also carries a
  // `rawPath`, so `rawPath` alone is not enough to identify a V2 event. Every V2
  // (HTTP API / function URL) event has an `http` object on its request context.
  return Object.hasOwn(event, 'rawPath') && Object.hasOwn((event as LambdaRequestEvent).requestContext ?? {}, 'http')
}

export function isLatticeEventV2(event: AdapterEvent): event is LatticeProxyEventV2 {
  return Object.hasOwn(event, 'requestContext') && Object.hasOwn((event as LatticeProxyEventV2).requestContext ?? {}, 'serviceArn')
}
