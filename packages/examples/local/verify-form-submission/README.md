# Verify a form submission after a missing confirmation

A browser can lose a confirmation after the server has already saved an order.
This example shows how to check for the order by its reference before retrying.
Each first submission reaches a local server that records the order and drops
the response. Retrying immediately creates two orders. Looking up the order
first leaves exactly one.

Run from the repository root with Node, pnpm, and Chrome or Chromium installed.
The example uses local Chrome and does not require a Browserbase account or model key.

```bash
pnpm install --frozen-lockfile
pnpm exec turbo run build --filter=@browserbasehq/stagehand
pnpm exec tsx packages/examples/local/verify-form-submission/index.ts
```

Expected output:

```json
{ "blindRetry": 2, "checkedRetry": 1 }
```

Use a stable reference across attempts and query the system that owns the write.
The fixture records orders synchronously. For APIs with delayed visibility or
concurrent requests, use server-side idempotency to prevent duplicates.
