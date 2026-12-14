# Lints have one level, and the language has no layers

This supersedes [ADR 0027](0027-layers-are-a-tooling-view-over-one-language.md). There is no Beginner Surface, no Advanced Construct and no Lint Profile. Each Lint has one level, `hint` or `warning`, and every user sees the same Lints ([#2519](https://github.com/odogono/odgn-talk/issues/2519)). We chose this because the layers went unused. No Host or published package ever selected the `beginner` profile, so the 13 Lints that were off in `standard` reached nobody, including the idiom suggestions that are the most useful advice for newcomers. Even so, every new construct had to pass the Advanced test, and every new Lint needed two levels. Readability for a newcomer is still a design value, but it is now weighed in each decision rather than enforced through a tag.

## Considered Options

- **Keep ADR 0027 and make a Host select `beginner`:** this keeps the promise that a beginner never needs an Advanced Construct, but no Host has an audience that needs a separate profile, and the extra decision per construct and per Lint stays.
- **Keep the tags as documentation only:** this would still name a layer nothing checks. A construct's documentation can describe a simpler alternative without a tag.
- **Keep profiles but drop the tags:** two levels per Lint with no user who picks the second one.

## Consequences

- `grammar.toml` has no `[[advanced]]` tags, and chapter 2 has no Advanced Constructs table. Every Core already accepted every construct, so nothing changes in the Cores, the Corpus or parity, and there is no language version bump.
- The `advanced-construct` Lint is removed. `prefer-explicit-end` is removed too: bare endings are fine style ([ADR 0042](0042-block-ending-suffixes-are-optional-and-explicitness-is-lint-advice.md)), and a hint on every bare `end` would be noise.
- `lints.toml` gives each Lint one `level`. A Lint that was off in `standard` is now a hint. Every other Lint keeps its `standard` level. There is no `off` level: a Lint nobody should see is deleted, and `-- lint: ignore <id>` still suppresses one occurrence.
- The CLI's `--profile`, the VS Code `northtalk.profile` setting and the `profile` option of the Lint and LSP APIs are removed. The LSP ignores a leftover `profile` setting.
- An ADR no longer tags a construct or names its Beginner Surface form. Older ADRs that mention the Beginner Surface or Advanced Constructs are history, and their mention has no effect.
