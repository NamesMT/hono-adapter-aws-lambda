import type { LambdaEvent, LambdaRequestEvent, LambdaTriggerEvent } from '@namesmt/utils-lambda'
import type { APIGatewayProxyResult, APIGatewayProxyStructuredResultV2, Handler } from 'aws-lambda'

export type { LambdaEvent, LambdaRequestEvent, LambdaTriggerEvent }
export type { LatticeProxyEventV2, LatticeRequestContextV2 } from '@namesmt/utils-lambda'

export type LambdaHandler<TEvent = any, TResult = any> = Handler<TEvent, TResult>
export type LambdaHandlerResult = APIGatewayProxyResult | APIGatewayProxyStructuredResultV2

export type { Context as LambdaContext } from 'aws-lambda'

export type AdapterEvent = LambdaEvent
