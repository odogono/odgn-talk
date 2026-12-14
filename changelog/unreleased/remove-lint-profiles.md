---
type: feat
scope: tools
breaking: true
---
Remove the `beginner` and `standard` Lint Profiles, the Advanced Construct tags and the `advanced-construct` and `prefer-explicit-end` Lints: each Lint now has one level for everyone, so the suggestion hints such as `suggest-range-loop` show by default, and `northtalk lint --profile` and the `northtalk.profile` setting are gone (ADR 0202, #2519).
