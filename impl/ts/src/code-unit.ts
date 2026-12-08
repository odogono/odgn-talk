// Chapter 8's code unit, and its canonical disassembly.
import { instructions } from './generated/machine';
import { textDisplay } from './canonical';
import type { PatternElement } from './view';

export type Operand = number | string;
export type Instruction = {
  col: number;
  line: number;
  op: string;
  /** `op`'s index in the instruction table. The machine dispatches on it. */
  opcode: number;
  operands: Operand[];
  /** The Cost Model rate it charges, from `rateOf`, or -1 if none. */
  rate: number;
};
export type BodyKind =
  'init' | 'function' | 'handler' | 'fallback' | 'lambda' | 'event';
export type Body = {
  /** First body instruction after successful Handler dispatch. */
  acceptedAt?: number;
  captures: number;
  /** The slot of the first capture, for a Lambda or an event test. */
  captureStart: number;
  clause: number | null;
  deciding?: boolean;
  /**
   * For a function, each parameter with both a default and a Parameter Shape
   * (ADR 0192), checked against its evaluated default at load.
   */
  defaultChecks?: {
    col: number;
    defaultDef: number;
    definition?: number;
    kind?: string;
    line: number;
  }[];
  /** For a function, each parameter's default definition, or null. */
  defaults: (number | null)[];
  /** A top-level function's or Handler Clause's Declaration Documentation. */
  doc?: string;
  /** Local slot bound by an error Handler’s `during` suffix. */
  duringSlot?: number;
  /** One past the body's last instruction. */
  end: number;
  index: number;
  kind: BodyKind;
  /** The name of each local slot: a name, or a temp's `(slot)`. */
  locals: string[];
  maySuspend: boolean;
  name: string;
  /** Each parameter's name, or `…` for a pattern. */
  params: string[];
  policy?: 'queued' | 'dropping' | 'replacing';
  start: number;
  /**
   * For a Handler Clause, where its dispatch tests start, so a failure can be
   * explained in the Trace (ADR 0172): each Clause Shape's first instruction,
   * its argument and Shape, then the Guard's. Tooling-only, never saved.
   */
  tests?: {
    guardAt: number;
    shapes: { arg: number; at: number; definition?: number; kind?: string }[];
  };
};
/** The argument counts a function body accepts: `wrong arity` and `functionArity` read the same range. */
export const arityOf = (body: Body): { max: number; min: number } =>
  body.kind === 'lambda'
    ? { min: body.params.length, max: body.params.length }
    : {
        min: body.defaults.filter(d => d === null || d === undefined).length,
        max: body.params.length,
      };
/** Introspection metadata outlives a Function Value's executable body. */
export type FunctionHead = { max: number; min: number; name: string | null };
export const functionHead = (code: unknown): FunctionHead | null => {
  const c = code as { body?: Body; head?: FunctionHead } | null;
  if (c?.head) {
    return c.head;
  }
  const body = c?.body;
  return body
    ? { ...arityOf(body), name: body.kind === 'lambda' ? null : body.name }
    : null;
};

export type UnwindEntry = {
  depth: number;
  /** One past the range's last instruction. */
  end: number;
  kind: 'catch' | 'finally' | 'guard' | 'offer';
  start: number;
  target: number;
};
export type OfferEntry = {
  body: number;
  depth: number;
  end: number;
  offers: { binds: number[]; name: string; target: number }[];
};
export type EventBranch =
  | {
      binds: number[];
      body: number | null;
      captures: number;
      from: boolean;
      kind: 'when';
      message: string;
    }
  | { kind: 'after' };
export type EventEntry = { branches: EventBranch[]; timeout: boolean };
export type CodeUnit = {
  bodies: Body[];
  code: Instruction[];
  /** Each constant's display form, in pool order. */
  constants: string[];
  definitions: string[];
  events: EventEntry[];
  kind: 'script' | 'library';
  name: string;
  objects: string[];
  offers?: OfferEntry[];
  /**
   * The elements of each Text Pattern constant, by its pool index, for the
   * machine that runs the unit; a template's splices stay in place.
   */
  patterns: Map<number, readonly PatternElement[]>;
  unwind: UnwindEntry[];
  variables: string[];
};

type Spec = (typeof instructions)[number];
export const instructionSpec = new Map<string, Spec>(
  instructions.map(spec => [spec.name, spec]),
);
export const opcodes = new Map<string, number>(
  instructions.map((spec, i) => [spec.name, i]),
);

/** The operand kinds an instruction has, its optional `fold` only when present. */
export const operandKinds = (ins: Instruction): readonly string[] => {
  const spec = instructionSpec.get(ins.op);
  if (!spec) {
    throw new Error(`\`${ins.op}\` isn't an instruction`);
  }
  const all = spec.operands.map(kind => kind.replace(/\?$/, ''));
  if (ins.operands.length === all.length) {
    return all;
  }
  const required = spec.operands.filter(kind => !kind.endsWith('?'));
  if (ins.operands.length !== required.length) {
    throw new Error(`\`${ins.op}\` has ${ins.operands.length} operands`);
  }
  return required;
};

const pad = (n: number) => String(n).padStart(4, '0');

/** Chapter 8's canonical disassembly: LF line ends, ending with one. */
export const disassemble = (unit: CodeUnit): string => {
  const out = [`unit ${unit.name} ${unit.kind}`];
  const section = (
    heading: string,
    rows: readonly string[],
    numbered = true,
  ) => {
    if (rows.length) {
      out.push(
        heading,
        ...rows.map((row, i) => (numbered ? `  ${i} ${row}` : `  ${row}`)),
      );
    }
  };
  section('constants', unit.constants);
  section('definitions', unit.definitions);
  section('variables', unit.variables);
  section('objects', unit.objects);
  out.push('bodies');
  for (const body of unit.bodies) {
    const params = body.params.map((param, i) => {
      const definition = body.defaults[i];
      return definition === null || definition === undefined
        ? param
        : `${param} = ${definition}`;
    });
    out.push(
      [
        `  ${body.index} ${body.kind} ${body.name}`,
        ...(body.clause === null ? [] : [`clause ${body.clause}`]),
        `(${params.join(', ')})`,
        ...(body.captures ? [`captures ${body.captures}`] : []),
        `locals ${body.locals.length}`,
        ...(body.maySuspend ? ['may suspend'] : []),
        `${pad(body.start)}..${pad(body.end - 1)}`,
      ].join(' '),
    );
  }
  out.push('code');
  let b = 0;
  unit.code.forEach((ins, pc) => {
    while (unit.bodies[b]!.end <= pc) {
      b++;
    }
    const body = unit.bodies[b]!;
    const kinds = operandKinds(ins);
    const notes: string[] = [];
    const shown = ins.operands.map((operand, i) => {
      switch (kinds[i]) {
        case 'label':
          return pad(operand as number);
        case 'key':
          return textDisplay(operand as string);
        case 'definition':
          return unit.definitions[operand as number]!;
        case 'object':
          return unit.objects[operand as number]!;
        case 'constant':
          notes.push(unit.constants[operand as number]!);
          break;
        case 'local':
          notes.push(body.locals[operand as number]!);
          break;
        case 'variable':
          notes.push(unit.variables[operand as number]!);
          break;
        case 'body':
          notes.push(unit.bodies[operand as number]!.name);
          break;
      }
      return String(operand);
    });
    const text = [ins.op, ...shown].join(' ');
    out.push(
      `  ${pad(pc)} ${ins.line}:${ins.col} ${text}${notes.length ? ` ; ${notes.join(', ')}` : ''}`,
    );
  });
  section(
    'unwind',
    unit.unwind.map(
      entry =>
        `${pad(entry.start)}..${pad(entry.end - 1)} ${entry.kind} -> ${entry.kind === 'offer' ? `entry ${entry.target}` : pad(entry.target)} depth ${entry.depth}`,
    ),
    false,
  );
  if (unit.offers?.length) {
    out.push('offers');
    unit.offers.forEach((entry, i) => {
      out.push(
        `  ${i} body ${entry.body} depth ${entry.depth} end ${pad(entry.end)}`,
      );
      for (const offer of entry.offers) {
        out.push(
          `    offer ${offer.name} -> ${pad(offer.target)} binds [${offer.binds.join(', ')}]`,
        );
      }
    });
  }
  section(
    'events',
    unit.events.map(entry =>
      [
        ...entry.branches.map(branch =>
          branch.kind === 'after'
            ? 'after'
            : [
                `when ${branch.message}`,
                ...(branch.from ? ['from'] : []),
                ...(branch.body === null ? [] : [`body ${branch.body}`]),
                ...(branch.captures ? [`captures ${branch.captures}`] : []),
                ...(branch.binds.length
                  ? [`binds ${branch.binds.join(', ')}`]
                  : []),
              ].join(' '),
        ),
        ...(entry.timeout ? ['or'] : []),
      ].join('; '),
    ),
  );
  return `${out.join('\n')}\n`;
};
