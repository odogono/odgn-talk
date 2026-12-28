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

export type CompactDecl =
  ConstDecl | FnDecl | OnDecl | ShapeDecl | StateDecl | UseDecl;

export type UseItemNode = {
  readonly alias?: string;
  readonly aliasSpan?: Span;
  readonly name: string;
  readonly nameSpan: Span;
  readonly span: Span;
};

export type UseDecl = {
  readonly docs: readonly DocCommentLine[];
  readonly from: string;
  readonly fromSpan: Span;
  readonly items: readonly UseItemNode[];
  readonly kind: 'UseDecl';
  readonly span: Span;
};

export type ShapeFieldNode = {
  readonly key: string;
  readonly keySpan: Span;
  readonly optional: boolean;
  readonly shape: CompactShapeExpr;
  readonly span: Span;
};

export type CompactShapeExpr =
  | {
      readonly kind: 'ShapeUnion';
      readonly members: readonly CompactShapeExpr[];
      readonly span: Span;
    }
  | {
      readonly inner: CompactShapeExpr;
      readonly kind: 'ShapeOptional';
      readonly span: Span;
    }
  | {
      readonly element: CompactShapeExpr;
      readonly kind: 'ShapeList';
      readonly span: Span;
    }
  | {
      readonly kind: 'ShapeObject';
      readonly objectKind: string;
      readonly objectKindSpan: Span;
      readonly span: Span;
    }
  | {
      readonly kind: 'ShapeQuantity';
      readonly span: Span;
      readonly unitKind: string;
      readonly unitKindSpan: Span;
    }
  | {
      readonly fields: readonly ShapeFieldNode[];
      readonly kind: 'ShapeMap';
      readonly open: boolean;
      readonly span: Span;
    }
  | {
      readonly kind: 'ShapeLiteral';
      readonly literal: BoolExpr | NothingExpr | NumberExpr | StringExpr;
      readonly negative?: boolean;
      readonly span: Span;
    }
  | {
      readonly kind: 'ShapeName';
      readonly name: string;
      readonly span: Span;
    }
  | {
      readonly inner: CompactShapeExpr;
      readonly kind: 'ShapeParen';
      readonly span: Span;
    };

export type ShapeDecl = {
  readonly docs: readonly DocCommentLine[];
  readonly kind: 'ShapeDecl';
  readonly name: string;
  readonly nameSpan: Span;
  readonly private?: boolean;
  readonly shape: CompactShapeExpr;
  readonly span: Span;
};

/** Parameter / Clause / `is` Shape reference (Kind, `integer`, `civil date`, `function`, or Named Shape). */
export type ParamShapeRef = {
  readonly name: string;
  readonly span: Span;
};

export type ParamNode = {
  readonly default?: CompactExpr;
  readonly kind: 'Param';
  readonly name: string;
  readonly shape?: ParamShapeRef;
  readonly span: Span;
};

export type MapPatternEntry = {
  readonly key: string;
  readonly keySpan: Span;
  readonly pattern: CompactPattern;
  readonly shorthand: boolean;
  readonly span: Span;
};

export type ListPatternItem =
  | {
      readonly kind: 'PatternItem';
      readonly pattern: CompactPattern;
      readonly span: Span;
    }
  | {
      readonly binding?: string;
      readonly bindingSpan?: Span;
      readonly kind: 'RestItem';
      readonly span: Span;
    };

export type CompactPattern =
  | { readonly kind: 'WildcardPattern'; readonly span: Span }
  | {
      readonly kind: 'IdentPattern';
      readonly name: string;
      readonly span: Span;
    }
  | {
      readonly kind: 'PinPattern';
      readonly name: string;
      readonly nameSpan: Span;
      readonly span: Span;
    }
  | {
      readonly kind: 'LiteralPattern';
      readonly literal: BoolExpr | NothingExpr | NumberExpr | StringExpr;
      readonly negative?: boolean;
      readonly span: Span;
    }
  | {
      readonly items: readonly ListPatternItem[];
      readonly kind: 'ListPattern';
      readonly span: Span;
    }
  | {
      readonly entries: readonly MapPatternEntry[];
      readonly kind: 'MapPattern';
      readonly span: Span;
    }
  | {
      readonly alias: string;
      readonly aliasSpan: Span;
      readonly kind: 'AliasPattern';
      readonly pattern: CompactPattern;
      readonly span: Span;
    };

export type OnParamNode = {
  readonly kind: 'OnParam';
  readonly label?: string;
  readonly labelSpan?: Span;
  readonly pattern: CompactPattern;
  readonly shape?: ParamShapeRef;
  readonly span: Span;
};

export type OnDecl = {
  readonly body: readonly CompactStmt[];
  readonly closeBraceSpan: Span;
  readonly docs: readonly DocCommentLine[];
  readonly guard?: CompactExpr;
  readonly kind: 'OnDecl';
  readonly name: string;
  readonly nameSpan: Span;
  readonly params: readonly OnParamNode[];
  readonly private?: boolean;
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
  readonly private?: boolean;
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
  readonly private?: boolean;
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

export type CallArg = {
  readonly expr: CompactExpr;
  readonly label?: string;
  readonly labelSpan?: Span;
  readonly span: Span;
  readonly spread?: boolean;
  readonly spreadSpan?: Span;
};

export type ResultTargetNode = {
  readonly name: string;
  readonly span: Span;
};

export type CompactStmt =
  | AppendStmt
  | AskStmt
  | AssignStmt
  | BreakStmt
  | CallStmt
  | CommandCallStmt
  | ContinueStmt
  | DeleteStmt
  | ForStmt
  | IfStmt
  | LoopStmt
  | PrependStmt
  | RepeatStmt
  | ReturnStmt
  | SayStmt
  | SendStmt
  | SetStmt
  | TellStmt
  | ThrowStmt
  | UntilStmt
  | WaitStmt
  | WhileStmt;

export type AssignStmt = {
  readonly kind: 'AssignStmt';
  readonly op: AssignOp;
  readonly opSpan: Span;
  readonly span: Span;
  readonly target: AssignTarget;
  readonly value: CompactExpr;
};

export type SetStmt = {
  readonly keywordSpan: Span;
  readonly kind: 'SetStmt';
  readonly span: Span;
  readonly target: AssignTarget;
  readonly value: CompactExpr;
};

export type CommandCallStmt = {
  readonly args: readonly CallArg[];
  readonly keywordSpan: Span;
  readonly kind: 'CommandCallStmt';
  readonly name: string;
  readonly nameSpan: Span;
  readonly resultTarget?: ResultTargetNode;
  readonly span: Span;
  readonly wait: boolean;
};

export type SendStmt = {
  readonly args: readonly CallArg[];
  readonly keywordSpan: Span;
  readonly kind: 'SendStmt';
  readonly message: string;
  readonly messageSpan: Span;
  readonly receiver: CompactExpr;
  readonly resultTarget?: ResultTargetNode;
  readonly span: Span;
  readonly wait: boolean;
};

export type AskStmt = {
  readonly args: readonly CallArg[];
  readonly grant: string;
  readonly grantSpan: Span;
  readonly keywordSpan: Span;
  readonly kind: 'AskStmt';
  readonly operation: string;
  readonly operationSpan: Span;
  readonly resultTarget?: ResultTargetNode;
  readonly span: Span;
  readonly wait: boolean;
};

export type TellStmt = {
  readonly args: readonly CallArg[];
  readonly grant: string;
  readonly grantSpan: Span;
  readonly keywordSpan: Span;
  readonly kind: 'TellStmt';
  readonly operation: string;
  readonly operationSpan: Span;
  readonly span: Span;
};

export type WaitStmt = {
  readonly duration: CompactExpr;
  readonly keywordSpan: Span;
  readonly kind: 'WaitStmt';
  readonly span: Span;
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
  | AskExpr
  | BinaryExpr
  | BoolExpr
  | CallExpr
  | IndexExpr
  | IsExpr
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

export type AskExpr = {
  readonly args: readonly CallArg[];
  readonly grant: string;
  readonly grantSpan: Span;
  readonly keywordSpan: Span;
  readonly kind: 'AskExpr';
  readonly operation: string;
  readonly operationSpan: Span;
  readonly span: Span;
};

export type IsExpr = {
  readonly expr: CompactExpr;
  readonly kind: 'IsExpr';
  readonly negated?: boolean;
  readonly opSpan: Span;
  readonly shape: ParamShapeRef;
  readonly span: Span;
};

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
