---
type: feat
scope: spec
---

The Standard Library documents a canonical Recovery Offer vocabulary (`skip`, `useValue(value)`, `stop`, and `retry`), declares each export's offers in `stdlib.toml`, and adopts Recovery Offers across `list.{filter, map, reduce, group, partition}`, `map.mapValues`, `json.{encodeJson, applyPatch}`, and `text.format`, with `encodeJson` adding optional `value` to `not encodable` errors (ADR 0194).
