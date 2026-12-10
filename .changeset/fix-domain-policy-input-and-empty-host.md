---
"@browserbasehq/stagehand-extension": patch
---

Reject non-object/array top-level inputs in `normalizeDomainPolicy` with a `TypeError`, and stop treating empty canonical hostnames (such as `https://./`) as allowlisted in `getDomainPolicyDecision`.
