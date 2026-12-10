---
"@browserbasehq/stagehand-extension": patch
---

Keep `ExecutionContextRegistry` forward/reverse maps bijective on overwrite and guard in-flight probe/fallback installations against concurrent `Runtime.executionContextsCleared` and `Runtime.executionContextDestroyed` events.
