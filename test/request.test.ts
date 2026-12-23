import type { ALBEvent, APIGatewayProxyEvent, APIGatewayProxyEventV2 } from 'aws-lambda'
import type { LambdaContext, LambdaTriggerEvent, LatticeProxyEventV2 } from '#src/types.js'
import { Buffer } from 'node:buffer'
import { Hono } from 'hono'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getProcessor } from '#src/common.js'
import { handle } from '#src/handler.js'

afterEach(() => {
  vi.restoreAllMocks()
})

function latticeEvent(overrides: Partial<LatticeProxyEventV2> = {}): LatticeProxyEventV2 {
  return {
    version: '2.0',
    method: 'GET',
    path: '/items',
    headers: { host: ['service.example'] },
    queryStringParameters: {},
    body: null,
    isBase64Encoded: false,
    requestContext: {
      serviceNetworkArn: 'network',
      serviceArn: 'service',
      targetGroupArn: 'group',
      region: 'us-east-1',
      timeEpoch: '0',
      identity: {},
    },
    ...overrides,
  }
}

describe('request query strings', () => {
  it.each([
    ['documented, query inside path', '/items?x%26y=first&x%26y=a%2Bb%3D%23&x%26y='],
    ['undocumented, query only in parameters', '/items'],
  ])('preserves VPC Lattice repeated, reserved and empty values (%s)', (_, path) => {
    const event = latticeEvent({ path, queryStringParameters: { 'x&y': ['first', 'a+b=#', ''], 'absent': undefined } })
    const url = new URL(getProcessor(event).createRequest(event).url)
    expect(url.pathname).toBe('/items')
    expect(url.search).toBe('?x%26y=first&x%26y=a%2Bb%3D%23&x%26y=')
    expect([...url.searchParams]).toEqual([['x&y', 'first'], ['x&y', 'a+b=#'], ['x&y', '']])
  })

  it('keeps empty API Gateway REST parameters and encodes decoded values', () => {
    const event = {
      body: null,
      isBase64Encoded: false,
      httpMethod: 'GET',
      path: '/',
      headers: {},
      multiValueHeaders: {},
      multiValueQueryStringParameters: null,
      pathParameters: null,
      stageVariables: null,
      resource: '/',
      requestContext: { domainName: 'service.example' } as APIGatewayProxyEvent['requestContext'],
      queryStringParameters: { flag: '', search: 'a&b', absent: undefined },
    } satisfies APIGatewayProxyEvent
    expect(new URL(getProcessor(event).createRequest(event).url).search).toBe('?flag=&search=a%26b')
  })

  it('keeps empty ALB values without re-encoding the raw query', () => {
    const event = {
      body: null,
      isBase64Encoded: false,
      httpMethod: 'GET',
      path: '/',
      requestContext: { elb: { targetGroupArn: 'group' } },
      headers: { host: 'service.example' },
      queryStringParameters: { flag: '', search: 'a%26b' },
    } satisfies ALBEvent
    expect(new URL(getProcessor(event).createRequest(event).url).search).toBe('?flag=&search=a%26b')
  })
})

it('uses the ALB multi-value host and combines list fields separately from cookies', () => {
  const event = {
    body: null,
    isBase64Encoded: false,
    httpMethod: 'GET',
    path: '/items',
    requestContext: { elb: { targetGroupArn: 'group' } },
    headers: { host: 'ignored.example' },
    multiValueHeaders: {
      'Host': ['service.example'],
      'Accept': ['application/json', 'text/plain'],
      'Cookie': ['lang=en', 'theme=dark'],
      'X-Empty': [''],
    },
  } satisfies ALBEvent
  const request = getProcessor(event).createRequest(event)
  expect(request.headers.get('accept')).toBe('application/json, text/plain')
  expect(request.headers.get('cookie')).toBe('lang=en; theme=dark')
  expect(request.headers.get('x-empty')).toBe('')
  expect(request.url).toBe('https://service.example/items')
})

it('copies cookies without editing the original response headers', async () => {
  const event = {
    body: null,
    isBase64Encoded: false,
    httpMethod: 'GET',
    path: '/',
    requestContext: { elb: { targetGroupArn: 'group' } },
    multiValueHeaders: { host: ['service.example'] },
  } satisfies ALBEvent
  const cookies = ['lang=en; Path=/', 'theme=dark; HttpOnly']
  const response = new Response('ok')
  for (const cookie of cookies)
    response.headers.append('Set-Cookie', cookie)
  const result = await getProcessor(event).createResult(event, response)
  expect(response.headers.getSetCookie()).toEqual(cookies)
  expect(result.multiValueHeaders['set-cookie']).toEqual(cookies)
  expect(result.headers).not.toHaveProperty('set-cookie')
})

it.each(['GET', 'HEAD', 'POST'])('normalizes ALB body and header metadata for %s', async (httpMethod) => {
  const event = {
    body: 'hé',
    isBase64Encoded: false,
    httpMethod,
    path: '/',
    requestContext: { elb: { targetGroupArn: 'group' } },
    headers: { 'host': 'service.example', 'content-length': '9', 'x-empty': '' },
  } satisfies ALBEvent
  const request = getProcessor(event).createRequest(event)
  expect(request.headers.get('x-empty')).toBe('')
  expect(request.headers.get('content-length')).toBe(httpMethod === 'POST' ? '3' : null)
  expect(await request.text()).toBe(httpMethod === 'POST' ? 'hé' : '')
})

describe('host validation', () => {
  const albEvent = (event: Partial<ALBEvent>): ALBEvent => ({
    body: null,
    isBase64Encoded: false,
    httpMethod: 'GET',
    path: '/public',
    requestContext: { elb: { targetGroupArn: 'group' } },
    ...event,
  })
  const badHosts = ['x/admin#', 'a.example/admin?', 'a.example\\admin?', 'user@a.example', '']

  it.each(badHosts.flatMap(host => [
    ['ALB', host, albEvent({ headers: { host } })],
    ['ALB multi-value', host, albEvent({ multiValueHeaders: { Host: [host] } })],
    ['REST API without domainName', host, { ...albEvent({ headers: { host } }), requestContext: {} } as APIGatewayProxyEvent],
    ['HTTP API domainName', host, { rawPath: '/public', rawQueryString: '', requestContext: { domainName: host, http: { method: 'GET' } } } as APIGatewayProxyEventV2],
    ['VPC Lattice', host, latticeEvent({ headers: { host: [host] } })],
  ] as const))('answers 400 for %s host %j', async (_, _host, event) => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const app = new Hono().all('*', c => c.text(c.req.path))
    const result = await handle(app)(event, {} as LambdaContext, () => {})
    expect(result).toMatchObject({ statusCode: 400, body: 'Invalid request' })
  })

  it.each(['a.example', 'a_b.example:8080', '127.0.0.1', '[::1]:3000'])('accepts %s', (host) => {
    const event = albEvent({ headers: { host } })
    expect(getProcessor(event).createRequest(event).url).toBe(`https://${host}/public`)
  })
})

describe('headers and cookies of HTTP API events', () => {
  const createRequest = (headers: Record<string, string>, cookies?: string[]) => {
    const event = {
      rawPath: '/',
      rawQueryString: '',
      headers,
      cookies,
      requestContext: { domainName: 'service.example', http: { method: 'GET' } },
    } as unknown as APIGatewayProxyEventV2
    return getProcessor(event).createRequest(event)
  }

  it('encodes values only when they hold a character above U+00FF', () => {
    const { headers } = createRequest({ 'x-name': '日本', 'x-latin': 'José García', 'x-plain': 'a b%' })
    expect(headers.get('x-name')).toBe('%E6%97%A5%E6%9C%AC')
    expect(headers.get('x-latin')).toBe('José García')
    expect(headers.get('x-plain')).toBe('a b%')
  })

  it.each([
    ['cookies', {}, ['name=日本', 'latin=José', 'plain=a%20b']],
    ['cookies over headers.cookie', { Cookie: 'ignored=1' }, ['name=日本', 'latin=José', 'plain=a%20b']],
    ['headers.cookie alone', { cookie: 'name=日本; latin=José; plain=a%20b' }, undefined],
    ['headers.cookie with empty cookies', { cookie: 'name=日本; latin=José; plain=a%20b' }, []],
  ] as [string, Record<string, string>, string[] | undefined][])('reads %s', (_, headers, cookies) => {
    expect(createRequest(headers, cookies).headers.get('cookie')).toBe('name=%E6%97%A5%E6%9C%AC; latin=José; plain=a%20b')
  })
})

it('lets a custom isContentTypeBinary decide for every charset', async () => {
  const response = new Response(Buffer.from([0xFF]), { headers: { 'content-type': 'text/html; charset=shift_jis' } })
  const event = latticeEvent()
  await expect(getProcessor(event).createResult(event, response, { isContentTypeBinary: () => false })).resolves.toMatchObject({ isBase64Encoded: false })
})

describe.each([
  ['HTTP', latticeEvent()],
  ['trigger', { eventSource: 'aws:s3' } as unknown as LambdaTriggerEvent],
])('%s result encoding', (_, event) => {
  const createResult = (body: string | Buffer<ArrayBuffer>, contentType: string) =>
    getProcessor(event).createResult(event, new Response(body, { headers: { 'content-type': contentType } }))

  // The bytes below are not valid UTF-8.
  it.each([
    'text/html; charset=shift_jis',
    'text/csv; Charset=\'ISO-8859-1\'',
    'application/json;charset="iso-8859-1"',
    'application/vnd.apple.installer+xml',
    'application/vnd.mozilla.xul+xml',
  ])('sends %s as base64', async (contentType) => {
    const bytes = Buffer.from([0x82, 0xA0])
    await expect(createResult(bytes, contentType)).resolves.toMatchObject({ body: bytes.toString('base64'), isBase64Encoded: true })
  })

  it.each([
    'text/html; charset=UTF-8',
    'text/html; charset="utf-8"',
    'text/plain;charset=utf8; format=flowed',
    'text/plain; Charset=\'UTF-8\'',
    'text/plain; charset=',
    'text/html; charset=us-ascii',
    'text/csv; charset="ISO-8859-1"',
    'Application/JSON',
    'application/soap+xml',
  ])('sends %s as text', async (contentType) => {
    await expect(createResult('é', contentType)).resolves.toMatchObject({ body: 'é', isBase64Encoded: false })
  })

  it('keeps invalid bytes in UTF-8 text as text', async () => {
    await expect(createResult(Buffer.from([0x61, 0xFF]), 'text/plain')).resolves.toMatchObject({ body: 'a\uFFFD', isBase64Encoded: false })
  })

  it('keeps a UTF-8 byte order mark', async () => {
    await expect(createResult('\uFEFFa,b', 'text/csv')).resolves.toMatchObject({ body: '\uFEFFa,b' })
  })
})

describe('events without a method', () => {
  it.each([
    ['CloudWatch Logs', { awslogs: { data: '' } }],
    ['a custom payload', { warmer: true }],
    ['a WebSocket event', { requestContext: { connectionId: 'a', routeKey: '$default' }, body: 'hi' }],
    ['a VPC Lattice V1 event', { method: 'POST', raw_path: '/items', headers: { host: 'service.example' }, body: '{}' }],
  ])('runs GET / for %s', async (_, event) => {
    const app = new Hono<{ Bindings: { event: unknown } }>()
    app.get('/', c => c.json(c.env.event as object))

    await expect(handle(app)(event as any, {} as LambdaContext, () => {}))
      .resolves
      .toMatchObject({ statusCode: 200, body: JSON.stringify(event) })
  })
})
