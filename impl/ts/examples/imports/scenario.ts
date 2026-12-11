import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseInstant, readDisplay, type ScriptError } from '../../src/index';
import { ManualClock } from '../shared/recording';
import { createImportHost, importerSource, importSource } from './host';

/** The first import: one row for each of the Script's choices. */
export const mixedRows = `[${[
  '{name: "Ada", email: "ada@example.org", tier: "gold"}',
  '{name: "Bo", email: "bo@example.org"}',
  '{name: "Cy", email: "cy at example.org", tier: "gold"}',
  '{name: "Di", email: "di@example.org", tier: "silver"}',
  '{name: "Ada", email: "ada@example.org", tier: "gold"}',
].join(', ')}]`;

/** The second import, while the store stays down. */
export const downRows = `[${[
  '{name: "Ed", email: "ed@example.org", tier: "gold"}',
  '{name: "Flo", email: "flo@example.org", tier: "silver"}',
].join(', ')}]`;

const MS = 1000n;
const turn = () => new Promise(resolve => setTimeout(resolve, 0));

/**
 * Plays the scenario on a recording Host with a manual Clock. Each step ends
 * when the Group has settled, so every Pump lands in the same place on each
 * run.
 */
export const runScenario = async () => {
  const clock = new ManualClock(parseInstant('2026-12-11T09:00:00Z'));
  const host = createImportHost({
    drive: { clock: clock.read, setDeadline: clock.setDeadline },
    record: true,
  });
  const recorder = host.recorder!;
  const settled = async () => {
    for (let i = 0; i < 4; i++) {
      await turn();
      await host.drive.idle();
    }
  };
  const results: string[] = [];
  // The reply arrives in a later step, so nothing waits on it here.
  const send = (rows: string) => {
    host.import(readDisplay(rows)).then(
      v => results.push(v.toString()),
      error => results.push(`rejected: ${(error as ScriptError).code}`),
    );
  };
  const step = async (note: string, f: () => unknown) => {
    recorder.comment(note);
    await f();
    await settled();
  };

  await step(
    "Five rows. Ada saves. Bo has no tier, so the Script chooses useValue with tier \"standard\" and the Library saves that row instead. Cy's email has no @, so the Script chooses skip. Di's save fails `unavailable`: the Script chooses retry, and saveRow's action waits 100 ms, inside the Library.",
    () => {
      host.table.failNext(2, 'di@example.org');
      send(mixedRows);
    },
  );
  await step(
    'At the deadline the action ends and saveRow saves again. It fails again, and the Script spends its second retry. This time the action waits 200 ms.',
    () => clock.advance(100n * MS),
  );
  await step(
    'Di saves. The second Ada fails `duplicate`, so the Script chooses skip. The answer counts 3 saved, 2 skipped and the 2 retries the Script spent.',
    () => clock.advance(200n * MS),
  );
  await step(
    "Two rows while the store stays down. Ed's save fails, and the Script chooses retry with a fresh budget, as this import's Request holds its own.",
    () => {
      host.table.failNext(4);
      send(downRows);
    },
  );
  await step('The second save fails after 100 ms.', () =>
    clock.advance(100n * MS),
  );
  await step(
    'The third fails after 200 ms, and the Script spends its last retry.',
    () => clock.advance(200n * MS),
  );
  await step(
    "The fourth fails after 400 ms. The budget is spent, so the Script chooses stop: the Library's loop ends, and the import answers with nothing saved.",
    () => clock.advance(400n * MS),
  );
  recorder.comment(
    'The case ends by reading the counters and inspecting the Group.',
  );
  host.script.counters();
  host.group.inspect();
  // The Trace Case ends at inspection; Host shutdown is outside the scenario.
  const lines = [...recorder.lines];
  const saved = [...host.table.rows.keys()];
  await host.close();
  return { lines, results, saved };
};

const caseToml = `# imports-contacts: the Bun contact import Example Host
# (impl/ts/examples/imports). The Script chooses retry, skip, useValue and
# stop for failures several calls down, in the importer Library. Its
# contact table never appears here: \`save\` replays from the recorded
# answers and failures.

kind = "trace"

[versions]
language = "1.0-rc.5"
costModel = "0"

[[operations]]
capability = "contacts"
name = "save"
mode = "suspending"
args = ["any"]
result = "number"
cost = { fuel = 40 }
errors = [{ code = "duplicate", fields = [{ key = "email", shape = "text" }] }, { code = "unavailable" }]

[[libraries]]
name = "importer"
version = "1"
source = "importer.talk"

[[scripts]]
name = "import"
source = "import.talk"
grants = { contacts = { ops = ["save"] } }
`;

/** The Trace Case the scenario records: case.toml, the sources and case.trace. */
export const caseFiles = async (): Promise<Record<string, string>> => {
  const { lines } = await runScenario();
  const header = [
    '# Unblessed: the contact import Example Host (#2478); first blessing awaits human review.',
    '# imports-contacts: the Bun contact import Example Host',
    '# (impl/ts/examples/imports), recorded by `bun impl/ts/examples/imports/main.ts record`.',
    "# Its Fuel, allocation and state figures are Cost Model 0's.",
    '',
  ];
  return {
    'case.toml': caseToml,
    'case.trace': [...header, ...lines].join('\n') + '\n',
    'import.talk': importSource,
    'importer.talk': importerSource,
  };
};

export const record = async (dir: string) => {
  mkdirSync(dir, { recursive: true });
  for (const [file, content] of Object.entries(await caseFiles())) {
    writeFileSync(join(dir, file), content);
  }
};
