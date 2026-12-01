---
"browse": patch
---

`browse doctor` now suggests a fix when the session's last browser start failed: a rejected `BROWSERBASE_API_KEY`, a missing Chrome and an unreachable CDP endpoint each get a `Fix:` line that fits the target, and the failing row is cut to the error's first sentence when a fix follows. `browse open --remote` now reports a rejected key as a 401 instead of a generic failure to start a remote session.
