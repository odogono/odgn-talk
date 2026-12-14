# The NorthTalk Workshop

Design proposal and prototype brief. The language [tour](../tour.md), [execution guide](../concepts.md) and [specification](../../spec/README.md) remain the references. The Workshop gives readers somewhere to try an idea and see why it works.

## A first visit

Visit `/learn/` and find a little northern fishing town. A beacon flashes on the headland. Follow it to the lighthouse, where the keeper needs help signalling ships. Click the tower, watch the lamp light and find the line responsible. Within five minutes a first-time programmer should be able to change what a click does and explain how the message reached the code.

Northhaven is both a course map and an example program. The visual direction is a three-quarter miniature in painted timber, stone and sea green. Warm windows, a passing boat and the railway give it movement. Keep the prose, editor and controls quiet enough for the illustration and current statement to stand out. Use contemporary type, light and dark themes and a little of HyperCard's invitation to inspect everything.

No enrolment. Return to your last lesson or explore freely. The map has a searchable list equivalent. Lessons have stable links, no locks, scores or streaks. Navigation, inspection and challenges work with keyboard, touch and assistive technology. Pair sound and motion with text, respect reduced motion and let the learner pause. On phones keep the scene and the current task close to the code. On larger displays keep instructions, scene and editor together with adjustable panel sizes.

## Teaching through experiments

Write for someone who has never programmed. Give experienced readers optional “For programmers” notes and links to precise rules. Use a light story with recurring inhabitants. Let readers skip it. A short lesson can move through play, noticing a surprise, explanation, a change, a prediction, an optional challenge and free exploration. Introduce the formal name after the learner sees the idea.

A keeper asks you to make a two-second signal. What happens if you click again after one second? With the default scheduling policy the second click starts another Run while the first waits. At two seconds the first Run hides the beam. At three seconds the second hides it again. Let the learner see both Runs and investigate alternative queueing policies. Use the real scheduler even when showing a simplified explanation.

Always expose editable source. Direct controls such as a colour choice or a duration change give immediate feedback. Typing gives diagnostics. Run installs the draft into a fresh scene. Invalid drafts stay available to fix and never silently replace working code. Teach live replacement separately where it helps, especially with music. A challenge observes behaviour on a fresh, repeatable example. Accept alternative solutions, explain what happened, offer hints and an example solution, and let people move on.

## Curriculum

Short chapters grow into several hours of exploration. Foundations teach basic programming, explorations connect the language's distinctive ideas, and deep dives cover recovery, persistence, determinism, debugging and embedding. Revisit the same ideas in different Hosts so learners can tell what the language does and what an application supplies.

| Place | A project and the ideas it introduces |
| --- | --- |
| Lighthouse | Signal ships with messages, Handlers, properties, time and state. |
| Telegraph Office | Build a talking machine and edit messages by word, line and character. |
| General Store | Calculate orders with values and exact decimals. |
| Library | Search lists and maps, then build a branching story. |
| Railway Station | Coordinate trains with scheduling, conditions and waits. |
| Music Hall | Compose patterns through repetition, timing and live changes. |
| Post Office | Follow mailboxes, actors, replies and delivery order. |
| Bank | Explore trust, Grants and permissions through a simulated ledger. |
| Harbour | Coordinate multiple Scripts as orders arrive and ships depart. |
| Workshop | Combine ideas in a personal project and take it into Folio. |

The Lighthouse release has eight stops. Each starts from a tested example and remembers the learner's own draft independently.

1. **Turn on the light** connects an object, a click message and a Handler.
2. **Make it your own** changes the lamp's colour through a property.
3. **Make it flash** makes time visible with a wait and a challenge.
4. **Send a signal** repeats a pattern.
5. **Keep count** remembers clicks with a Script Variable.
6. **Two clicks, one light** investigates overlapping Runs.
7. **A ship approaches** exchanges messages between Scripts.
8. **Your lighthouse** combines those ideas and previews a personal signal in town.

## Inspecting and keeping work

Inspect any programmable object to discover its name, properties, source, accepted messages, state, recent deliveries and related lessons. The inspector grows with the course. Now shows active and waiting Runs. Messages connects senders and recipients. Memory shows changes. Timeline synchronises events with source and state. Resources shows Fuel, allocations and permissions. Pair the animation with an ordered text log. Use a controlled clock, debugger stops and recorded inputs for slowing, stepping, replay and eventually scrubbing. Trace entries alone do not describe every source statement. Preserve the original source and Host inputs for each recording.

Keep three work areas separate. Lesson drafts have reliable resets. A persistent Scratchpad accepts expressions and independent Scripts copied from examples. My Northhaven is the learner's personal working town. Applying a change there requires a preview and explicit action. Retain working versions, per-building restore and a pristine town. Save authored content and progress locally, separately from transient Run state. Plan versioned downloads with a manifest, sources, assets and progress. Import to a new copy after validation. Support standalone Folio export where the required Host operations exist. Projects with images or sound need a file rather than a Folio Share Link.

## Host and authoring boundaries

Target a dedicated Workshop application served alongside the docs and Folio. Share the browser TS Core, NorthTalk editor, debugging and compatible Folio Project facilities. The prototype lives beside the Astro site to exercise the route before splitting out a package. Keep execution outside the UI thread. Bound work, supervise Stop and recover from faulty edits. A Fuel Slice yields to another Pump. Exceeding the per-Run limit ends a Run. Teach the distinction with a runaway loop and a visible budget. Let learners experiment with simulated files, databases and capability grants without ambient access to the machine.

For the larger town, give buildings independent Script Groups. A town Host owns virtual time, weather and input order. Route cross-building messages explicitly and record deliveries as inputs. Separate workers where independent termination matters. Verify the cost of active buildings on mobile and suspend idle work. Folio Palettes can keep Scripts alive across Pages, but share one Project and failure boundary. Prototype the bridge before promising lossless round trips. See [Folio Play](../../tooling/creative/README.md), [supervision](../adr/0107-folio-play-runs-in-a-supervised-worker.md) and [Groups](../concepts.md#script-groups).

Author a chapter with Markdown, shared assets and one folder per lesson. A lesson combines prose, a scene definition, ordinary .talk files, optional predictions and hints, a worked solution and behaviour checks. Prefer NorthTalk Test Scripts where supported. The renderer should own the controls and accessible representations. CI should load each scene and check the starter and solution against a deterministic clock. Cache versioned materials with the app for offline use and migrate local drafts without overwriting them.

## Proposed first-release roadmap

The [prototype walkthrough](../../tooling/site/README.md#northtalk-workshop-prototype) covers the first seven lessons. The teaching goal for the first release is a learner who can design a signal, explain what happens when two messages overlap and recognise their work on the town map.

### 1. Send a signal

In lesson 4 the keeper asks for three short flashes from one click. The learner predicts the pattern, changes the repetition count and watches the beam. A controlled clock checks each flash and gap, including any later change that lights the beam again. A steady light and too few flashes get different feedback.

Lessons 3 and 4 share the [lesson format](../../tooling/site/lessons/README.md), renderer and Lighthouse scene. CI runs both starters and worked solutions, including equivalent signals written with different code.

### 2. Keep count and finish the two-click lesson

In lesson 5 the keeper’s log counts each signal twice. The learner watches the Script Variable change beside the code, steps through the addition and fixes the count. Another click retains the running total. Run starts a fresh scene and sends one click.

In lesson 6 the learner can predict when the beam will first go dark. The two clicks arrive one second apart. The inspector links each Run to its source line and remaining wait. The text log records deliveries, deadlines and each Run’s effect on the shared beam. The explanation appears after the experiment.

### 3. Bring in the boat

Give the boat its own Script in lesson 7. Let it ask for a signal and show the message moving to the lighthouse. Selecting either object should show its own source, state and message history. Verify the exchange with a repeatable input sequence. Two Scripts in the lesson scene are enough to teach this before tackling separate town buildings.

Lesson 7 currently shows the latest message above the scene and keeps a shared chronological log. Two follow-ups remain for this milestone. Show the message travelling between the objects and let the reader filter the history by the selected object.

### 4. Make the lighthouse yours

In lesson 8, let learners compose a signal, preview it on the headland and explicitly apply it to their local town. The map beacon should run their Script. Preserve the previous working version, offer restore and keep lesson resets independent. Verify that a reload preserves the signal, a broken edit leaves the town usable and the playable example opens in Folio. Explain which artwork and Host features travel with it.

### 5. Check the whole chapter before release

Run all eight starters and solutions in CI. Exercise navigation, diagnostics, Stop, recovery, keyboard use, reduced motion, mobile layouts, offline reopening and draft migration. Preserve the prototype's guide-first layout as the working default while evaluating the alternatives. Decide whether the Workshop needs a separate package once its reusable parts are clear.

Ask a first-time programmer to change the signal within five minutes, recover from a mistake and explain the second click without coaching. Ask an experienced reader to reach the overlap example directly. Use the points where either gets stuck to guide revisions. Automated checks establish runtime behaviour. These walkthroughs establish whether the course teaches it.

After the Lighthouse release, use the next building to test independent execution and messaging across town. Plan the persistent Scratchpad, full recording and replay, portable town backups and further districts against what learners actually use.
