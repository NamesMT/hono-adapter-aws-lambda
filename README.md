# hono-adapter-aws-lambda ![TypeScript heart icon](https://img.shields.io/badge/♡-%23007ACC.svg?logo=typescript&logoColor=white)

[![npm version][npm-version-src]][npm-version-href]
[![npm downloads][npm-downloads-src]][npm-downloads-href]
[![Codecov][codecov-src]][codecov-href]
[![Bundlejs][bundlejs-src]][bundlejs-href]
[![jsDocs.io][jsDocs-src]][jsDocs-href]

**hono-adapter-aws-lambda** is a fork of [hono](https://hono.dev/)'s `aws-lambda` adapter, experimenting and adding some extra features

## Features, Changes & Roadmap
- [x] Preserve repeated and empty query parameters for API Gateway, ALB and VPC Lattice. ALB parameters retain their original URL encoding.
- [x] Use the ALB multi-value headers for both the request URL and headers. Repeated list fields use commas and cookie pairs use semicolons.
- [x] Copy response cookies to the event-specific output without modifying the original response headers.
- [x] Codebase is refactored quite a bit.
- [x] Add routing support for trigger events.
  - > I.e, support for S3, SQS, etc. triggers, which would also support a simpler cross-function call interface.
  - Multiple routes on the same eventSource support.
  - Uses a factory pattern, the internal trigger context (middlewares, env bindings) is decoupled from the main Hono app.
  - See [#10](https://github.com/NamesMT/hono-adapter-aws-lambda/issues/10) for more information.
- [x] Support returning a Lambda response result directly, useful for returning the response of another invoked function. See [Returning a raw result](#returning-a-raw-result).

## Streaming responses

`streamHandle(app)` uses the Lambda streaming runtime. It waits for the destination to finish and decodes base64 bodies on forwarded Lambda results. An invalid request, such as a malformed `Host`, returns HTTP 400. Any other failure before headers are sent returns HTTP 500. After streaming starts, a failed transfer rejects the handler without appending an error message to the payload.

## Usage
### Install package:
```sh
# pnpm (recommended)
pnpm install hono-adapter-aws-lambda
```

### Import:
```ts
// ESM
import { handle, streamHandle } from 'hono-adapter-aws-lambda'
```

### Examples:
Fast example of accepting an S3 trigger event
```ts
import type { S3Event } from 'aws-lambda' // You need to install `@types/aws-lambda`
import { createTriggerFactory, handle, streamHandle } from 'hono-adapter-aws-lambda'

interface Bindings {
  event: { Records: Array<{ eventName: string }> }
}
const app = new Hono<{ Bindings: Bindings }>()
const triggerFactory = createTriggerFactory(app)

triggerFactory.on('aws:s3', '$!', c => c.text((c.env.event as S3Event).Records[0].eventName))
```

See some more examples in the test file: [test/index.test.ts](test/index.test.ts)

### Failed triggers

Lambda ignores the `statusCode` of a trigger result. Only a rejected invocation makes it retry, keep SQS messages in the queue, or use a dead-letter queue or on-failure destination. Both handlers therefore reject when:
- a trigger route throws or responds with status 400 or higher;
- main app middleware throws, even if `app.onError` answers 200;
- no trigger route runs, even if `app.notFound` or `app.all('*')` answers 200;
- the event is neither an HTTP request nor a known trigger.

Scheduled warm-up events therefore need a route too, such as `triggerFactory.on('aws.events', 'warm', () => {})`. Custom payloads like `{ "warmer": true }` always reject, and so do WebSocket and VPC Lattice V1 events. Handle them before calling the adapter.

All ids run before the invocation rejects. Several failures are combined into an `AggregateError`. A retry runs every id again with the full event, so make handlers idempotent.

What AWS does with a rejected invocation, by default:

| Source | Retry | Limit it with |
| --- | --- | --- |
| Asynchronous (S3, SNS, EventBridge) | Two more attempts, then the event is dropped | A dead-letter queue or on-failure destination |
| SQS | The batch returns to the queue until its messages expire | A dead-letter queue with `maxReceiveCount` |
| Kinesis, DynamoDB streams | Until the records expire, blocking the shard | `MaximumRetryAttempts` and an on-failure destination |
| Kafka | Until it succeeds or the messages expire | `MaximumRetryAttempts` and an on-failure destination, in provisioned mode |
| Synchronous (direct invoke) | None: the caller gets a function error, not a result with a `statusCode` | |

A route that returns nothing succeeds. The exception is a last handler that calls `next()` without returning a response: it gets a 404, so the invocation rejects. To accept an error without a retry, catch it in the route, or answer below 400 from `triggerFactory.internalApp.onError`.

A route runs once per event, not once per record. To retry only some SQS messages, return a partial batch response as shown below.

### Returning a raw result

By default a response is wrapped as `{ statusCode, headers, body, isBase64Encoded }`. Set the `$HAAL-returnBody` response header to any non-empty value to return the parsed JSON body as the Lambda result instead. With `streamHandle`, that JSON must be an HTTP-style result. The invocation then succeeds whatever the response status, unless a route or middleware threw. Middleware that answers a trigger without running its route must set this header too, and so must routes registered with `app.on('TRIGGER', getTriggerPath(…))` instead of `triggerFactory.on`.

For triggers, set it from a `$!` or `$=` route. Other ids are merged into one object, so their headers are lost.

SQS reads failed messages from a top-level `batchItemFailures`, so partial batch responses need this header:
```ts
triggerFactory.on('aws:sqs', '$!', async (c) => {
  const batchItemFailures: { itemIdentifier: string }[] = []
  for (const record of (c.env.event as SQSEvent).Records) {
    try {
      await processRecord(record)
    }
    catch (error) {
      console.error(error)
      batchItemFailures.push({ itemIdentifier: record.messageId })
    }
  }
  return c.json({ batchItemFailures }, 200, { '$HAAL-returnBody': '1' })
})
```
Use `handle`, not `streamHandle`, and enable [`ReportBatchItemFailures`](https://docs.aws.amazon.com/lambda/latest/dg/services-sqs-errorhandling.html#services-sqs-batchfailurereporting) on the event source mapping. Without that setting, Lambda ignores the list and deletes the whole batch. For a FIFO queue, stop at the first failure and also return every message after it.

## Upgrading from 2.x

HTTP requests are unchanged. For triggers, 2.x reported every failure to AWS as a success, so failed events were lost. 3.0 rejects the invocation instead. Before upgrading:

1. **Make trigger handlers idempotent.** Failed events are now retried, with every id and the full event.
2. **Limit the retries.** See the table in [Failed triggers](#failed-triggers), and set a dead-letter queue for SQS first.
3. **Give every event a route.** Events without one, including warm-up pings, now reject. So do WebSocket, VPC Lattice V1 and custom events, which used to run `GET /`.
4. **Check routes that bypass `triggerFactory.on`.** Routes added with `app.on('TRIGGER', …)`, and middleware that answers triggers, must set `$HAAL-returnBody`.
5. **Accept expected errors explicitly**, by catching them in the route.

A trigger route that returns nothing now succeeds with 204 instead of 404.

## Releasing

Run `pnpm install` before checking a version locally. Use a higher SemVer without a leading `v` or build metadata. For example, `1.0.0-rc.10` follows `1.0.0-rc.2`.

Prereleases are marked on GitHub and published to npm under `next`, leaving `latest` unchanged.

If npm publication fails after the GitHub release, check npm for the exact version and any pending approvals. Once you confirm the upload failed, dispatch **Release** on `main` with the same version and **publish-only**. Select **dry-run** as well to check the retry without uploading. Only the release workflow and repository URL may differ from the tag.

Releases are manual and version-first: the version is an input, not decided by the workflow.

1. Run **Actions → Release → Run workflow**, enter the version to ship without a leading `v`
   (e.g. `1.5.0`) and optionally tick **dry-run** to stop before pushing/publishing.
2. The workflow validates the version, runs `pnpm run check`, builds, then changelogen bumps
   `package.json`, writes `CHANGELOG.md`, commits and tags `v<version>`.
3. It pushes the commit and tag, creates the GitHub release from the changelog section, and
   publishes to npm with provenance over [trusted publishing](https://docs.npmjs.com/trusted-publishers) (OIDC, no token).

A pushed tag does not publish anything — only this dispatch does. Locally you can validate a
version with `pnpm run release:check 1.5.0` and preview the next changelog with
`pnpm run release:preview`.

Before the first automated release: publish the package once by hand, then on npmjs.com open the
package's **Settings → Trusted Publisher** and add this repository with the workflow filename
`release.yml`.

## License
[MIT](./LICENSE) License © 2024 [NamesMT](https://github.com/NamesMT)

<!-- Badges -->

[npm-version-src]: https://img.shields.io/npm/v/hono-adapter-aws-lambda?labelColor=18181B&color=F0DB4F
[npm-version-href]: https://npmjs.com/package/hono-adapter-aws-lambda
[npm-downloads-src]: https://img.shields.io/npm/dm/hono-adapter-aws-lambda?labelColor=18181B&color=F0DB4F
[npm-downloads-href]: https://npmjs.com/package/hono-adapter-aws-lambda
[codecov-src]: https://img.shields.io/codecov/c/gh/namesmt/hono-adapter-aws-lambda/main?labelColor=18181B&color=F0DB4F
[codecov-href]: https://codecov.io/gh/namesmt/hono-adapter-aws-lambda
[bundlejs-src]: https://img.shields.io/bundlejs/size/hono-adapter-aws-lambda?labelColor=18181B&color=F0DB4F
[bundlejs-href]: https://bundlejs.com/?q=hono-adapter-aws-lambda
[jsDocs-src]: https://img.shields.io/badge/Check_out-jsDocs.io---?labelColor=18181B&color=F0DB4F
[jsDocs-href]: https://www.jsdocs.io/package/hono-adapter-aws-lambda
