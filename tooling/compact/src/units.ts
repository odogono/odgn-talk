// Unit recognition and validation matching Spec chapter 1 (spec/data/units.toml).
import { units } from '@northtalk/ts/lean';

type UnitInfo = {
  readonly calendar: boolean;
  readonly kind: string;
  readonly musical: boolean;
  readonly name: string;
};

const MUSICAL_KINDS = new Set(['bar', 'beat']);

const unitTable = new Map<string, UnitInfo>();
for (const entry of units) {
  const info: UnitInfo = {
    name: entry.name,
    kind: entry.kind,
    calendar: entry.calendar,
    musical: MUSICAL_KINDS.has(entry.kind),
  };
  unitTable.set(entry.name, info);
  if ('plural' in entry && typeof entry.plural === 'string') {
    unitTable.set(entry.plural, info);
  }
}

export const isKnownUnitWord = (word: string): boolean => unitTable.has(word);

export const UNIT_SHAPE =
  /^(?:1\/)?[A-Za-z]+(?:\^[+-]?\d*)?(?:[*/][A-Za-z]+(?:\^[+-]?\d*)?)*(?!\w)/;

/**
 * Checks whether a Unit-shaped token is a valid simple or compound Unit per
 * Spec chapter 1. Returns null when valid, or an error description when invalid.
 */
export const validateUnitSpelling = (raw: string): string | null => {
  const body = raw.startsWith('1/') ? raw.slice(2) : raw;
  let sign = raw.startsWith('1/') ? -1 : 1;
  let slashes = sign < 0 ? 1 : 0;
  const parts = body.split(/([*/])/);
  const seenKind = new Map<string, string>();
  let calendarCompound = false;
  let musicalCompound = false;

  for (let i = 0; i < parts.length; i += 2) {
    if (parts[i - 1] === '/') {
      sign = -1;
      slashes++;
    }
    const piece = parts[i] ?? '';
    const caret = piece.indexOf('^');
    const name = caret < 0 ? piece : piece.slice(0, caret);
    const power = caret < 0 ? undefined : piece.slice(caret + 1);
    const info = unitTable.get(name);
    if (!info) {
      return `\`${name}\` is not a Unit`;
    }
    if (power !== undefined && !/^[1-9]\d*$/.test(power)) {
      return 'an exponent must be a positive integer';
    }
    const prev = seenKind.get(info.kind);
    if (prev && prev !== info.name) {
      return `\`${prev}\` and \`${info.name}\` are two Units of the Unit Kind ${info.kind}`;
    }
    seenKind.set(info.kind, info.name);
    const compound = parts.length > 1 || power !== undefined || sign < 0;
    if (info.calendar && compound) {
      calendarCompound = true;
    }
    if (info.musical && compound) {
      musicalCompound = true;
    }
  }
  if (slashes > 1) {
    return 'a Compound Unit has at most one `/`';
  }
  if (calendarCompound) {
    return "a Calendar Unit can't be part of a Compound Unit";
  }
  if (musicalCompound) {
    return "a Musical Unit can't be part of a Compound Unit";
  }
  return null;
};
