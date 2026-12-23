import type { ALBEvent, APIGatewayProxyEvent } from 'aws-lambda'
import type { LatticeProxyEventV2 } from '#src/types.js'
import { describe, expect, it } from 'vitest'
import { getProcessor } from '#src/common.js'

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
