// Identifier hygiene: NorthTalk reserved word conflict checks and deterministic
// collision-free renaming for body-local names and synthetic temporaries.
import { grammar } from '@northtalk/ts/lean';
import type {
  AssignTarget,
  CallArg,
  CompactExpr,
  CompactPattern,
  CompactProgram,
  CompactStmt,
  ForBinding,
  OnParamNode,
  ParamNode,
} from './ast';
import { makeDiagnostic, type CompactDiagnostic } from './diagnostics';

export const NORTHTALK_RESERVED: ReadonlySet<string> = new Set(
  grammar.reserved,
);

const LABEL_RESERVED: ReadonlySet<string> = new Set(grammar.labels.reserved);
const LABEL_EXCLUDED: ReadonlySet<string> = new Set(grammar.labels.excluded);
// Infix word operators that NorthTalk's expression parser consumes after a
// preceding argument instead of ending the argument at a label.
const LABEL_OPERATOR_WORDS: ReadonlySet<string> = new Set([
  'contains',
  'div',
  'matches',
  'mod',
]);

/** Returns true when `word` is a valid NorthTalk Argument Label (ADR 0055/0190). */
export const isValidArgumentLabel = (word: string): boolean =>
  (!NORTHTALK_RESERVED.has(word) || LABEL_RESERVED.has(word)) &&
  !LABEL_EXCLUDED.has(word) &&
  !LABEL_OPERATOR_WORDS.has(word);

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

const collectTargetNames = (target: AssignTarget, out: Set<string>): void => {
  out.add(target.root);
  for (const step of target.steps) {
    if (step.kind === 'IndexStep') {
      collectExprNames(step.index, out);
    }
  }
};

const collectCallArgsNames = (
  args: readonly CallArg[],
  out: Set<string>,
): void => {
  for (const arg of args) {
    collectExprNames(arg.expr, out);
  }
};

const collectForBindingNames = (
  binding: ForBinding,
  out: Set<string>,
): void => {
  if (binding.kind === 'IdentBinding') {
    out.add(binding.name);
    return;
  }
  for (const field of binding.fields) {
    out.add(field.key);
    out.add(field.binding);
  }
};

export const collectPatternBindings = (
  pattern: CompactPattern,
  out: Set<string>,
): void => {
  switch (pattern.kind) {
    case 'WildcardPattern':
    case 'LiteralPattern':
    case 'PinPattern':
      return;
    case 'IdentPattern':
      out.add(pattern.name);
      return;
    case 'ListPattern':
      for (const item of pattern.items) {
        if (item.kind === 'RestItem') {
          if (item.binding) {
            out.add(item.binding);
          }
        } else {
          collectPatternBindings(item.pattern, out);
        }
      }
      return;
    case 'MapPattern':
      for (const entry of pattern.entries) {
        collectPatternBindings(entry.pattern, out);
      }
      return;
    case 'AliasPattern':
      out.add(pattern.alias);
      collectPatternBindings(pattern.pattern, out);
  }
};

const collectPatternNames = (
  pattern: CompactPattern,
  out: Set<string>,
): void => {
  switch (pattern.kind) {
    case 'WildcardPattern':
    case 'LiteralPattern':
      return;
    case 'IdentPattern':
    case 'PinPattern':
      out.add(pattern.name);
      return;
    case 'ListPattern':
      for (const item of pattern.items) {
        if (item.kind === 'RestItem') {
          if (item.binding) {
            out.add(item.binding);
          }
        } else {
          collectPatternNames(item.pattern, out);
        }
      }
      return;
    case 'MapPattern':
      for (const entry of pattern.entries) {
        out.add(entry.key);
        collectPatternNames(entry.pattern, out);
      }
      return;
    case 'AliasPattern':
      out.add(pattern.alias);
      collectPatternNames(pattern.pattern, out);
  }
};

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
        collectExprNames(item.expr, out);
      }
      return;
    case 'MapExpr':
      for (const entry of expr.entries) {
        if (entry.kind === 'spread') {
          collectExprNames(entry.expr, out);
        } else {
          out.add(entry.key);
          collectExprNames(entry.value, out);
        }
      }
      return;
    case 'UnaryExpr':
      collectExprNames(expr.operand, out);
      return;
    case 'BinaryExpr':
      collectExprNames(expr.left, out);
      collectExprNames(expr.right, out);
      return;
    case 'IsExpr':
      collectExprNames(expr.expr, out);
      return;
    case 'AskExpr':
      out.add(expr.grant);
      collectCallArgsNames(expr.args, out);
      return;
    case 'RangeExpr':
      collectExprNames(expr.start, out);
      collectExprNames(expr.end, out);
      return;
    case 'TernaryExpr':
      collectExprNames(expr.cond, out);
      collectExprNames(expr.thenExpr, out);
      collectExprNames(expr.elseExpr, out);
      return;
    case 'LambdaExpr':
      for (const param of expr.params) {
        out.add(param.name);
        if (param.default) {
          collectExprNames(param.default, out);
        }
      }
      if (expr.body.kind === 'expr') {
        collectExprNames(expr.body.expr, out);
      } else {
        for (const stmt of expr.body.stmts) {
          collectStmtNames(stmt, out);
        }
      }
      return;
    case 'IndexExpr':
      collectExprNames(expr.target, out);
      collectExprNames(expr.index, out);
      return;
    case 'SliceExpr':
      collectExprNames(expr.target, out);
      if (expr.start) {
        collectExprNames(expr.start, out);
      }
      if (expr.end) {
        collectExprNames(expr.end, out);
      }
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
      collectTargetNames(stmt.target, out);
      collectExprNames(stmt.value, out);
      return;
    case 'SetStmt':
      collectTargetNames(stmt.target, out);
      collectExprNames(stmt.value, out);
      return;
    case 'CommandCallStmt':
      out.add(stmt.name);
      if (stmt.resultTarget) {
        out.add(stmt.resultTarget.name);
      }
      collectCallArgsNames(stmt.args, out);
      return;
    case 'SendStmt':
      collectExprNames(stmt.receiver, out);
      if (stmt.resultTarget) {
        out.add(stmt.resultTarget.name);
      }
      collectCallArgsNames(stmt.args, out);
      return;
    case 'AskStmt':
      out.add(stmt.grant);
      if (stmt.resultTarget) {
        out.add(stmt.resultTarget.name);
      }
      collectCallArgsNames(stmt.args, out);
      return;
    case 'TellStmt':
      out.add(stmt.grant);
      collectCallArgsNames(stmt.args, out);
      return;
    case 'WaitStmt':
      collectExprNames(stmt.duration, out);
      return;
    case 'AppendStmt':
    case 'PrependStmt':
      collectExprNames(stmt.value, out);
      collectTargetNames(stmt.target, out);
      return;
    case 'DeleteStmt':
      collectTargetNames(stmt.target, out);
      return;
    case 'IfStmt':
      for (const branch of stmt.branches) {
        collectExprNames(branch.cond, out);
        for (const inner of branch.body) {
          collectStmtNames(inner, out);
        }
      }
      if (stmt.elseBody) {
        for (const inner of stmt.elseBody) {
          collectStmtNames(inner, out);
        }
      }
      return;
    case 'ForStmt':
      if (stmt.indexBinding) {
        out.add(stmt.indexBinding.name);
      }
      collectForBindingNames(stmt.binding, out);
      collectExprNames(stmt.iterable, out);
      if (stmt.step) {
        collectExprNames(stmt.step, out);
      }
      if (stmt.counting) {
        out.add(stmt.counting.name);
      }
      for (const inner of stmt.body) {
        collectStmtNames(inner, out);
      }
      return;
    case 'WhileStmt':
    case 'UntilStmt':
      collectExprNames(stmt.cond, out);
      if (stmt.counting) {
        out.add(stmt.counting.name);
      }
      for (const inner of stmt.body) {
        collectStmtNames(inner, out);
      }
      return;
    case 'RepeatStmt':
      collectExprNames(stmt.count, out);
      if (stmt.counting) {
        out.add(stmt.counting.name);
      }
      for (const inner of stmt.body) {
        collectStmtNames(inner, out);
      }
      return;
    case 'LoopStmt':
      if (stmt.counting) {
        out.add(stmt.counting.name);
      }
      for (const inner of stmt.body) {
        collectStmtNames(inner, out);
      }
      return;
    case 'BreakStmt':
    case 'ContinueStmt':
      return;
    case 'CallStmt':
      collectExprNames(stmt.call, out);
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
    if (decl.kind === 'UseDecl') {
      names.add(decl.from);
      for (const item of decl.items) {
        names.add(item.name);
        if (item.alias) {
          names.add(item.alias);
        }
      }
      continue;
    }
    names.add(decl.name);
    if (decl.kind === 'FnDecl') {
      for (const param of decl.params) {
        names.add(param.name);
        if (param.default) {
          collectExprNames(param.default, names);
        }
      }
      for (const stmt of decl.body) {
        collectStmtNames(stmt, names);
      }
    } else if (decl.kind === 'OnDecl') {
      for (const param of decl.params) {
        collectPatternNames(param.pattern, names);
      }
      if (decl.guard) {
        collectExprNames(decl.guard, names);
      }
      for (const stmt of decl.body) {
        collectStmtNames(stmt, names);
      }
    } else if (decl.kind === 'StateDecl' || decl.kind === 'ConstDecl') {
      if (decl.init) {
        collectExprNames(decl.init, names);
      }
    }
  }
  return names;
};

/** Validates that no public declaration (`on`, `fn`, `state`, `const`, `shape`) uses a NorthTalk reserved word. */
export const checkPublicNames = (
  program: CompactProgram,
  filename?: string,
): CompactDiagnostic[] => {
  const diagnostics: CompactDiagnostic[] = [];
  for (const decl of program.declarations) {
    if (decl.kind === 'UseDecl') {
      for (const item of decl.items) {
        if (
          item.alias &&
          (item.alias === '_' || NORTHTALK_RESERVED.has(item.alias))
        ) {
          const suggestion = suggestPublicName(item.alias);
          diagnostics.push(
            makeDiagnostic(
              'reserved public name',
              `import alias '${item.alias}' conflicts with a NorthTalk reserved word; rename it (for example '${suggestion}')`,
              item.aliasSpan ?? item.span,
              filename,
            ),
          );
        }
      }
      continue;
    }
    if (decl.name === '_' || NORTHTALK_RESERVED.has(decl.name)) {
      const kindLabel =
        decl.kind === 'FnDecl'
          ? 'function'
          : decl.kind === 'OnDecl'
            ? 'handler'
            : decl.kind === 'ShapeDecl'
              ? 'shape'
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
  private readonly clearableSyntheticNames: string[] = [];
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
    const existing = this.localRenames.get(name);
    if (existing) {
      return existing;
    }
    if (!explicitBinding && (name === 'me' || name === 'it')) {
      return name;
    }
    if (!NORTHTALK_RESERVED.has(name) && name !== '_') {
      return name;
    }
    const safe = this.claimFresh(`_nt_${name}`);
    this.localRenames.set(name, safe);
    return safe;
  }

  /**
   * Forces a collision-free local rename for a loop binding inside a Lambda
   * that shadows an outer local (needed when lowered via `put` rather than a
   * native NorthTalk pattern binding).
   */
  forceShadowLocal(name: string): string {
    const existing = this.localRenames.get(name);
    if (existing) {
      return existing;
    }
    const safe = this.claimFresh(`_nt_${name}`);
    this.localRenames.set(name, safe);
    return safe;
  }

  /** Allocates a fresh temporary variable name guaranteed not to collide with any user name. */
  freshTemp(hint?: string, clearable = true): string {
    const base = hint
      ? `_nt_${hint}_${this.tempCounter++}`
      : `_nt_${this.tempCounter++}`;
    const name = this.claimFresh(base);
    this.syntheticNames.push(name);
    if (clearable) {
      this.clearableSyntheticNames.push(name);
    }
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

  /** Writable body-local synthetic temporaries that may be cleared to `nothing` before suspension. */
  getClearableSyntheticNames(): readonly string[] {
    return this.clearableSyntheticNames;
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

export type BodyBindings = {
  /** Assigned container roots in this body (not descending into nested lambdas). */
  readonly assigned: Set<string>;
  /** Explicit parameters, loop bindings and counting targets in this body. */
  readonly declared: Set<string>;
  /** Explicit parameters of this body (natively shadow outer locals in NorthTalk). */
  readonly params: Set<string>;
  /** Loop index and counting bindings that may emit `put` statements and need fresh names when shadowing outer locals in a Lambda. */
  readonly syntheticLoopBindings: Set<string>;
};

const collectStmtsBindings = (
  stmts: readonly CompactStmt[],
  out: BodyBindings,
): void => {
  for (const stmt of stmts) {
    switch (stmt.kind) {
      case 'AssignStmt':
      case 'AppendStmt':
      case 'PrependStmt':
      case 'DeleteStmt':
        out.assigned.add(stmt.target.root);
        break;
      case 'CommandCallStmt':
      case 'SendStmt':
      case 'AskStmt':
        if (stmt.resultTarget) {
          out.assigned.add(stmt.resultTarget.name);
        }
        break;
      case 'SetStmt':
      case 'TellStmt':
      case 'WaitStmt':
        break;
      case 'IfStmt':
        for (const branch of stmt.branches) {
          collectStmtsBindings(branch.body, out);
        }
        if (stmt.elseBody) {
          collectStmtsBindings(stmt.elseBody, out);
        }
        break;
      case 'ForStmt':
        if (stmt.indexBinding) {
          out.declared.add(stmt.indexBinding.name);
          out.syntheticLoopBindings.add(stmt.indexBinding.name);
        }
        if (stmt.binding.kind === 'IdentBinding') {
          out.declared.add(stmt.binding.name);
        } else {
          for (const field of stmt.binding.fields) {
            out.declared.add(field.binding);
          }
        }
        if (stmt.counting) {
          out.declared.add(stmt.counting.name);
          out.syntheticLoopBindings.add(stmt.counting.name);
        }
        collectStmtsBindings(stmt.body, out);
        break;
      case 'WhileStmt':
      case 'UntilStmt':
      case 'RepeatStmt':
      case 'LoopStmt':
        if (stmt.counting) {
          out.declared.add(stmt.counting.name);
          out.syntheticLoopBindings.add(stmt.counting.name);
        }
        collectStmtsBindings(stmt.body, out);
        break;
      case 'BreakStmt':
      case 'ContinueStmt':
      case 'CallStmt':
      case 'SayStmt':
      case 'ReturnStmt':
      case 'ThrowStmt':
        break;
    }
  }
};

/** Collects declared (params/loop bindings) and assigned locals for a `fn` or Lambda body. */
export const collectBodyBindings = (
  params: readonly ParamNode[],
  stmts: readonly CompactStmt[],
): BodyBindings => {
  const bindings: BodyBindings = {
    declared: new Set(),
    assigned: new Set(),
    params: new Set(),
    syntheticLoopBindings: new Set(),
  };
  for (const param of params) {
    bindings.declared.add(param.name);
    bindings.params.add(param.name);
  }
  collectStmtsBindings(stmts, bindings);
  return bindings;
};

/** Collects declared pattern bindings, loop bindings, and assigned locals for an `on` Handler body. */
export const collectOnBodyBindings = (
  params: readonly OnParamNode[],
  stmts: readonly CompactStmt[],
): BodyBindings => {
  const bindings: BodyBindings = {
    declared: new Set(),
    assigned: new Set(),
    params: new Set(),
    syntheticLoopBindings: new Set(),
  };
  for (const param of params) {
    collectPatternBindings(param.pattern, bindings.declared);
    collectPatternBindings(param.pattern, bindings.params);
  }
  collectStmtsBindings(stmts, bindings);
  return bindings;
};
