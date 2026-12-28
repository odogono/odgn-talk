// Distinct syntax tree for NorthTalk Compact (.nt).
import type { Span } from './source';

export type DocCommentLine = {
  readonly span: Span;
  readonly text: string;
};

export type CompactProgram = {
  readonly declarations: readonly CompactDecl[];
  readonly kind: 'Program';
  readonly span: Span;
};

export type CompactDecl = ConstDecl | FnDecl | OnDecl | StateDecl;

export type ParamNode = {
  readonly default?: CompactExpr;
  readonly kind: 'Param';
  readonly name: string;
  readonly span: Span;
};

export type OnDecl = {
  readonly body: readonly CompactStmt[];
  readonly closeBraceSpan: Span;
  readonly docs: readonly DocCommentLine[];
  readonly kind: 'OnDecl';
  readonly name: string;
  readonly nameSpan: Span;
  readonly params: readonly ParamNode[];
  readonly span: Span;
};

export type FnDecl = {
  readonly body: readonly CompactStmt[];
  readonly closeBraceSpan: Span;
  readonly docs: readonly DocCommentLine[];
  readonly kind: 'FnDecl';
  readonly name: string;
  readonly nameSpan: Span;
  readonly params: readonly ParamNode[];
  readonly span: Span;
};

export type StateDecl = {
  readonly docs: readonly DocCommentLine[];
  readonly init?: CompactExpr;
  readonly kind: 'StateDecl';
  readonly name: string;
  readonly nameSpan: Span;
  readonly span: Span;
};

export type ConstDecl = {
  readonly docs: readonly DocCommentLine[];
  readonly init: CompactExpr;
  readonly kind: 'ConstDecl';
  readonly name: string;
  readonly nameSpan: Span;
  readonly span: Span;
};

export type AssignOp = '=' | '+=' | '-=' | '*=' | '/=';

export type TargetStep =
  | {
      readonly dotSpan: Span;
      readonly kind: 'MemberStep';
      readonly property: string;
      readonly propertySpan: Span;
      readonly span: Span;
    }
  | {
      readonly bracketSpan: Span;
      readonly index: CompactExpr;
      readonly kind: 'IndexStep';
      readonly span: Span;
    };

export type AssignTarget = {
  readonly kind: 'AssignTarget';
  readonly root: string;
  readonly rootSpan: Span;
  readonly span: Span;
  readonly steps: readonly TargetStep[];
};

export type CompactStmt =
  | AppendStmt
  | AssignStmt
  | BreakStmt
  | CallStmt
  | ContinueStmt
  | DeleteStmt
  | ForStmt
  | IfStmt
  | LoopStmt
  | PrependStmt
  | RepeatStmt
  | ReturnStmt
  | SayStmt
  | ThrowStmt
  | UntilStmt
  | WhileStmt;

export type AssignStmt = {
  readonly kind: 'AssignStmt';
  readonly op: AssignOp;
  readonly opSpan: Span;
  readonly span: Span;
  readonly target: AssignTarget;
  readonly value: CompactExpr;
};

export type AppendStmt = {
  readonly keywordSpan: Span;
  readonly kind: 'AppendStmt';
  readonly span: Span;
  readonly spread: boolean;
  readonly spreadSpan?: Span;
  readonly target: AssignTarget;
  readonly value: CompactExpr;
};

export type PrependStmt = {
  readonly keywordSpan: Span;
  readonly kind: 'PrependStmt';
  readonly span: Span;
  readonly spread: boolean;
  readonly spreadSpan?: Span;
  readonly target: AssignTarget;
  readonly value: CompactExpr;
};

export type DeleteStmt = {
  readonly keywordSpan: Span;
  readonly kind: 'DeleteStmt';
  readonly span: Span;
  readonly target: AssignTarget;
};

export type IfBranch = {
  readonly body: readonly CompactStmt[];
  readonly closeBraceSpan: Span;
  readonly cond: CompactExpr;
  readonly keywordSpan: Span;
  readonly span: Span;
};

export type IfStmt = {
  readonly branches: readonly IfBranch[];
  readonly closeBraceSpan: Span;
  readonly elseBody?: readonly CompactStmt[];
  readonly elseKeywordSpan?: Span;
  readonly kind: 'IfStmt';
  readonly span: Span;
};

export type ForMapField = {
  readonly binding: string;
  readonly bindingSpan: Span;
  readonly key: string;
  readonly keySpan: Span;
  readonly shorthand: boolean;
  readonly span: Span;
};

export type ForBinding =
  | {
      readonly kind: 'IdentBinding';
      readonly name: string;
      readonly span: Span;
    }
  | {
      readonly fields: readonly ForMapField[];
      readonly kind: 'MapBinding';
      readonly span: Span;
    };

export type CountingClause = {
  readonly keywordSpan: Span;
  readonly name: string;
  readonly nameSpan: Span;
  readonly span: Span;
};

export type ForStmt = {
  readonly binding: ForBinding;
  readonly body: readonly CompactStmt[];
  readonly closeBraceSpan: Span;
  readonly counting?: CountingClause;
  readonly indexBinding?: { readonly name: string; readonly span: Span };
  readonly iterable: CompactExpr;
  readonly keywordSpan: Span;
  readonly kind: 'ForStmt';
  readonly span: Span;
  readonly step?: CompactExpr;
};

export type WhileStmt = {
  readonly body: readonly CompactStmt[];
  readonly closeBraceSpan: Span;
  readonly cond: CompactExpr;
  readonly counting?: CountingClause;
  readonly keywordSpan: Span;
  readonly kind: 'WhileStmt';
  readonly span: Span;
};

export type UntilStmt = {
  readonly body: readonly CompactStmt[];
  readonly closeBraceSpan: Span;
  readonly cond: CompactExpr;
  readonly counting?: CountingClause;
  readonly keywordSpan: Span;
  readonly kind: 'UntilStmt';
  readonly span: Span;
};

export type RepeatStmt = {
  readonly body: readonly CompactStmt[];
  readonly closeBraceSpan: Span;
  readonly count: CompactExpr;
  readonly counting?: CountingClause;
  readonly keywordSpan: Span;
  readonly kind: 'RepeatStmt';
  readonly span: Span;
};

export type LoopStmt = {
  readonly body: readonly CompactStmt[];
  readonly closeBraceSpan: Span;
  readonly counting?: CountingClause;
  readonly keywordSpan: Span;
  readonly kind: 'LoopStmt';
  readonly span: Span;
};

export type BreakStmt = {
  readonly kind: 'BreakStmt';
  readonly span: Span;
};

export type ContinueStmt = {
  readonly kind: 'ContinueStmt';
  readonly span: Span;
};

export type CallStmt = {
  readonly call: CallExpr;
  readonly kind: 'CallStmt';
  readonly span: Span;
};

export type SayStmt = {
  readonly arg: CompactExpr;
  readonly keywordSpan: Span;
  readonly kind: 'SayStmt';
  readonly span: Span;
};

export type ReturnStmt = {
  readonly keywordSpan: Span;
  readonly kind: 'ReturnStmt';
  readonly span: Span;
  readonly value?: CompactExpr;
};

export type ThrowStmt = {
  readonly keywordSpan: Span;
  readonly kind: 'ThrowStmt';
  readonly span: Span;
  readonly value: CompactExpr;
};

export type BinaryOp =
  | '+'
  | '-'
  | '*'
  | '/'
  | '%'
  | 'div'
  | '**'
  | '&'
  | '=='
  | '!='
  | '<'
  | '<='
  | '>'
  | '>='
  | 'in'
  | '&&'
  | '||'
  | '??';

export type UnaryOp = '-' | '!';

export type CompactExpr =
  | BinaryExpr
  | BoolExpr
  | CallExpr
  | IndexExpr
  | LambdaExpr
  | ListExpr
  | MapExpr
  | MemberExpr
  | NameExpr
  | NothingExpr
  | NumberExpr
  | ParenExpr
  | RangeExpr
  | SliceExpr
  | StringExpr
  | TemplateExpr
  | TernaryExpr
  | UnaryExpr;

export type NameExpr = {
  readonly kind: 'NameExpr';
  readonly name: string;
  readonly span: Span;
};

export type NumberExpr = {
  readonly kind: 'NumberExpr';
  readonly raw: string;
  readonly span: Span;
  readonly unit?: { readonly raw: string; readonly span: Span };
};

export type BoolExpr = {
  readonly kind: 'BoolExpr';
  readonly span: Span;
  readonly value: boolean;
};

export type NothingExpr = {
  readonly kind: 'NothingExpr';
  readonly span: Span;
};

export type StringExpr = {
  readonly kind: 'StringExpr';
  readonly quoteStyle: 'single' | 'double' | 'raw';
  readonly span: Span;
  readonly value: string;
};

export type TemplatePart =
  | { readonly expr: CompactExpr; readonly kind: 'expr'; readonly span: Span }
  | { readonly kind: 'text'; readonly span: Span; readonly value: string };

export type TemplateExpr = {
  readonly kind: 'TemplateExpr';
  readonly parts: readonly TemplatePart[];
  readonly span: Span;
};

export type ListItem = {
  readonly expr: CompactExpr;
  readonly span: Span;
  readonly spread: boolean;
  readonly spreadSpan?: Span;
};

export type ListExpr = {
  readonly elements: readonly ListItem[];
  readonly kind: 'ListExpr';
  readonly span: Span;
};

export type MapEntry =
  | {
      readonly key: string;
      readonly keySpan: Span;
      readonly kind: 'field';
      readonly shorthand: boolean;
      readonly span: Span;
      readonly value: CompactExpr;
    }
  | {
      readonly expr: CompactExpr;
      readonly kind: 'spread';
      readonly span: Span;
      readonly spreadSpan: Span;
    };

export type MapExpr = {
  readonly entries: readonly MapEntry[];
  readonly kind: 'MapExpr';
  readonly span: Span;
};

export type UnaryExpr = {
  readonly kind: 'UnaryExpr';
  readonly op: UnaryOp;
  readonly operand: CompactExpr;
  readonly opSpan: Span;
  readonly span: Span;
};

export type BinaryExpr = {
  readonly kind: 'BinaryExpr';
  readonly left: CompactExpr;
  readonly op: BinaryOp;
  readonly opSpan: Span;
  readonly right: CompactExpr;
  readonly span: Span;
};

export type RangeExpr = {
  readonly dotsSpan: Span;
  readonly end: CompactExpr;
  readonly kind: 'RangeExpr';
  readonly span: Span;
  readonly start: CompactExpr;
};

export type TernaryExpr = {
  readonly colonSpan: Span;
  readonly cond: CompactExpr;
  readonly elseExpr: CompactExpr;
  readonly kind: 'TernaryExpr';
  readonly questionSpan: Span;
  readonly span: Span;
  readonly thenExpr: CompactExpr;
};

export type LambdaExpr = {
  readonly arrowSpan: Span;
  readonly body:
    | { readonly expr: CompactExpr; readonly kind: 'expr' }
    | {
        readonly closeBraceSpan: Span;
        readonly kind: 'block';
        readonly stmts: readonly CompactStmt[];
      };
  readonly kind: 'LambdaExpr';
  readonly params: readonly ParamNode[];
  readonly span: Span;
};

export type IndexExpr = {
  readonly bracketSpan: Span;
  readonly index: CompactExpr;
  readonly kind: 'IndexExpr';
  readonly span: Span;
  readonly target: CompactExpr;
};

export type SliceExpr = {
  readonly bracketSpan: Span;
  readonly colonSpan: Span;
  readonly end?: CompactExpr;
  readonly kind: 'SliceExpr';
  readonly span: Span;
  readonly start?: CompactExpr;
  readonly target: CompactExpr;
};

export type MemberExpr = {
  readonly dotSpan: Span;
  readonly kind: 'MemberExpr';
  readonly optional: boolean;
  readonly property: string;
  readonly propertySpan: Span;
  readonly span: Span;
  readonly target: CompactExpr;
};

export type CallExpr = {
  readonly args: readonly CompactExpr[];
  readonly callee: CompactExpr;
  readonly kind: 'CallExpr';
  readonly parenSpan: Span;
  readonly span: Span;
};

export type ParenExpr = {
  readonly expr: CompactExpr;
  readonly kind: 'ParenExpr';
  readonly span: Span;
};
