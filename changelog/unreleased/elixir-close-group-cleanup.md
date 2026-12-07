---
type: fix
scope: repo
---

Clean up in-flight suspending tasks, deferred refs, and grant bindings on `NorthTalk.close_group/1` so settling calls cannot crash `NorthTalk.Owner`.
