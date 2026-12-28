// Identifier hygiene: NorthTalk reserved word conflict checks and deterministic
// collision-free renaming for body-local names and synthetic temporaries.
import { grammar } from '@northtalk/ts/lean';
import type {
  CompactDecl,
  CompactExpr,
  CompactProgram,
  CompactStmt,
} from './ast';
import { makeDiagnostic, type CompactDiagnostic } from './diagnostics';

export const NORTHTALK_RESERVED: ReadonlySet<string> = new Set(
  grammar.reserved,
);

const SUGGESTIONS: Readonly<Record<string, string>> = {
  add: 'addValue',
  delete: 'remove',
  divide: 'divideValue',
  end: 'finish',
  for: 'forEach',
  from: 'source',
  function: 'func',
  if: 'check',
  in: 'inside',
  into: 'target',
  is: 'matchesKind',
  it: 'current',
  let: 'bind',
  match: 'matchValue',
  me: 'self',
  multiply: 'multiplyValue',
  not: 'negate',
  of: 'owner',
  on: 'handle',
  or: 'either',
  pass: 'forward',
  put: 'store',
  repeat: 'loop',
  replace: 'substitute',
  return: 'result',
  send: 'dispatch',
  set: 'assign',
  subtract: 'subtractValue',
  tell: 'notify',
  the: 'item',
  then: 'next',
  throw: 'raise',
  to: 'dest',
  try: 'attempt',
  until: 'stopWhen',
  veto: 'reject',
  wait: 'pause',
  when: 'onEvent',
  where: 'guard',
  while: 'during',
};

export const suggestPublicName = (reserved: string): string =>
  SUGGESTIONS[reserved] ?? `${reserved}Value`;

const collectExprNames = (expr: CompactExpr, out: Set<string>): void => {
  switch (expr.kind) {
    case 'NameExpr':
      out.add(expr.name);
      return;
    case 'NumberExpr':
    case 'BoolExpr':
    case 'NothingExpr':
    case 'StringExpr':
      return;
    case 'TemplateExpr':
      for (const part of expr.parts) {
        if (part.kind === 'expr') {
          collectExprNames(part.expr, out);
        }
      }
      return;
    case 'ListExpr':
      for (const item of expr.elements) {
        collectExprNames(item, out);
      }
      return;
    case 'MapExpr':
      for (const entry of expr.entries) {
        out.add(entry.key);
        collectExprNames(entry.value, out);
      }
      return;
    case 'UnaryExpr':
      collectExprNames(expr.operand, out);
      return;
    case 'BinaryExpr':
      collectExprNames(expr.left, out);
      collectExprNames(expr.right, out);
      return;
    case 'IndexExpr':
      collectExprNames(expr.target, out);
      collectExprNames(expr.index, out);
      return;
    case 'MemberExpr':
      collectExprNames(expr.target, out);
      return;
    case 'CallExpr':
      collectExprNames(expr.callee, out);
      for (const arg of expr.args) {
        collectExprNames(arg, out);
      }
      return;
    case 'ParenExpr':
      collectExprNames(expr.expr, out);
  }
};

const collectStmtNames = (stmt: CompactStmt, out: Set<string>): void => {
  switch (stmt.kind) {
    case 'AssignStmt':
      out.add(stmt.target);
      collectExprNames(stmt.value, out);
      return;
    case 'SayStmt':
      collectExprNames(stmt.arg, out);
      return;
    case 'ReturnStmt':
      if (stmt.value) {
        collectExprNames(stmt.value, out);
      }
      return;
    case 'ThrowStmt':
      collectExprNames(stmt.value, out);
  }
};

/** Collects every identifier written anywhere in the program so generated names never collide. */
export const collectAllIdentifiers = (program: CompactProgram): Set<string> => {
  const names = new Set<string>();
  for (const decl of program.declarations) {
    names.add(decl.name);
    if (decl.kind === 'OnDecl' || decl.kind === 'FnDecl') {
      for (const param of decl.params) {
        names.add(param.name);
      }
      for (const stmt of decl.body) {
        collectStmtNames(stmt, names);
      }
    } else {
      collectExprNames(decl.init, names);
    }
  }
  return names;
};

/** Validates that no public declaration (`on`, `fn`, `state`, `const`) uses a NorthTalk reserved word. */
export const checkPublicNames = (
  program: CompactProgram,
  filename?: string,
): CompactDiagnostic[] => {
  const diagnostics: CompactDiagnostic[] = [];
  for (const decl of program.declarations) {
    if (decl.name === '_' || NORTHTALK_RESERVED.has(decl.name)) {
      const kindLabel =
        decl.kind === 'FnDecl'
          ? 'function'
          : decl.kind === 'OnDecl'
            ? 'handler'
            : decl.kind === 'StateDecl'
              ? 'state variable'
              : 'constant';
      const suggestion = suggestPublicName(decl.name);
      diagnostics.push(
        makeDiagnostic(
          'reserved public name',
          `public ${kindLabel} '${decl.name}' conflicts with a NorthTalk reserved word; rename it (for example '${suggestion}')`,
          decl.nameSpan,
          filename,
        ),
      );
    }
  }
  return diagnostics;
};

/** Manages deterministic collision-free local renames and synthetic temps for one body. */
export class BodyNameAllocator {
  private readonly localRenames = new Map<string, string>();
  private readonly syntheticNames: string[] = [];
  private tempCounter = 0;

  constructor(
    private readonly taken: Set<string>,
    private readonly presetRenames?: Readonly<Record<string, string>>,
  ) {}

  /**
   * Resolves a local or parameter name, renaming it when NorthTalk reserves it.
   * When `explicitBinding` is true (a declared parameter or assigned local),
   * even `it` and `me` are renamed so they do not fail Core load as reserved
   * words. Implicit references (`explicitBinding === false`) keep `it` and `me`.
   */
  resolveLocal(name: string, explicitBinding = true): string {
    const preset = this.presetRenames?.[name];
    if (preset !== undefined) {
      this.localRenames.set(name, preset);
      return preset;
    }
    if (!explicitBinding && (name === 'me' || name === 'it')) {
      return name;
    }
    if (!NORTHTALK_RESERVED.has(name) && name !== '_') {
      return name;
    }
    const existing = this.localRenames.get(name);
    if (existing) {
      return existing;
    }
    const safe = this.claimFresh(`_nt_${name}`);
    this.localRenames.set(name, safe);
    return safe;
  }

  /** Allocates a fresh temporary variable name guaranteed not to collide with any user name. */
  freshTemp(hint?: string): string {
    const base = hint
      ? `_nt_${hint}_${this.tempCounter++}`
      : `_nt_${this.tempCounter++}`;
    const name = this.claimFresh(base);
    this.syntheticNames.push(name);
    return name;
  }

  /** Map from generated local name back to authored Compact name (e.g. `_nt_add` -> `add`). */
  getGeneratedToAuthoredRenames(): Readonly<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const [authored, generated] of this.localRenames) {
      out[generated] = authored;
    }
    return out;
  }

  /** Synthetic temporary names allocated in this body. */
  getSyntheticNames(): readonly string[] {
    return this.syntheticNames;
  }

  private claimFresh(base: string): string {
    let candidate = base;
    let suffix = 1;
    while (this.taken.has(candidate) || NORTHTALK_RESERVED.has(candidate)) {
      candidate = `${base}_${suffix++}`;
    }
    this.taken.add(candidate);
    return candidate;
  }
}

/** Collects body-local names assigned or declared as parameters in a handler/function body. */
export const collectBodyLocals = (decl: CompactDecl): Set<string> => {
  const locals = new Set<string>();
  if (decl.kind !== 'OnDecl' && decl.kind !== 'FnDecl') {
    return locals;
  }
  for (const param of decl.params) {
    locals.add(param.name);
  }
  for (const stmt of decl.body) {
    if (stmt.kind === 'AssignStmt') {
      locals.add(stmt.target);
    }
  }
  return locals;
};
