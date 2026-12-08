# Shapes accept scalar literal values

Named Shapes ([ADR 0168](0168-scripts-declare-named-shapes-in-an-english-spelling.md)) and Clause Shapes ([ADR 0171](0171-a-handler-clause-may-require-a-shape-of-a-parameter.md)) let Scripts declare and test structured data, yet NorthTalk's tagged maps (`{type: "invoice", amount: GBP}`, `{code: "timeout", …}`) and enumerated options (`"ascending" or "descending"`) can only constrain a field to `"text"`, leaving discriminated unions unable to distinguish their variants ([#2445](https://github.com/odogono/odgn-talk/issues/2445), [#2054](https://github.com/odogono/odgn-talk/issues/2054), [#861](https://github.com/odogono/odgn-talk/issues/861)). Shapes now accept exact scalar literal values as a first-class `{literal: v}` Shape across `ShapeExpr`, the Shape check Built-ins, Host Shape constructors, the Host Manifest and the Group Fingerprint.

```talk
shape Event is {type: "invoice", amount: GBP} or {type: "refund", reason: text}
shape Direction is "ascending" or "descending"
```

- **Grammar:** `ShapeTerm` adds `Literal` (`Text | '-'? Number Unit? | 'true' | 'false' | 'nothing'`), the same scalar literal production Destructuring patterns already use. `Text` covers quoted, raw and hole-free backtick text (no interpolation). Because `nothing` is a Reserved Word and was previously excluded from `Kind`, this also makes `nothing` valid in `ShapeExpr` (e.g. `text or nothing`). A Quantity literal with a bad Unit stays the existing `bad unit` syntax error.
- **Lowering and canonical data:**
  - `nothing` in `ShapeExpr` lowers to the existing canonical kind `"nothing"`, never `{literal: nothing}`.
  - Static text, signed numbers, signed Quantities and booleans lower to the one-key wrapper map `{literal: v}`, with Units normalised to singular (`10 days` → `10 day`) and `-0` normalised to `0`.
  - In Shape data passed to `conforms`, `check` and `explain`, `{literal: v}` accepts only `text`, `number`, `quantity` or `boolean`. Any other payload — including `nothing`, lists, maps, Paths, objects or Function Values — fails definition validation with `invalid shape` (`reason: "invalid literal"`, `path: [...path, "literal"]`, `value: payload`). `literal` joins the wrapper keys checked for `ambiguous shape`.
  - In JSON surfaces (Host Manifest, Group Fingerprint and the message layer), `{literal: v}` encodes `v` with [chapter 9](../../spec/09-embedding.md#json-and-the-value-encoding)'s Value Encoding (`"invoice"`, `42`, `{"$dec": "1.0"}`, `{"$quantity": ["10", "GBP"]}`, `true`).
- **Acceptance:**
  - Text matches exact NFC (case-sensitive), booleans match identically, and numbers match by numeric value (`1.0` conforms to `1`), following [chapter 3](../../spec/03-values.md#equality)'s equality `=`.
  - Quantities require both the **exact normalised Unit** and equal numeric value: `1.0 m` conforms to `1 m`, while `100 cm` does not. This matches `{quantity: unit}` and keeps a single rule that Shapes never silently convert Units.
- **Mismatches and charging:**
  - A mismatch reports `expected` as the literal's [chapter 11](../../spec/11-the-trace-and-conformance.md) display form (`"\"invoice\""`, `"42"`, `"10 GBP"`, `"true"`), so `oneOf` naturally formats `"\"invoice\" or \"refund\""` and `optional` formats `"\"invoice\" or nothing"`. `got` is `v.kind`, and `value` holds the offending value.
  - Under `conforms`, `check` and `explain`, validation counts the wrapper node and its map entries (as `object` does, with no Unit-string re-parse since `v` is already a Value). Matching counts 1 pair plus, when both values are `text`, the Characters compared through the first that differs or the end of the shorter text (matching `compare` in `costs.toml`), so long text comparisons remain metered under Fuel.
- **Host APIs and Capability load checks:**
  - Each embedding adds a constructor: `shape.literal(v)` in TS (taking `string | boolean | Value`, with [ADR 0120](0120-ts-host-functions-take-the-js-forms-of-their-shapes.md) JS forms matching each kind's Shape: `Shape<string>`, `Shape<boolean>`, `Shape<Decimal>` for numbers and `Shape<Value>` for Quantities), `Literal(v Value)` in Go, and `talk_literal(const talk_value *v, talk_shape **out)` in C. Each refuses values outside `text`, `number`, `quantity` and `boolean` as `invalid value`.
  - Capability load-time literal checks (`wrong argument`) check literal arguments against `{literal: v}` (including inside `oneOf` and `optional`), rejecting e.g. `"sideways"` against `oneOf(literal("ascending"), literal("descending"))` or `100 cm` against `literal(1 m)` at load time. To check negative numeric and Quantity literals, load-time literal recognition looks through unary `-` on numeric and Quantity literals (so signed literals such as `-5` against `text` are also caught at load time).

## Considered Options

- **Value equality `=` for Quantities (`100 cm` conforming to `1 m`):** matches `=` and Destructuring patterns, but contradicts `{quantity: "m"}` refusing `100 cm` and would make Shapes convert Units in one place while refusing conversion in another.
- **Allowing `{literal: nothing}` in Shape data:** would let generic callers wrap any scalar including `nothing`, at the cost of two canonical Shape data forms (`"nothing"` and `{literal: nothing}`) in Host Manifests and Group Fingerprints. Keeping `"nothing"` as the sole canonical form avoids that duplication.
- **Compound literals (`[1, 2]`, `{a: 1}`), Paths or Constant references in `ShapeExpr`:** deferred. Maps and lists already have structural Shapes (`{a: 1}` is written `{a: 1}` as a Shape Map with a literal field value), and Constant references would blur the boundary between constant evaluation and Shape resolution.
- **`{exact: v}` or `{value: v}` as the wrapper key:** `"value"` is already a scalar Shape meaning "any value including Function Values" and a mismatch field name; `{literal: v}` matches the feature's vocabulary without collision.
- **Syntactic sugar in `ShapeExpr` only:** rejected because Shapes are data shared across Built-ins, Hosts, Manifests and tooling ([ADR 0080](0080-scripts-check-shapes-through-built-ins.md), [ADR 0168](0168-scripts-declare-named-shapes-in-an-english-spelling.md), [ADR 0176](0176-hosts-check-values-against-shapes-with-the-cores-acceptance.md)).

## Consequences

- Strictly additive: no valid Script or Shape changes meaning; literal terms in `ShapeExpr` were previously syntax errors. Both features stay on the Beginner Surface (no Advanced tags).
- Grammar: `ShapeTerm` adds `Literal` with no new Reserved Words or two-token decisions.
- Tooling: the formatter prints literal-value Shapes canonically, and the LSP hovers and completes them as part of Named Shapes and Capability interfaces.
- Delivery is staged per `docs/agents/spec-changes.md`: the Spec PR lands prose, Data Files, reference parser and `staged.talk` cases first, followed by Core PRs (TS, Zig), tooling and Elixir pin updates.
