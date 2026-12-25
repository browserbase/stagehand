---
"@browserbasehq/stagehand-extension": patch
"@browserbasehq/stagehand": patch
"@browserbasehq/stagehand-python": patch
"@browserbasehq/stagehand-protocol": minor
---

`act()` can resolve common instructions (click, type, select, scroll, press) in a few hundred milliseconds through the configured `decisionModel` instead of a full LLM call, behind the new experimental, off-by-default `experimentalDecisions` init param (TypeScript SDK: `STAGEHAND_EXPERIMENTAL_DECISIONS`). When the decision model is not confident the existing LLM path runs unchanged.
