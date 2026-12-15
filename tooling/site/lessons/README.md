# Author a Lighthouse lesson

Copy [Make it flash](flash/lesson.md) for a checked challenge or [Turn on the light](first-light/lesson.md) for an open exercise. A lesson that uses the existing scene needs only content files and a manifest entry.

## Add a lesson

1. Copy the example folder beside the original. Name the copy with a stable ID such as `short-flash`. Use lowercase letters, digits and single hyphens, starting with a letter. The names `map`, `map-preview`, `theme` and `last` are reserved.
2. Insert an entry in [manifest.json](manifest.json) where the lesson belongs in the list. For example, `{ "id": "short-flash", "number": 9, "scene": "lighthouse", "challenge": true }`. Give it a unique positive number. The array controls navigation. The ID controls the folder, link and saved draft. Keep it unchanged when reordering or renaming a lesson.
3. Write `lesson.md` and `starter.talk`. For a challenge also write `solution.talk` and `check.json`. Omit `challenge` for an open exercise.
4. Run `bun run --cwd tooling/site test` and `bun run --cwd tooling/site build` from the repository root. Start `bun run --cwd tooling/site dev` and open the lesson by its fragment, for example `/learn/#short-flash`. Check reset, reload and Open in Folio.

Set the optional `control` to `colours` for the hex colour picker, `boat` for a second Script or `pair` for two clicks one second apart with the inspector open. With `pair`, the reader can predict the first transition from light to dark in seconds. The explanation, exercise and programmer note appear once the experiment finishes. Describe the original timing explicitly so the reader can distinguish it from the result of an edited Script. Set `preview` to true to mark an entry as a preview.

## Preview the map beacon

[Your lighthouse](yours/lesson.md) uses `control: "beacon"`. Its starter is also the original map Script. Keep a primary click Handler and a hex fill assignment for the colour picker. The map runs one click to completion in a worker, sampling the beam at each settled deadline. A valid signal lights the beam, leaves at least 200 ms between changes and finishes within 30 seconds and 1,000 Pumps. A signal ending dark repeats after two seconds. One ending lit stays lit. Its `## Take it to Folio` section says what travels before opening the copy. Keep that list true when the scene gains objects, artwork or Host behaviour. Open in Folio uses a Shared Link, which refuses a Project with assets. Such a lesson would need an importable `.folio` file instead.

Only Apply to map saves the preview source. The map keeps the current and previous Scripts in one local storage entry separate from the lesson draft. It recreates the sequence when the map opens. Previewing, cancelling and resetting the editor never write this entry.

## Write the text

Start with a single `# Title` and an introductory paragraph. Use the following second-level headings in order, each with one paragraph. The renderer supports inline code in single backticks. Other markup appears as text.

- `## Action` tells the learner what to do first.
- `## Explanation` connects the observed behaviour to the Script.
- For a challenge use `## Challenge`, `## Hint` and `## Solution`. The solution paragraph accompanies the full worked Script. Opening the answer leaves the learner's draft intact.
- For an open exercise use `## Try it yourself` or `## What happened?` in place of those three sections.
- Optionally add `## Take it to Folio` to show what Open in Folio carries, beside an Open in Folio button. It is the only section that may have several paragraphs.
- Finish with `## For programmers`.

## Check a signal

The lighthouse scene attaches the [starter](flash/starter.talk) to a button named `lighthouse`. A primary click sends a `click` message with `button: 0`. The ellipse named `beam` starts hidden. Its visibility and fill drive the illustration. The same objects form the editable Folio Project.

In [check.json](flash/check.json), `label` names the check button and `success` gives the completion message. List one or more consecutive `intervals` beginning at the click. Each has an expected `visible` boolean, a positive whole `durationMs` and failure `feedback`. Use `{time}` for the first mismatch in seconds.

For the flash challenge the beam must be visible from 0 up to 3000 ms and hidden from 3000 through 4000 ms. The next interval owns a shared boundary. The check samples the settled scene at every Script deadline and interval boundary, including the final instant. It runs in a fresh session with a controlled clock. Split waits and other equivalent solutions work.

By default the check stops at the last boundary. Set `followDeadlines` to `true` to require the final visibility at every remaining Script deadline. [Send a signal](signal/check.json) alternates six half-second intervals and uses this option to catch a fourth flash even if it starts after three seconds. The same 1,000 Pump limit applies to the whole check.

## Check a request and reply

With `control` set to `boat`, add [boat.talk](ship/boat.talk). The primary click goes to the boat. The starter and solution still belong to the lighthouse. Each object has a separate editable draft.

In [A ship approaches](ship/check.json), each interval lists the `messages` that must start in order at its first instant. Each entry gives the sender (`from`), receiver (`to`) and `handler`. An empty list requires silence throughout that interval. Omit the list to skip the message check. Set `boatLabel` to check the boat alongside the beam.

## Check a counter

[Keep count](count/check.json) uses `counter` and `counts` in place of `intervals`. Name a numeric Script Variable on the lighthouse button. The editor shows its live value, including at a debugger stop. The first integer in `counts` is the starting value. Each following integer is the expected value after one more click. For example, `[0, 1, 2, 3]` checks the initial zero and three clicks in a single fresh scene. The checker advances the clock through scheduled waits before each reading, with the same 1,000 Pump limit.

## Test a lesson

The [site tests](../tests/workshop.test.ts) run in [tooling CI](../../../.woodpecker/tooling.yaml). The current starters light the beam on the first click. A challenge starter should miss the target and its [worked solution](flash/solution.talk) should pass. A new kind of observation needs support in the [scene binding](../src/workshop/scene.ts).
