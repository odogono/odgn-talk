import { readFileSync } from 'node:fs';
import {
  newDrivenGroup,
  type AutoDriveOptions,
  type Drive,
} from '../../src/driver';
import {
  createCore,
  defineCapability,
  exportManifest,
  num,
  operationDeclarations,
  record,
  ScriptError,
  shape,
  text,
  type Group,
  type Script,
  type Value,
} from '../../src/index';
import { Recorder } from '../shared/recording';

const source = (file: string) =>
  readFileSync(new URL(file, import.meta.url), 'utf8');

export const importSource = source('import.talk');
export const importerSource = source('importer.talk');

/**
 * The contact table `contacts.save` writes to, keyed by email. A test or
 * scenario makes it unavailable for a number of saves with `failNext`.
 */
export class ContactTable {
  readonly rows = new Map<string, Value>();
  private outages = 0;
  private outageEmail: string | undefined;

  /** The next `count` saves, or saves of `email` only, fail `unavailable`. */
  failNext(count: number, email?: string) {
    this.outages = count;
    this.outageEmail = email;
  }

  /** Resolves with the table's size, as a store answering later would. */
  async save(row: Value): Promise<number> {
    await Promise.resolve();
    const email = row.get('email')?.asText() ?? '';
    if (
      this.outages > 0 &&
      (this.outageEmail === undefined || this.outageEmail === email)
    ) {
      this.outages--;
      throw new ScriptError('unavailable', 'the contact store is down');
    }
    if (this.rows.has(email)) {
      throw new ScriptError(
        'duplicate',
        `${email} is already saved`,
        record({ email: text(email) }),
      );
    }
    this.rows.set(email, row);
    return this.rows.size;
  }
}

// Defined once per process. The Host function reads the table from the
// Grant's binding.
const contacts = defineCapability<ContactTable>()('contacts', {
  save: {
    mode: 'suspending',
    args: [shape.any],
    result: shape.number,
    errors: [
      { code: 'duplicate', fields: { email: shape.text } },
      { code: 'unavailable' },
    ],
    cost: { fuel: 40 },
    // Promise sugar: the Core answers the call when the Promise resolves,
    // and fails it with the thrown ScriptError when it rejects.
    run: async (call, row) => num(await call.binding.save(row)),
  },
});

/** The Library compiled against the Operation it asks for. */
export const importer = () =>
  createCore().compileLibrary(
    { name: 'importer', version: '1', source: importerSource },
    [],
    operationDeclarations([contacts]),
  );

/** This Host's Host Manifest, for editor tooling. */
export const hostManifest = (): string =>
  exportManifest({
    kind: 'imports',
    version: '1',
    grants: { contacts: contacts.grant('all', new ContactTable()) },
    messages: [{ name: 'import', args: [shape.listOf(shape.any)] }],
  });

export type ImportHostOptions = {
  drive?: Omit<AutoDriveOptions, 'onPump'>;
  /** Keeps the Trace. */
  record?: boolean;
  table?: ContactTable;
};

export type ImportHost = {
  close(): Promise<void>;
  readonly drive: Drive;
  readonly group: Group;
  /** Sends `import rows` as a Request and resolves with its answer. */
  import(rows: Value): Promise<Value>;
  readonly recorder?: Recorder;
  readonly script: Script;
  readonly table: ContactTable;
};

export const createImportHost = (o: ImportHostOptions = {}): ImportHost => {
  const table = o.table ?? new ContactTable();
  const recorder = o.record ? new Recorder() : undefined;
  const { group, drive } = newDrivenGroup(createCore(), {
    ...o.drive,
    name: 'imports',
    trace: recorder?.trace,
  });
  group.addLibrary(importer());
  const script = group.load({
    name: 'import',
    source: importSource,
    grants: { contacts: contacts.grant('all', table) },
  });
  let closing: Promise<void> | undefined;
  return {
    drive,
    group,
    recorder,
    script,
    table,
    import: rows => script.request({ name: 'import', args: [rows] }).result,
    close: () => (closing ??= drive.close('Import Host shutdown')),
  };
};
