---
"@browserbasehq/stagehand-extension": patch
---

Extra HTTP headers set inside an `experimentalBatch()` callback are reset to their previous values when the batch ends.
