---
"@browserbasehq/stagehand-extension": patch
"@browserbasehq/stagehand": patch
"@browserbasehq/stagehand-python": patch
---

Keep WebMCP tool responses that arrive before `WebMCP.invokeTool` resolves, so their invocation result is not lost
