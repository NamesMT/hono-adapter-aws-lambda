import type { AdapterEvent } from './types'

import { encodeBase64 } from 'hono/utils/encode'
import { albProcessor, isLatticeEventV2, isProxyEventALB, isProxyEventV1, isProxyEventV2, latticeV2Processor, v1Processor, v2Processor } from './request'
import { isTriggerEvent, triggerProcessor } from './trigger'

const CONTENT_TYPE_TEXT_REGEX = /^text\/(?:plain|html|css|javascript|csv)|(?:\/|\+)(?:json|xml)\s*(?:;|$)/i
// Archives, despite the `+xml` suffix.
const CONTENT_TYPE_ARCHIVE_REGEX = /^application\/vnd\.(?:apple\.installer|mozilla\.xul)\+xml\s*(?:;|$)/i
const NON_UTF8_CHARSET_REGEX = /;\s*charset=["']?(?!utf-?8["'\s;]|utf-?8$)[^"'\s;]/i
const CONTENT_ENCODING_IDENTITY_REGEX = /^identity$/i

/**
 * Check if the given content type is binary.
 * This is the default used by `handle`/`streamHandle` and may be overridden via the
 * `isContentTypeBinary` option.
 */
export function defaultIsContentTypeBinary(contentType: string): boolean {
  return CONTENT_TYPE_ARCHIVE_REGEX.test(contentType) || !CONTENT_TYPE_TEXT_REGEX.test(contentType)
}

export function isContentEncodingBinary(contentEncoding: string | null) {
  return !!contentEncoding && !CONTENT_ENCODING_IDENTITY_REGEX.test(contentEncoding)
}

export interface ResultOptions {
  isContentTypeBinary?: (contentType: string) => boolean
}

/** Encode a response body for a Lambda result, which holds either UTF-8 text or base64. */
export async function encodeBody(res: Response, options?: ResultOptions): Promise<{ body: string, isBase64Encoded: boolean }> {
  const contentType = res.headers.get('content-type')
  const isBinary = options?.isContentTypeBinary ?? defaultIsContentTypeBinary
  const bytes = await res.arrayBuffer()

  if ((contentType && isBinary(contentType)) || isContentEncodingBinary(res.headers.get('content-encoding')))
    return { body: encodeBase64(bytes), isBase64Encoded: true }

  // Bytes that are valid UTF-8 survive as text whatever the charset. Prefer that: a REST API
  // without `binaryMediaTypes` does not decode base64.
  const fatal = !options?.isContentTypeBinary && NON_UTF8_CHARSET_REGEX.test(contentType ?? '')
  try {
    return { body: new TextDecoder('utf-8', { ignoreBOM: true, fatal }).decode(bytes), isBase64Encoded: false }
  }
  catch {
    return { body: encodeBase64(bytes), isBase64Encoded: true }
  }
}

export abstract class EventProcessor<E extends AdapterEvent> {
  abstract createRequest(event: E): Request

  abstract createResult(event: E, res: Response, options?: ResultOptions): Promise<any>
}

export function isRequestEvent(event: AdapterEvent): boolean {
  return !isTriggerEvent(event)
    && (isProxyEventALB(event) || isProxyEventV2(event) || isLatticeEventV2(event) || isProxyEventV1(event))
}

export function getProcessor(event: AdapterEvent): EventProcessor<AdapterEvent> {
  if (isTriggerEvent(event))
    return triggerProcessor
  if (isProxyEventALB(event))
    return albProcessor

  if (isProxyEventV2(event))
    return v2Processor

  if (isLatticeEventV2(event))
    return latticeV2Processor

  if (!isProxyEventV1(event))
    throw new Error('Unsupported Lambda event: not an HTTP request or a known trigger')

  return v1Processor
}
