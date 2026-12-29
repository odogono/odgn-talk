// Identifier hygiene: NorthTalk reserved word conflict checks and deterministic
// collision-free renaming for body-local names and synthetic temporaries.
import { grammar } from '@northtalk/ts/lean';
import type {
  AssignTarget,
  BinaryFieldType,
  BinarySizeExpr,
  CallArg,
  CompactExpr,
  CompactPattern,
  CompactProgram,
  CompactStmt,
  ForBinding,
  HandlerModifier,
  OnParamNode,
  ParamNode,
  PathExpr,
  TextPatternAlt,
  TextPatternAtom,
  TextPatternExpr,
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

const collectPathExprNames = (path: PathExpr, out: Set<string>): void => {
  for (const seg of path.segments) {
    if (seg.kind === 'PathHole' || seg.kind === 'PathSplice') {
      collectExprNames(seg.expr, out);
    }
  }
};

/** Visits every atom in a TextPatternExpr recursively in source order. */
export const walkTextPattern = (
  pat: TextPatternExpr,
  visit: (atom: TextPatternAtom) => void,
): void => {
  const visitAtom = (atom: TextPatternAtom): void => {
    visit(atom);
    switch (atom.kind) {
      case 'PatCapture':
        visitAlt(atom.body);
        return;
      case 'PatRepeat':
      case 'PatCount':
        visitAtom(atom.inner);
        return;
      case 'PatGroup':
        for (const item of atom.items) {
          visitAlt(item);
        }
        return;
      case 'PatLiteral':
      case 'PatKeyword':
      case 'PatClass':
      case 'PatAnchor':
      case 'PatTyped':
      case 'PatSplice':
        return;
    }
  };
  const visitAlt = (alt: TextPatternAlt): void => {
    for (const branch of alt.branches) {
      visitAtom(branch.atom);
    }
  };
  for (const item of pat.items) {
    visitAlt(item);
  }
};

export const collectTextPatternCaptures = (
  pat: TextPatternExpr,
  out: Set<string>,
): void => {
  walkTextPattern(pat, atom => {
    if (atom.kind === 'PatCapture') {
      out.add(atom.name);
    }
  });
};

const collectTextPatternNames = (
  pat: TextPatternExpr,
  out: Set<string>,
): void => {
  walkTextPattern(pat, atom => {
    if (atom.kind === 'PatCapture') {
      out.add(atom.name);
    } else if (atom.kind === 'PatSplice') {
      collectExprNames(atom.expr, out);
    }
  });
};

const collectTargetNames = (target: AssignTarget, out: Set<string>): void => {
  if (!target.targetRoot) {
    out.add(target.root);
  }
  for (const step of target.steps) {
    if (step.kind === 'IndexStep') {
      collectExprNames(step.index, out);
    } else if (step.kind === 'ChunkStep') {
      if (step.index) {
        collectExprNames(step.index, out);
      }
      if (step.start) {
        collectExprNames(step.start, out);
      }
      if (step.end) {
        collectExprNames(step.end, out);
      }
      if (step.delimiter) {
        collectExprNames(step.delimiter, out);
      }
    } else if (step.kind === 'PathStep') {
      collectExprNames(step.path, out);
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

const collectBinarySizeNames = (
  size: BinarySizeExpr,
  out: Set<string>,
): void => {
  switch (size.kind) {
    case 'BinSizeNumber':
      return;
    case 'BinSizePin':
    case 'BinSizeName':
      out.add(size.name);
      return;
    case 'BinSizeParen':
      collectExprNames(size.expr, out);
  }
};

const collectBinaryFieldTypeNames = (
  fieldType: BinaryFieldType,
  out: Set<string>,
): void => {
  if (fieldType.kind === 'BinSizeType') {
    collectBinarySizeNames(fieldType.size, out);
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
      return;
    case 'PathPattern':
      if (pattern.pattern) {
        collectPatternBindings(pattern.pattern, out);
      }
      return;
    case 'TextPatternPattern':
      collectTextPatternCaptures(pattern.pattern, out);
      return;
    case 'BinaryPattern':
      for (const field of pattern.fields) {
        if (field.kind === 'BinRestField') {
          if (field.binding) {
            out.add(field.binding);
          }
        } else if (field.kind === 'BinTypedField' && field.name !== '_') {
          out.add(field.name);
        }
      }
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
      return;
    case 'PathPattern':
      collectPathExprNames(pattern.path, out);
      if (pattern.pattern) {
        collectPatternNames(pattern.pattern, out);
      }
      return;
    case 'TextPatternPattern':
      collectTextPatternNames(pattern.pattern, out);
      return;
    case 'BinaryPattern':
      for (const field of pattern.fields) {
        if (field.kind === 'BinRestField') {
          if (field.binding) {
            out.add(field.binding);
          }
        } else if (field.kind === 'BinTypedField') {
          if (field.name !== '_') {
            out.add(field.name);
          }
          collectBinaryFieldTypeNames(field.fieldType, out);
        }
      }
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
    case 'AsExpr':
      collectExprNames(expr.expr, out);
      return;
    case 'ComprehensionExpr':
      if (expr.indexBinding) {
        out.add(expr.indexBinding.name);
      }
      collectForBindingNames(expr.binding, out);
      collectExprNames(expr.iterable, out);
      if (expr.step) {
        collectExprNames(expr.step, out);
      }
      if (expr.filter) {
        collectExprNames(expr.filter, out);
      }
      collectExprNames(expr.expr, out);
      return;
    case 'ChunkExpr':
      collectExprNames(expr.target, out);
      if (expr.index) {
        collectExprNames(expr.index, out);
      }
      if (expr.start) {
        collectExprNames(expr.start, out);
      }
      if (expr.end) {
        collectExprNames(expr.end, out);
      }
      if (expr.delimiter) {
        collectExprNames(expr.delimiter, out);
      }
      return;
    case 'PathExpr':
      collectPathExprNames(expr, out);
      return;
    case 'PathAccessExpr':
      collectExprNames(expr.target, out);
      collectExprNames(expr.path, out);
      return;
    case 'TextPatternExpr':
      collectTextPatternNames(expr, out);
      return;
    case 'MatchesExpr':
    case 'EveryMatchExpr':
      collectExprNames(expr.pattern, out);
      collectExprNames(expr.target, out);
      return;
    case 'ReplaceExpr':
      collectExprNames(expr.pattern, out);
      collectExprNames(expr.target, out);
      collectExprNames(expr.replacement, out);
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
      return;
    case 'BinaryBuildExpr':
      for (const field of expr.fields) {
        collectExprNames(field.value, out);
        if (field.fieldType) {
          collectBinaryFieldTypeNames(field.fieldType, out);
        }
      }
      return;
    case 'CanBeExpr':
      collectExprNames(expr.expr, out);
      return;
    case 'TargetExpr':
      return;
    case 'PinExpr':
      out.add(expr.name);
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
      if (stmt.computedMessage) {
        collectExprNames(stmt.computedMessage, out);
      }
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
      if (stmt.collecting) {
        collectExprNames(stmt.collecting.expr, out);
        out.add(stmt.collecting.target);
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
      if (stmt.collecting) {
        collectExprNames(stmt.collecting.expr, out);
        out.add(stmt.collecting.target);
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
      if (stmt.collecting) {
        collectExprNames(stmt.collecting.expr, out);
        out.add(stmt.collecting.target);
      }
      for (const inner of stmt.body) {
        collectStmtNames(inner, out);
      }
      return;
    case 'LoopStmt':
      if (stmt.counting) {
        out.add(stmt.counting.name);
      }
      if (stmt.collecting) {
        collectExprNames(stmt.collecting.expr, out);
        out.add(stmt.collecting.target);
      }
      for (const inner of stmt.body) {
        collectStmtNames(inner, out);
      }
      return;
    case 'LetStmt':
      collectPatternNames(stmt.pattern, out);
      collectExprNames(stmt.value, out);
      return;
    case 'MatchStmt':
      collectExprNames(stmt.subject, out);
      for (const arm of stmt.arms) {
        collectPatternNames(arm.pattern, out);
        if (arm.guard) {
          collectExprNames(arm.guard, out);
        }
        for (const inner of arm.body) {
          collectStmtNames(inner, out);
        }
      }
      return;
    case 'ReplaceStmt':
      collectExprNames(stmt.pattern, out);
      collectTargetNames(stmt.target, out);
      collectExprNames(stmt.replacement, out);
      return;
    case 'BreakStmt':
    case 'ContinueStmt':
      return;
    case 'CallStmt':
      collectExprNames(stmt.call, out);
      if (stmt.resultTarget) {
        out.add(stmt.resultTarget.name);
      }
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
      return;
    case 'PassStmt':
      if (stmt.message) {
        out.add(stmt.message);
      }
      return;
    case 'VetoStmt':
      if (stmt.value) {
        collectExprNames(stmt.value, out);
      }
      return;
    case 'TryStmt':
      for (const inner of stmt.body) {
        collectStmtNames(inner, out);
      }
      for (const offer of stmt.offers) {
        out.add(offer.name);
        for (const p of offer.params) {
          out.add(p.name);
        }
        for (const inner of offer.body) {
          collectStmtNames(inner, out);
        }
      }
      for (const clause of stmt.catches) {
        collectPatternNames(clause.pattern, out);
        if (clause.guard) {
          collectExprNames(clause.guard, out);
        }
        for (const inner of clause.body) {
          collectStmtNames(inner, out);
        }
      }
      if (stmt.finallyBody) {
        for (const inner of stmt.finallyBody) {
          collectStmtNames(inner, out);
        }
      }
      return;
    case 'ChooseOfferStmt':
      out.add(stmt.name);
      for (const arg of stmt.args) {
        collectExprNames(arg, out);
      }
      return;
    case 'WaitJoinStmt':
      if (stmt.resultTarget) {
        out.add(stmt.resultTarget.name);
      }
      for (const inner of stmt.body) {
        collectStmtNames(inner, out);
      }
      return;
    case 'WaitEventStmt':
      if (stmt.resultTarget) {
        out.add(stmt.resultTarget.name);
      }
      if (stmt.from) {
        collectExprNames(stmt.from, out);
      }
      for (const param of stmt.event.params) {
        collectPatternNames(param.pattern, out);
      }
      if (stmt.timeout) {
        collectExprNames(stmt.timeout, out);
      }
      if (stmt.guard) {
        collectExprNames(stmt.guard, out);
      }
      return;
    case 'WaitBlockStmt':
      if (stmt.resultTarget) {
        out.add(stmt.resultTarget.name);
      }
      for (const branch of stmt.branches) {
        if (branch.kind === 'WaitEventBranch') {
          if (branch.from) {
            collectExprNames(branch.from, out);
          }
          for (const param of branch.event.params) {
            collectPatternNames(param.pattern, out);
          }
          if (branch.guard) {
            collectExprNames(branch.guard, out);
          }
        } else {
          collectExprNames(branch.duration, out);
        }
        for (const inner of branch.body) {
          collectStmtNames(inner, out);
        }
      }
      return;
    case 'TimeoutBlockStmt':
      collectExprNames(stmt.duration, out);
      for (const inner of stmt.body) {
        collectStmtNames(inner, out);
      }
      return;
    case 'TellBlockStmt':
      out.add(stmt.grant);
      for (const line of stmt.lines) {
        if (line.resultTarget) {
          out.add(line.resultTarget.name);
        }
        collectCallArgsNames(line.args, out);
      }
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
      if (decl.modifiers) {
        for (const mod of decl.modifiers) {
          if (mod.kind === 'during') {
            names.add(mod.name);
          }
        }
      }
      for (const stmt of decl.body) {
        collectStmtNames(stmt, names);
      }
      if (decl.finallyBody) {
        for (const stmt of decl.finallyBody) {
          collectStmtNames(stmt, names);
        }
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
    if (decl.kind === 'OnDecl' && decl.fallback) {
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

const collectExprBindings = (expr: CompactExpr, out: BodyBindings): void => {
  switch (expr.kind) {
    case 'NameExpr':
    case 'NumberExpr':
    case 'BoolExpr':
    case 'NothingExpr':
    case 'StringExpr':
    case 'LambdaExpr':
      return;
    case 'TemplateExpr':
      for (const part of expr.parts) {
        if (part.kind === 'expr') {
          collectExprBindings(part.expr, out);
        }
      }
      return;
    case 'ListExpr':
      for (const el of expr.elements) {
        collectExprBindings(el.expr, out);
      }
      return;
    case 'MapExpr':
      for (const entry of expr.entries) {
        collectExprBindings(
          entry.kind === 'spread' ? entry.expr : entry.value,
          out,
        );
      }
      return;
    case 'UnaryExpr':
      collectExprBindings(expr.operand, out);
      return;
    case 'BinaryExpr':
      collectExprBindings(expr.left, out);
      collectExprBindings(expr.right, out);
      return;
    case 'RangeExpr':
      collectExprBindings(expr.start, out);
      collectExprBindings(expr.end, out);
      return;
    case 'TernaryExpr':
      collectExprBindings(expr.cond, out);
      collectExprBindings(expr.thenExpr, out);
      collectExprBindings(expr.elseExpr, out);
      return;
    case 'IndexExpr':
      collectExprBindings(expr.target, out);
      collectExprBindings(expr.index, out);
      return;
    case 'SliceExpr':
      collectExprBindings(expr.target, out);
      if (expr.start) {
        collectExprBindings(expr.start, out);
      }
      if (expr.end) {
        collectExprBindings(expr.end, out);
      }
      return;
    case 'MemberExpr':
      collectExprBindings(expr.target, out);
      return;
    case 'CallExpr':
      collectExprBindings(expr.callee, out);
      for (const arg of expr.args) {
        collectExprBindings(arg, out);
      }
      return;
    case 'AskExpr':
      for (const arg of expr.args) {
        collectExprBindings(arg.expr, out);
      }
      return;
    case 'IsExpr':
    case 'AsExpr':
    case 'ParenExpr':
      collectExprBindings(expr.expr, out);
      return;
    case 'ComprehensionExpr':
      // Comprehension bindings are lexically scoped to fresh synthetic locals
      // in the emitter, so they do not declare or clobber enclosing body locals.
      collectExprBindings(expr.iterable, out);
      if (expr.step) {
        collectExprBindings(expr.step, out);
      }
      if (expr.filter) {
        collectExprBindings(expr.filter, out);
      }
      collectExprBindings(expr.expr, out);
      return;
    case 'ChunkExpr':
      collectExprBindings(expr.target, out);
      if (expr.index) {
        collectExprBindings(expr.index, out);
      }
      if (expr.start) {
        collectExprBindings(expr.start, out);
      }
      if (expr.end) {
        collectExprBindings(expr.end, out);
      }
      if (expr.delimiter) {
        collectExprBindings(expr.delimiter, out);
      }
      return;
    case 'PathExpr':
      for (const seg of expr.segments) {
        if (seg.kind === 'PathHole' || seg.kind === 'PathSplice') {
          collectExprBindings(seg.expr, out);
        }
      }
      return;
    case 'PathAccessExpr':
      collectExprBindings(expr.target, out);
      collectExprBindings(expr.path, out);
      return;
    case 'TextPatternExpr':
      walkTextPattern(expr, atom => {
        if (atom.kind === 'PatSplice') {
          collectExprBindings(atom.expr, out);
        }
      });
      return;
    case 'MatchesExpr':
    case 'EveryMatchExpr':
      collectExprBindings(expr.pattern, out);
      collectExprBindings(expr.target, out);
      return;
    case 'ReplaceExpr':
      if (expr.pattern.kind === 'TextPatternExpr') {
        collectTextPatternCaptures(expr.pattern, out.declared);
      }
      collectExprBindings(expr.pattern, out);
      collectExprBindings(expr.target, out);
      collectExprBindings(expr.replacement, out);
      return;
    case 'BinaryBuildExpr':
      for (const field of expr.fields) {
        collectExprBindings(field.value, out);
        if (
          field.fieldType?.kind === 'BinSizeType' &&
          field.fieldType.size.kind === 'BinSizeParen'
        ) {
          collectExprBindings(field.fieldType.size.expr, out);
        }
      }
      return;
    case 'CanBeExpr':
      collectExprBindings(expr.expr, out);
      return;
    case 'TargetExpr':
    case 'PinExpr':
      return;
  }
};

const collectTargetExprBindings = (
  target: AssignTarget,
  out: BodyBindings,
): void => {
  for (const step of target.steps) {
    if (step.kind === 'IndexStep') {
      collectExprBindings(step.index, out);
    } else if (step.kind === 'ChunkStep') {
      if (step.index) {
        collectExprBindings(step.index, out);
      }
      if (step.start) {
        collectExprBindings(step.start, out);
      }
      if (step.end) {
        collectExprBindings(step.end, out);
      }
      if (step.delimiter) {
        collectExprBindings(step.delimiter, out);
      }
    } else if (step.kind === 'PathStep') {
      collectExprBindings(step.path, out);
    }
  }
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
        if (!stmt.target.targetRoot) {
          out.assigned.add(stmt.target.root);
        }
        collectTargetExprBindings(stmt.target, out);
        collectExprBindings(stmt.value, out);
        break;
      case 'DeleteStmt':
        if (!stmt.target.targetRoot) {
          out.assigned.add(stmt.target.root);
        }
        collectTargetExprBindings(stmt.target, out);
        break;
      case 'ReplaceStmt':
        if (!stmt.target.targetRoot) {
          out.assigned.add(stmt.target.root);
        }
        if (stmt.pattern.kind === 'TextPatternExpr') {
          collectTextPatternCaptures(stmt.pattern, out.declared);
        }
        collectExprBindings(stmt.pattern, out);
        collectTargetExprBindings(stmt.target, out);
        collectExprBindings(stmt.replacement, out);
        break;
      case 'LetStmt':
        collectPatternBindings(stmt.pattern, out.declared);
        collectExprBindings(stmt.value, out);
        break;
      case 'MatchStmt':
        collectExprBindings(stmt.subject, out);
        for (const arm of stmt.arms) {
          collectPatternBindings(arm.pattern, out.declared);
          if (arm.guard) {
            collectExprBindings(arm.guard, out);
          }
          collectStmtsBindings(arm.body, out);
        }
        break;
      case 'CommandCallStmt':
      case 'SendStmt':
      case 'AskStmt':
        if (stmt.kind === 'SendStmt') {
          collectExprBindings(stmt.receiver, out);
          if (stmt.computedMessage) {
            collectExprBindings(stmt.computedMessage, out);
          }
        }
        for (const arg of stmt.args) {
          collectExprBindings(arg.expr, out);
        }
        if (stmt.resultTarget) {
          out.assigned.add(stmt.resultTarget.name);
        }
        break;
      case 'SetStmt':
        collectTargetExprBindings(stmt.target, out);
        collectExprBindings(stmt.value, out);
        break;
      case 'TellStmt':
        for (const arg of stmt.args) {
          collectExprBindings(arg.expr, out);
        }
        break;
      case 'WaitStmt':
        collectExprBindings(stmt.duration, out);
        break;
      case 'IfStmt':
        for (const branch of stmt.branches) {
          collectExprBindings(branch.cond, out);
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
        collectExprBindings(stmt.iterable, out);
        if (stmt.step) {
          collectExprBindings(stmt.step, out);
        }
        if (stmt.counting) {
          out.declared.add(stmt.counting.name);
          out.syntheticLoopBindings.add(stmt.counting.name);
        }
        if (stmt.collecting) {
          collectExprBindings(stmt.collecting.expr, out);
          out.declared.add(stmt.collecting.target);
          out.syntheticLoopBindings.add(stmt.collecting.target);
        }
        collectStmtsBindings(stmt.body, out);
        break;
      case 'WhileStmt':
      case 'UntilStmt':
        collectExprBindings(stmt.cond, out);
        if (stmt.counting) {
          out.declared.add(stmt.counting.name);
          out.syntheticLoopBindings.add(stmt.counting.name);
        }
        if (stmt.collecting) {
          collectExprBindings(stmt.collecting.expr, out);
          out.declared.add(stmt.collecting.target);
          out.syntheticLoopBindings.add(stmt.collecting.target);
        }
        collectStmtsBindings(stmt.body, out);
        break;
      case 'RepeatStmt':
        collectExprBindings(stmt.count, out);
        if (stmt.counting) {
          out.declared.add(stmt.counting.name);
          out.syntheticLoopBindings.add(stmt.counting.name);
        }
        if (stmt.collecting) {
          collectExprBindings(stmt.collecting.expr, out);
          out.declared.add(stmt.collecting.target);
          out.syntheticLoopBindings.add(stmt.collecting.target);
        }
        collectStmtsBindings(stmt.body, out);
        break;
      case 'LoopStmt':
        if (stmt.counting) {
          out.declared.add(stmt.counting.name);
          out.syntheticLoopBindings.add(stmt.counting.name);
        }
        if (stmt.collecting) {
          collectExprBindings(stmt.collecting.expr, out);
          out.declared.add(stmt.collecting.target);
          out.syntheticLoopBindings.add(stmt.collecting.target);
        }
        collectStmtsBindings(stmt.body, out);
        break;
      case 'BreakStmt':
      case 'ContinueStmt':
        break;
      case 'CallStmt':
        collectExprBindings(stmt.call, out);
        if (stmt.resultTarget) {
          out.assigned.add(stmt.resultTarget.name);
        }
        break;
      case 'SayStmt':
        collectExprBindings(stmt.arg, out);
        break;
      case 'ReturnStmt':
        if (stmt.value) {
          collectExprBindings(stmt.value, out);
        }
        break;
      case 'ThrowStmt':
        collectExprBindings(stmt.value, out);
        break;
      case 'PassStmt':
        break;
      case 'VetoStmt':
        if (stmt.value) {
          collectExprBindings(stmt.value, out);
        }
        break;
      case 'TryStmt':
        collectStmtsBindings(stmt.body, out);
        for (const offer of stmt.offers) {
          for (const p of offer.params) {
            out.declared.add(p.name);
          }
          collectStmtsBindings(offer.body, out);
        }
        for (const clause of stmt.catches) {
          collectPatternBindings(clause.pattern, out.declared);
          if (clause.guard) {
            collectExprBindings(clause.guard, out);
          }
          collectStmtsBindings(clause.body, out);
        }
        if (stmt.finallyBody) {
          collectStmtsBindings(stmt.finallyBody, out);
        }
        break;
      case 'ChooseOfferStmt':
        for (const arg of stmt.args) {
          collectExprBindings(arg, out);
        }
        break;
      case 'WaitJoinStmt':
        if (stmt.resultTarget) {
          out.assigned.add(stmt.resultTarget.name);
        }
        collectStmtsBindings(stmt.body, out);
        break;
      case 'WaitEventStmt':
        if (stmt.resultTarget) {
          out.assigned.add(stmt.resultTarget.name);
        }
        if (stmt.from) {
          collectExprBindings(stmt.from, out);
        }
        for (const param of stmt.event.params) {
          collectPatternBindings(param.pattern, out.declared);
        }
        if (stmt.timeout) {
          collectExprBindings(stmt.timeout, out);
        }
        if (stmt.guard) {
          collectExprBindings(stmt.guard, out);
        }
        break;
      case 'WaitBlockStmt':
        if (stmt.resultTarget) {
          out.assigned.add(stmt.resultTarget.name);
        }
        for (const branch of stmt.branches) {
          if (branch.kind === 'WaitEventBranch') {
            if (branch.from) {
              collectExprBindings(branch.from, out);
            }
            for (const param of branch.event.params) {
              collectPatternBindings(param.pattern, out.declared);
            }
            if (branch.guard) {
              collectExprBindings(branch.guard, out);
            }
          } else {
            collectExprBindings(branch.duration, out);
          }
          collectStmtsBindings(branch.body, out);
        }
        break;
      case 'TimeoutBlockStmt':
        collectExprBindings(stmt.duration, out);
        collectStmtsBindings(stmt.body, out);
        break;
      case 'TellBlockStmt':
        for (const line of stmt.lines) {
          for (const arg of line.args) {
            collectExprBindings(arg.expr, out);
          }
          if (line.resultTarget) {
            out.assigned.add(line.resultTarget.name);
          }
        }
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
  modifiers?: readonly HandlerModifier[],
  finallyBody?: readonly CompactStmt[],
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
  if (modifiers) {
    for (const mod of modifiers) {
      if (mod.kind === 'during') {
        bindings.declared.add(mod.name);
        bindings.params.add(mod.name);
      }
    }
  }
  collectStmtsBindings(stmts, bindings);
  if (finallyBody) {
    collectStmtsBindings(finallyBody, bindings);
  }
  return bindings;
};
