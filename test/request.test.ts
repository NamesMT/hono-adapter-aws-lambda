import type { ALBEvent, APIGatewayProxyEvent } from 'aws-lambda'
import type { LatticeProxyEventV2 } from '#src/types.js'
import { describe, expect, it } from 'vitest'
import { getProcessor } from '#src/common.js'

describe('request query strings', () => {
  it('preserves VPC Lattice repeated, reserved and empty values', () => {
    const event: LatticeProxyEventV2 = {
      version: '2.0',
      method: 'GET',
      path: '/items',
      headers: { host: ['service.example'] },
      queryStringParameters: { 'x&y': ['first', 'a+b=#', ''], 'absent': undefined },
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
    }
    const request = getProcessor(event).createRequest(event)
    expect([...new URL(request.url).searchParams]).toEqual([['x&y', 'first'], ['x&y', 'a+b=#'], ['x&y', '']])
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
