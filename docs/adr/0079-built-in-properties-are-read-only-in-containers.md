# Built-in properties are read-only in Containers

A Container may contain only chunk and key levels on its path to a root variable; Built-in properties are read-only, including in `set`. Implicitly writing a same-named map key would disagree with property reads, while writing back a derived property would require new semantics, so we reject both direct and intermediate property targets ([#670](https://github.com/odogono/odgn-talk/issues/670)). Reuse the syntax error `not a container` at the first Container token, matching Go and the existing Container model: this sacrifices a more local property diagnostic and suppresses subsequent load diagnostics, but keeps target validity in parsing; property reads inside key, index and delimiter expressions remain valid.

[ADR 0085](0085-property-writes-do-not-replace-implicit-bindings.md) qualifies the root-variable requirement for `set` property targets; the Built-in property restriction and diagnostic policy remain in force.

[ADR 0184](0184-paths-are-a-value-kind-written-as-path-literals.md) adds `at` Path levels after the chunks and keys, so a Container may end in `c at p`; the Built-in property restriction is unchanged.
