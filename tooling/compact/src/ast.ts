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
  readonly init: CompactExpr;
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

export type CompactStmt = AssignStmt | ReturnStmt | SayStmt | ThrowStmt;

export type AssignStmt = {
  readonly kind: 'AssignStmt';
  readonly op: AssignOp;
  readonly opSpan: Span;
  readonly span: Span;
  readonly target: string;
  readonly targetSpan: Span;
  readonly value: CompactExpr;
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
  | '&&'
  | '||'
  | '??';

export type UnaryOp = '-' | '!';

export type CompactExpr =
  | BinaryExpr
  | BoolExpr
  | CallExpr
  | IndexExpr
  | ListExpr
  | MapExpr
  | MemberExpr
  | NameExpr
  | NothingExpr
  | NumberExpr
  | ParenExpr
  | StringExpr
  | TemplateExpr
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

export type ListExpr = {
  readonly elements: readonly CompactExpr[];
  readonly kind: 'ListExpr';
  readonly span: Span;
};

export type MapEntry = {
  readonly key: string;
  readonly keySpan: Span;
  readonly shorthand: boolean;
  readonly span: Span;
  readonly value: CompactExpr;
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

export type IndexExpr = {
  readonly bracketSpan: Span;
  readonly index: CompactExpr;
  readonly kind: 'IndexExpr';
  readonly span: Span;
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
