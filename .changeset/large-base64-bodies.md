---
"@browserbasehq/stagehand": patch
"@browserbasehq/stagehand-extension": patch
---

Fix `response.body()`, `request.postDataBuffer()`, `page.screenshot()`, and `page.pdf()` throwing "Maximum call stack size exceeded" for payloads of about 3 MiB or more
