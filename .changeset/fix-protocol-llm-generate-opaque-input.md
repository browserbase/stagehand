---
"@browserbasehq/stagehand-protocol": patch
"@browserbasehq/stagehand": patch
"@browserbasehq/stagehand-extension": patch
"@browserbasehq/stagehand-python": patch
---

Preserve `tool_use` `input` object keys on the wire in `llm.generate` results by marking `input` as an opaque key in `StagehandMethods.llmGenerate.resultWire`.
