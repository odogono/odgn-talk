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

export type ResolvedOperation =
  | {
      readonly ok: true;
      readonly operation: CompactManifestOperation;
      readonly source: 'manifest' | 'standard';
    }
  | {
      readonly message: string;
      readonly ok: false;
    };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const op = (
  name: string,
  mode: CompactManifestOperation['mode'],
  ask?: 'for',
): readonly [string, CompactManifestOperation] => [
  name,
  {
    name,
    mode,
    command: false,
    ...(ask === 'for' ? { ask: 'for' } : {}),
  },
];

/**
 * Default Standard Capability Operation declarations from `spec/data/stdlib.toml`
 * (chapter 7, ADR 0185). Used when no Host Manifest overrides a Grant name;
 * Grant enforcement remains with the Core at load time.
 */
export const STANDARD_GRANTS: ReadonlyMap<
  string,
  ReadonlyMap<string, CompactManifestOperation>
> = new Map([
  ['clock', new Map([op('now', 'immediate', 'for')])],
  [
    'calendar',
    new Map([
      op('today', 'immediate', 'for'),
      op('now', 'immediate', 'for'),
      op('toCivil', 'immediate'),
      op('toInstant', 'immediate'),
      op('offset', 'immediate', 'for'),
      op('zone', 'immediate', 'for'),
    ]),
  ],
  [
    'locale',
    new Map([
      op('compare', 'immediate'),
      op('rank', 'immediate'),
      op('upper', 'immediate'),
      op('lower', 'immediate'),
      op('numberSymbols', 'immediate', 'for'),
      op('monthNames', 'immediate', 'for'),
      op('dayNames', 'immediate', 'for'),
      op('tag', 'immediate', 'for'),
    ]),
  ],
  [
    'timer',
    new Map([
      op('schedule', 'fire-and-forget'),
      op('cancel', 'fire-and-forget'),
    ]),
  ],
  [
    'console',
    new Map([op('write', 'fire-and-forget'), op('read', 'suspending')]),
  ],
  [
    'store',
    new Map([
      op('get', 'immediate'),
      op('set', 'immediate'),
      op('delete', 'immediate'),
      op('keys', 'immediate', 'for'),
      op('increment', 'immediate'),
      op('swap', 'immediate'),
      op('watch', 'immediate'),
      op('unwatch', 'immediate'),
    ]),
  ],
  [
    'sqlite',
    new Map([
      op('query', 'immediate'),
      op('change', 'immediate'),
      op('begin', 'immediate'),
      op('commit', 'immediate'),
      op('rollback', 'immediate'),
    ]),
  ],
  [
    'user',
    new Map([
      op('confirm', 'suspending'),
      op('choose', 'suspending'),
      op('enter', 'suspending'),
      op('notify', 'fire-and-forget'),
    ]),
  ],
  [
    'http',
    new Map([
      op('serve', 'suspending'),
      op('unserve', 'immediate'),
      op('respond', 'immediate'),
      op('fetch', 'suspending'),
    ]),
  ],
  [
    'peer',
    new Map([
      op('expose', 'suspending'),
      op('unexpose', 'immediate'),
      op('reach', 'suspending'),
      op('post', 'fire-and-forget'),
      op('call', 'suspending'),
      op('caller', 'immediate', 'for'),
    ]),
  ],
]);

/**
 * Resolves a Capability Operation declaration for `grant.op`.
 *
 * Conflict / precedence rules:
 * - If `manifest` declares `grant`, the manifest's Operation table for `grant`
 *   is authoritative and completely shadows any same-named Standard Capability
 *   (operations are never merged across manifest and standard tables).
 * - If `manifest` does not declare `grant` (or no manifest was supplied),
 *   falls back to `STANDARD_GRANTS`.
 * - Missing Grants or missing Operations return `{ ok: false, message }` so
 *   the transpiler reports `unknown operation` at the authored Operation token.
 *   Actual Grant possession is never checked here; the Core enforces Grants at load.
 */
export const resolveOperation = (
  grantName: string,
  operationName: string,
  manifest?: CompactManifest,
): ResolvedOperation => {
  const manifestGrant = manifest?.grants.get(grantName);
  if (manifestGrant !== undefined) {
    const found = manifestGrant.get(operationName);
    if (found) {
      return { ok: true, operation: found, source: 'manifest' };
    }
    return {
      ok: false,
      message: `grant '${grantName}' in the Host manifest declares no operation '${operationName}'`,
    };
  }
  const standardGrant = STANDARD_GRANTS.get(grantName);
  if (standardGrant !== undefined) {
    const found = standardGrant.get(operationName);
    if (found) {
      return { ok: true, operation: found, source: 'standard' };
    }
    return {
      ok: false,
      message: `standard capability '${grantName}' declares no operation '${operationName}'`,
    };
  }
  return {
    ok: false,
    message: manifest
      ? `no operation declaration for '${grantName}.${operationName}' in Host manifest or standard capabilities`
      : `no operation declaration for '${grantName}.${operationName}'; supply a Host manifest declaring '${grantName}'`,
  };
};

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
      const opName = opEntry['name'];
      if (ops.has(opName)) {
        return {
          ok: false,
          message: `Duplicate operation '${grantName}.${opName}' in Host manifest`,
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
          message: `Invalid mode on operation '${grantName}.${opName}'`,
        };
      }
      const ask = opEntry['ask'];
      if (ask !== undefined && ask !== 'for') {
        return {
          ok: false,
          message: `Invalid ask word on operation '${grantName}.${opName}'`,
        };
      }
      if (ask === 'for' && mode === 'fire-and-forget') {
        return {
          ok: false,
          message: `Fire-and-forget operation '${grantName}.${opName}' cannot declare ask: "for"`,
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
            message: `Invalid labels on operation '${grantName}.${opName}'`,
          };
        }
        labels = labelsRaw as string[];
      }
      ops.set(opName, {
        name: opName,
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
