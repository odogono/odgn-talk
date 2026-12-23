# A Test Handler that draws values is a Property Test

An author should be able to test a rule such as "reordering a basket's items keeps its total" against many baskets, and see the smallest one that breaks it ([#2635](https://github.com/odogono/odgn-talk/issues/2635)). A Test Handler becomes a **Property Test** by drawing a value from the Harness. The Test Library's functions build **Generators**, which are plain data, and one Harness Operation, `draw`, gives a value from one:

```talk
ask harness to draw listOf(mapOf({price: decimals(0, 100, 2), quantity: wholeNumbers(1, 9)}), 0, 20) into items
```

`northtalk test` runs the Handler for several **Trials**, each in a fresh Script Group with fresh mocks and a fresh virtual Clock. When a Trial fails, it looks for a **Reduced Input** and prints a command that reruns that input alone. This extends [ADR 0056](0056-user-scripts-are-tested-by-a-black-box-test-script.md), and like it is Tooling: neither Core nor the Spec changes, and nothing here is normative.

We chose drawing as the opt-in because it needs no marker and can't be wrong. A test that draws nothing is deterministic, so running it again would only repeat it. We chose Generators as data because the runner then knows a drawn value's whole structure: it can remove an item from a list cleanly, and print the input as one value an author can paste into an ordinary test.

## Decisions

- **Opting in:** the runner runs `setup` and the test once. If neither drew, that is the whole test, and its output is what it was before. If either drew, the remaining Trials run. A test may draw more than once, and a later draw may depend on an earlier value.
- **Generators:** the first set is `wholeNumbers(least, most)`, `decimals(least, most, places)`, `booleans()`, `oneOf(values)`, `listOf(generator, least, most)` and `mapOf(fields)`. A malformed one, such as one with its bounds reversed, makes `draw` raise `invalid generator`, which fails the test even if a Script catches it.
- **Trials:** 100 by default. `--trials <n>` sets 1 to 10,000 for the whole command. Trial 1 draws the simplest value of everything, and later Trials pick a Generator's bounds more often than chance would.
- **The seed:** fixed unless `--seed <n>` gives another. A test's draws come from the seed and the test's name, so adding or filtering tests doesn't change another test's inputs. The Script Group's own seed stays 0 in every Trial, so `random` in a Script under test ([ADR 0096](0096-random-draws-from-a-seeded-generator-the-script-group-holds.md)) gives the same sequence each time and the drawn values are the only difference between Trials.
- **What is reduced:** any raised Error, not only a failed assertion, except `invalid generator` and `draws too much`, which are mistakes in the test itself. Those two, a Limit Fault, a stuck test and an unhandled message are reported without reduction.
- **The same failure:** a candidate is kept only if its first problem has the original's Error Code, raised at the same line and column of the same Script or Library. The runner compares the position the Core reports, not the one it prints: for an Error inside a Host Manifest's Library it prints the Test Handler's position, which would make two different failures look the same.
- **Simpler:** a shorter list, then simpler items; a number with fewer decimal places, then a positive one, then one closer to 0 or to the bound nearest 0; an earlier value of `oneOf`; `false`.
- **The budget:** 500 attempts per failing test. When it runs out, the report gives the simplest failure found and says that reduction stopped early.
- **Replay:** each draw is made from a sequence of small whole-number choices, and reduction simplifies that sequence. `--replay <test>:<choices>` reruns one test in one file with those choices, once and without reducing. The command includes `--manifest` if the original did, and refuses `--only`, `--seed` and `--trials`. If the choices no longer fit the test's Generators, the replay fails and says so. A Trial that makes more than 10,000 choices fails with `draws too much`. That keeps the command a usable length, so this failure has no replay command: its seed and Trial number are reported instead. A test that fails before its first choice has none either, since it has no input and every run fails alike.
- **The report:** a failure adds the Trial, the seed, the number of reduction attempts or that the input was already the simplest, each drawn value in Source Form, numbered in the order drawn, and the replay command. A draw's source position isn't shown, because the Core doesn't tell a Capability where it was called from. Console output comes only from the reported run. A pass reads `ok <file> <test> (100 trials)`.

## Considered Options

- **A marker, such as a Handler named `property…`:** visible at a glance, but it adds a second naming rule, and a marked test that draws nothing or an unmarked one that draws would both need an error.
- **An Operation for each scalar, with lists built in a loop:** a smaller interface, but the runner would see only loose numbers. It couldn't print the list, and removing an item would mean guessing which draws belonged to it.
- **Reducing the drawn values instead of the choices:** each Generator would need its own reducer, and a reduced value could break a later draw that depended on it. Choices always give values the Generators allow.
- **A fresh seed on every run:** explores more over time, but a PR could fail on an input it had nothing to do with. A scheduled job can pass its own `--seed`.
- **A time budget for reduction:** it would give different Reduced Inputs on fast and slow machines. Fuel and the runner's step limit already bound each attempt.
- **Replaying by seed and Trial number:** shorter, but it reaches only the original input, so replaying the Reduced Input would repeat the search.
- **Accepting any failure while reducing:** often gives a smaller input, but for a different bug than the one found.
- **Skipping Trials that don't meet a condition:** discarded Trials can leave a test checking almost nothing without anyone noticing. Authors choose bounds that give valid values, or build one draw from another.
- **Reusing the differential fuzzer's minimizer:** it reduces Script source and Host Inputs to find where Cores differ, not the values given to an author's Script.

## Consequences

- The runner has to keep a problem's Error Code and the position the Core reported, not only its text.
- Editing a test's Generators can invalidate an old replay command. To keep a failure for good, paste its Reduced Input into an ordinary Test Handler.
- Folio Projects don't have Property Tests yet: the Folio Harness ([ADR 0133](0133-folio-tests-a-project-with-test-scripts-and-a-folio-harness.md)) has no `draw`, so a Folio test that calls it doesn't load. Generators and reduction live in the tooling the two runners share, so Folio can adopt them later.
