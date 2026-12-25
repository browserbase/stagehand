---
"@browserbasehq/stagehand-extension": patch
"@browserbasehq/stagehand": patch
"@browserbasehq/stagehand-python": patch
---

Fix `act()`, `observe()` and `extract()` failing with a `too_small` error on `metadata.usage.inferenceTimeMs` when the system clock jumps backwards.
