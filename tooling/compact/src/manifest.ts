// Browser-safe Host Manifest metadata for Compact translation (chapter 9).
// Parses declaration metadata only; never instantiates Capabilities or runs code.
import { coreVersions } from '@northtalk/ts/lean';

export type CompactManifestOperation = {
  readonly ask?: 'for';
  readonly command: boolean;
  readonly labels?: readonly string[];
  readonly mode: 'immediate' | 'suspending' | 'fire-and-forget';
  readonly name: string;
};

export type CompactManifest = {
  readonly grants: ReadonlyMap<
    string,
    ReadonlyMap<string, CompactManifestOperation>
  >;
  readonly kind: string;
  readonly language: string;
  readonly libraries: readonly string[];
  readonly objects: readonly string[];
  readonly version: string;
};

export type ManifestParseResult =
  | { readonly manifest: CompactManifest; readonly ok: true }
  | { readonly message: string; readonly ok: false };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Default Standard Capability declarations known without an explicit manifest. */
export const STANDARD_GRANTS: ReadonlyMap<
  string,
  ReadonlyMap<string, CompactManifestOperation>
> = new Map([
  [
    'console',
    new Map<string, CompactManifestOperation>([
      ['write', { name: 'write', mode: 'fire-and-forget', command: false }],
      ['read', { name: 'read', mode: 'suspending', command: false }],
    ]),
  ],
  [
    'clock',
    new Map<string, CompactManifestOperation>([
      ['now', { name: 'now', mode: 'immediate', ask: 'for', command: false }],
    ]),
  ],
  [
    'timer',
    new Map<string, CompactManifestOperation>([
      [
        'schedule',
        { name: 'schedule', mode: 'fire-and-forget', command: false },
      ],
      ['cancel', { name: 'cancel', mode: 'fire-and-forget', command: false }],
    ]),
  ],
]);

/** Validates and parses a Host Manifest JSON string or decoded object. */
export const parseCompactManifest = (input: unknown): ManifestParseResult => {
  let raw: unknown = input;
  if (typeof input === 'string') {
    try {
      raw = JSON.parse(input);
    } catch {
      return { ok: false, message: 'Host manifest is not valid JSON' };
    }
  }
  if (!isRecord(raw)) {
    return { ok: false, message: 'Host manifest must be a JSON object' };
  }
  if (typeof raw['kind'] !== 'string' || typeof raw['version'] !== 'string') {
    return {
      ok: false,
      message: 'Host manifest must include string kind and version',
    };
  }
  if (raw['language'] !== coreVersions.language) {
    return {
      ok: false,
      message: `Host manifest language must be ${coreVersions.language}`,
    };
  }
  if (!Array.isArray(raw['grants'])) {
    return { ok: false, message: 'Host manifest must include a grants array' };
  }
  const grants = new Map<string, Map<string, CompactManifestOperation>>();
  for (const grantEntry of raw['grants']) {
    if (!isRecord(grantEntry) || typeof grantEntry['name'] !== 'string') {
      return { ok: false, message: 'Invalid grant entry in Host manifest' };
    }
    const grantName = grantEntry['name'];
    if (grants.has(grantName)) {
      return {
        ok: false,
        message: `Duplicate grant '${grantName}' in Host manifest`,
      };
    }
    if (!Array.isArray(grantEntry['operations'])) {
      return {
        ok: false,
        message: `Grant '${grantName}' must include an operations array`,
      };
    }
    const ops = new Map<string, CompactManifestOperation>();
    for (const opEntry of grantEntry['operations']) {
      if (!isRecord(opEntry) || typeof opEntry['name'] !== 'string') {
        return {
          ok: false,
          message: `Invalid operation entry in grant '${grantName}'`,
        };
      }
      const mode = opEntry['mode'];
      if (
        mode !== 'immediate' &&
        mode !== 'suspending' &&
        mode !== 'fire-and-forget'
      ) {
        return {
          ok: false,
          message: `Invalid mode on operation '${grantName}.${opEntry['name']}'`,
        };
      }
      const ask = opEntry['ask'];
      if (ask !== undefined && ask !== 'for') {
        return {
          ok: false,
          message: `Invalid ask word on operation '${grantName}.${opEntry['name']}'`,
        };
      }
      const labelsRaw = opEntry['labels'];
      let labels: string[] | undefined;
      if (labelsRaw !== undefined) {
        if (
          !Array.isArray(labelsRaw) ||
          labelsRaw.some(item => typeof item !== 'string')
        ) {
          return {
            ok: false,
            message: `Invalid labels on operation '${grantName}.${opEntry['name']}'`,
          };
        }
        labels = labelsRaw as string[];
      }
      ops.set(opEntry['name'], {
        name: opEntry['name'],
        mode,
        command: opEntry['command'] === true,
        ...(ask === 'for' ? { ask: 'for' } : {}),
        ...(labels && labels.length > 0 ? { labels } : {}),
      });
    }
    grants.set(grantName, ops);
  }
  const libraries: string[] = [];
  if (raw['libraries'] !== undefined) {
    if (!Array.isArray(raw['libraries'])) {
      return { ok: false, message: 'Host manifest libraries must be an array' };
    }
    for (const lib of raw['libraries']) {
      if (!isRecord(lib) || typeof lib['name'] !== 'string') {
        return { ok: false, message: 'Invalid library entry in Host manifest' };
      }
      libraries.push(lib['name']);
    }
  }
  const objects: string[] = [];
  if (raw['objects'] !== undefined) {
    if (!Array.isArray(raw['objects'])) {
      return { ok: false, message: 'Host manifest objects must be an array' };
    }
    for (const obj of raw['objects']) {
      if (!isRecord(obj) || typeof obj['name'] !== 'string') {
        return { ok: false, message: 'Invalid object entry in Host manifest' };
      }
      objects.push(obj['name']);
    }
  }
  return {
    ok: true,
    manifest: {
      kind: raw['kind'],
      version: raw['version'],
      language: raw['language'] as string,
      grants,
      libraries,
      objects,
    },
  };
};
