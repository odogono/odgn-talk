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

export type BinarySizeExpr =
  | {
      readonly kind: 'BinSizeNumber';
      readonly raw: string;
      readonly span: Span;
    }
  | {
      readonly kind: 'BinSizePin';
      readonly name: string;
      readonly nameSpan: Span;
      readonly span: Span;
    }
  | {
      readonly kind: 'BinSizeName';
      readonly name: string;
      readonly span: Span;
    }
  | {
      readonly expr: CompactExpr;
      readonly kind: 'BinSizeParen';
      readonly span: Span;
    };

export type BinaryFieldType =
  | {
      readonly byteOrder?: 'big' | 'little';
      readonly intType: string;
      readonly kind: 'BinIntType';
      readonly span: Span;
    }
  | {
      readonly asText?: boolean;
      readonly kind: 'BinSizeType';
      readonly size: BinarySizeExpr;
      readonly span: Span;
      readonly unit: 'bit' | 'bits' | 'byte' | 'bytes';
    };

export type BinaryPatternField =
  | {
      readonly asText?: boolean;
      readonly binding?: string;
      readonly bindingSpan?: Span;
      readonly kind: 'BinRestField';
      readonly span: Span;
    }
  | {
      readonly kind: 'BinNumberField';
      readonly raw: string;
      readonly span: Span;
    }
  | {
      readonly kind: 'BinStringField';
      readonly literal: StringExpr;
      readonly span: Span;
    }
  | {
      readonly fieldType: BinaryFieldType;
      readonly kind: 'BinTypedField';
      readonly name: string;
      readonly nameSpan: Span;
      readonly span: Span;
    };

export type BinaryPattern = {
  readonly fields: readonly BinaryPatternField[];
  readonly kind: 'BinaryPattern';
  readonly span: Span;
};

export type CompactPattern =
  | BinaryPattern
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
    }
  | {
      readonly kind: 'PathPattern';
      readonly path: PathExpr;
      readonly pattern?: CompactPattern;
      readonly span: Span;
    }
  | {
      readonly kind: 'TextPatternPattern';
      readonly pattern: TextPatternExpr;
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

export type HandlerModifier =
  | {
      readonly kind: 'deciding' | 'dropping' | 'queued' | 'replacing';
      readonly span: Span;
    }
  | {
      readonly kind: 'during';
      readonly name: string;
      readonly nameSpan: Span;
      readonly span: Span;
    };

export type OnDecl = {
  readonly body: readonly CompactStmt[];
  readonly closeBraceSpan: Span;
  readonly docs: readonly DocCommentLine[];
  readonly fallback?: boolean;
  readonly finallyBody?: readonly CompactStmt[];
  readonly finallyCloseBraceSpan?: Span;
  readonly finallyKeywordSpan?: Span;
  readonly guard?: CompactExpr;
  readonly kind: 'OnDecl';
  readonly modifiers?: readonly HandlerModifier[];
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

export type ChunkKind =
  'byte' | 'character' | 'code point' | 'element' | 'item' | 'line' | 'word';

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
    }
  | {
      readonly bracketSpan: Span;
      readonly chunkKind: ChunkKind;
      readonly delimiter?: CompactExpr;
      readonly end?: CompactExpr;
      readonly index?: CompactExpr;
      readonly isSlice: boolean;
      readonly kind: 'ChunkStep';
      readonly span: Span;
      readonly start?: CompactExpr;
    }
  | {
      readonly atSpan: Span;
      readonly kind: 'PathStep';
      readonly path: CompactExpr;
      readonly span: Span;
    };

export type AssignTarget = {
  readonly kind: 'AssignTarget';
  readonly root: string;
  readonly rootSpan: Span;
  readonly span: Span;
  readonly steps: readonly TargetStep[];
  readonly targetRoot?: boolean;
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
  | ChooseOfferStmt
  | CommandCallStmt
  | ContinueStmt
  | DeleteStmt
  | ForStmt
  | IfStmt
  | LetStmt
  | LoopStmt
  | MatchStmt
  | PassStmt
  | PrependStmt
  | RepeatStmt
  | ReplaceStmt
  | ReturnStmt
  | SayStmt
  | SendStmt
  | SetStmt
  | TellBlockStmt
  | TellStmt
  | ThrowStmt
  | TimeoutBlockStmt
  | TryStmt
  | UntilStmt
  | VetoStmt
  | WaitBlockStmt
  | WaitEventStmt
  | WaitJoinStmt
  | WaitStmt
  | WhileStmt;

export type PassStmt = {
  readonly fallback?: boolean;
  readonly keywordSpan: Span;
  readonly kind: 'PassStmt';
  readonly labels?: readonly { readonly name: string; readonly span: Span }[];
  readonly message?: string;
  readonly messageSpan?: Span;
  readonly span: Span;
};

export type VetoStmt = {
  readonly keywordSpan: Span;
  readonly kind: 'VetoStmt';
  readonly span: Span;
  readonly value?: CompactExpr;
};

export type OfferClause = {
  readonly body: readonly CompactStmt[];
  readonly closeBraceSpan: Span;
  readonly keywordSpan: Span;
  readonly name: string;
  readonly nameSpan: Span;
  readonly params: readonly { readonly name: string; readonly span: Span }[];
  readonly span: Span;
};

export type CatchClause = {
  readonly beforeUnwind?: boolean;
  readonly body: readonly CompactStmt[];
  readonly closeBraceSpan: Span;
  readonly guard?: CompactExpr;
  readonly keywordSpan: Span;
  readonly pattern: CompactPattern;
  readonly span: Span;
};

export type TryStmt = {
  readonly body: readonly CompactStmt[];
  readonly catches: readonly CatchClause[];
  readonly closeBraceSpan: Span;
  readonly finallyBody?: readonly CompactStmt[];
  readonly finallyCloseBraceSpan?: Span;
  readonly finallyKeywordSpan?: Span;
  readonly keywordSpan: Span;
  readonly kind: 'TryStmt';
  readonly offers: readonly OfferClause[];
  readonly span: Span;
};

export type ChooseOfferStmt = {
  readonly args: readonly CompactExpr[];
  readonly hasParens: boolean;
  readonly keywordSpan: Span;
  readonly kind: 'ChooseOfferStmt';
  readonly name: string;
  readonly nameSpan: Span;
  readonly span: Span;
};

export type WaitEventPattern = {
  readonly name: string;
  readonly nameSpan: Span;
  readonly params: readonly OnParamNode[];
  readonly span: Span;
};

export type WaitJoinStmt = {
  readonly body: readonly CompactStmt[];
  readonly closeBraceSpan: Span;
  readonly keywordSpan: Span;
  readonly kind: 'WaitJoinStmt';
  readonly mode: 'all' | 'each' | 'first';
  readonly resultTarget?: ResultTargetNode;
  readonly span: Span;
};

export type WaitEventStmt = {
  readonly event: WaitEventPattern;
  readonly from?: CompactExpr;
  readonly guard?: CompactExpr;
  readonly keywordSpan: Span;
  readonly kind: 'WaitEventStmt';
  readonly resultTarget?: ResultTargetNode;
  readonly span: Span;
  readonly timeout?: CompactExpr;
};

export type WaitBlockBranch =
  | {
      readonly arrowSpan: Span;
      readonly body: readonly CompactStmt[];
      readonly event: WaitEventPattern;
      readonly from?: CompactExpr;
      readonly guard?: CompactExpr;
      readonly kind: 'WaitEventBranch';
      readonly span: Span;
    }
  | {
      readonly arrowSpan: Span;
      readonly body: readonly CompactStmt[];
      readonly duration: CompactExpr;
      readonly kind: 'WaitAfterBranch';
      readonly span: Span;
    };

export type WaitBlockStmt = {
  readonly branches: readonly WaitBlockBranch[];
  readonly closeBraceSpan: Span;
  readonly keywordSpan: Span;
  readonly kind: 'WaitBlockStmt';
  readonly resultTarget?: ResultTargetNode;
  readonly span: Span;
};

export type TimeoutBlockStmt = {
  readonly body: readonly CompactStmt[];
  readonly closeBraceSpan: Span;
  readonly duration: CompactExpr;
  readonly keywordSpan: Span;
  readonly kind: 'TimeoutBlockStmt';
  readonly span: Span;
};

export type TellOpLine = {
  readonly args: readonly CallArg[];
  readonly operation: string;
  readonly operationSpan: Span;
  readonly resultTarget?: ResultTargetNode;
  readonly span: Span;
  readonly wait: boolean;
};

export type TellBlockStmt = {
  readonly closeBraceSpan: Span;
  readonly grant: string;
  readonly grantSpan: Span;
  readonly keywordSpan: Span;
  readonly kind: 'TellBlockStmt';
  readonly lines: readonly TellOpLine[];
  readonly span: Span;
};

export type LetStmt = {
  readonly keywordSpan: Span;
  readonly kind: 'LetStmt';
  readonly pattern: CompactPattern;
  readonly span: Span;
  readonly value: CompactExpr;
};

export type MatchArm = {
  readonly arrowSpan: Span;
  readonly body: readonly CompactStmt[];
  readonly contains?: boolean;
  readonly guard?: CompactExpr;
  readonly kind: 'MatchArm';
  readonly pattern: CompactPattern;
  readonly span: Span;
};

export type MatchStmt = {
  readonly arms: readonly MatchArm[];
  readonly closeBraceSpan: Span;
  readonly ignoringCase?: boolean;
  readonly keywordSpan: Span;
  readonly kind: 'MatchStmt';
  readonly span: Span;
  readonly subject: CompactExpr;
};

export type ReplaceStmt = {
  readonly first: boolean;
  readonly ignoringCase?: boolean;
  readonly keywordSpan: Span;
  readonly kind: 'ReplaceStmt';
  readonly pattern: CompactExpr;
  readonly replacement: CompactExpr;
  readonly span: Span;
  readonly target: AssignTarget;
};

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
  readonly computedMessage?: CompactExpr;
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

export type CollectingClause = {
  readonly expr: CompactExpr;
  readonly keywordSpan: Span;
  readonly span: Span;
  readonly target: string;
  readonly targetSpan: Span;
};

export type ForStmt = {
  readonly binding: ForBinding;
  readonly body: readonly CompactStmt[];
  readonly closeBraceSpan: Span;
  readonly collecting?: CollectingClause;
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
  readonly collecting?: CollectingClause;
  readonly cond: CompactExpr;
  readonly counting?: CountingClause;
  readonly keywordSpan: Span;
  readonly kind: 'WhileStmt';
  readonly span: Span;
};

export type UntilStmt = {
  readonly body: readonly CompactStmt[];
  readonly closeBraceSpan: Span;
  readonly collecting?: CollectingClause;
  readonly cond: CompactExpr;
  readonly counting?: CountingClause;
  readonly keywordSpan: Span;
  readonly kind: 'UntilStmt';
  readonly span: Span;
};

export type RepeatStmt = {
  readonly body: readonly CompactStmt[];
  readonly closeBraceSpan: Span;
  readonly collecting?: CollectingClause;
  readonly count: CompactExpr;
  readonly counting?: CountingClause;
  readonly keywordSpan: Span;
  readonly kind: 'RepeatStmt';
  readonly span: Span;
};

export type LoopStmt = {
  readonly body: readonly CompactStmt[];
  readonly closeBraceSpan: Span;
  readonly collecting?: CollectingClause;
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
  readonly resultTarget?: ResultTargetNode;
  readonly span: Span;
  readonly wait?: boolean;
  readonly waitKeywordSpan?: Span;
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
  | 'not in'
  | 'contains'
  | 'begins with'
  | 'ends with'
  | 'comes before'
  | 'comes after'
  | '&&'
  | '||'
  | '??';

export type UnaryOp = '-' | '!';

export type CompactExpr =
  | AsExpr
  | AskExpr
  | BinaryBuildExpr
  | BinaryExpr
  | BoolExpr
  | CallExpr
  | CanBeExpr
  | ChunkExpr
  | ComprehensionExpr
  | EveryMatchExpr
  | IndexExpr
  | IsExpr
  | LambdaExpr
  | ListExpr
  | MapExpr
  | MatchesExpr
  | MemberExpr
  | NameExpr
  | NothingExpr
  | NumberExpr
  | ParenExpr
  | PathAccessExpr
  | PathExpr
  | PinExpr
  | RangeExpr
  | ReplaceExpr
  | SliceExpr
  | StringExpr
  | TargetExpr
  | TemplateExpr
  | TernaryExpr
  | TextPatternExpr
  | UnaryExpr;

export type BinaryBuildField = {
  readonly fieldType?: BinaryFieldType;
  readonly span: Span;
  readonly value: CompactExpr;
};

export type BinaryBuildExpr = {
  readonly fields: readonly BinaryBuildField[];
  readonly kind: 'BinaryBuildExpr';
  readonly span: Span;
};

export type CanBeExpr = {
  readonly expr: CompactExpr;
  readonly kind: 'CanBeExpr';
  readonly opSpan: Span;
  readonly shape: ParamShapeRef;
  readonly span: Span;
};

export type TargetExpr = {
  readonly kind: 'TargetExpr';
  readonly span: Span;
};

export type PinExpr = {
  readonly kind: 'PinExpr';
  readonly name: string;
  readonly nameSpan: Span;
  readonly span: Span;
};

export type AsExpr = {
  readonly expr: CompactExpr;
  readonly isUnit: boolean;
  readonly kind: 'AsExpr';
  readonly opSpan: Span;
  readonly span: Span;
  readonly target: string;
  readonly targetSpan: Span;
};

export type ComprehensionExpr = {
  readonly binding: ForBinding;
  readonly expr: CompactExpr;
  readonly filter?: CompactExpr;
  readonly indexBinding?: { readonly name: string; readonly span: Span };
  readonly iterable: CompactExpr;
  readonly kind: 'ComprehensionExpr';
  readonly span: Span;
  readonly step?: CompactExpr;
};

export type ChunkExpr = {
  readonly bracketSpan: Span;
  readonly chunkKind: ChunkKind;
  readonly delimiter?: CompactExpr;
  readonly end?: CompactExpr;
  readonly index?: CompactExpr;
  readonly isSlice: boolean;
  readonly kind: 'ChunkExpr';
  readonly span: Span;
  readonly start?: CompactExpr;
  readonly target: CompactExpr;
};

export type PathSegmentNode =
  | {
      readonly kind: 'PathKey';
      readonly quoted: boolean;
      readonly span: Span;
      readonly value: string;
    }
  | { readonly kind: 'PathIndex'; readonly raw: string; readonly span: Span }
  | {
      readonly expr: CompactExpr;
      readonly kind: 'PathHole';
      readonly span: Span;
    }
  | {
      readonly expr: CompactExpr;
      readonly kind: 'PathSplice';
      readonly span: Span;
    };

export type PathExpr = {
  readonly kind: 'PathExpr';
  readonly segments: readonly PathSegmentNode[];
  readonly span: Span;
};

export type PathAccessExpr = {
  readonly atSpan: Span;
  readonly kind: 'PathAccessExpr';
  readonly path: CompactExpr;
  readonly span: Span;
  readonly target: CompactExpr;
};

export type TextPatternModifier = 'ignoring case' | 'lazily' | `as ${string}`;

export type TextPatternAtom =
  | {
      readonly kind: 'PatLiteral';
      readonly literal: StringExpr;
      readonly span: Span;
    }
  | {
      readonly kind: 'PatKeyword';
      readonly span: Span;
      readonly word: string;
    }
  | {
      readonly kind: 'PatClass';
      readonly span: Span;
      readonly text: string;
    }
  | {
      readonly kind: 'PatAnchor';
      readonly span: Span;
      readonly text: string;
    }
  | {
      readonly kind: 'PatTyped';
      readonly span: Span;
      readonly text: string;
    }
  | {
      readonly inner: TextPatternAtom;
      readonly kind: 'PatRepeat';
      readonly mode: 'one or more of' | 'optional' | 'zero or more of';
      readonly span: Span;
    }
  | {
      readonly count: string;
      readonly inner: TextPatternAtom;
      readonly kind: 'PatCount';
      readonly span: Span;
    }
  | {
      readonly items: readonly TextPatternAlt[];
      readonly kind: 'PatGroup';
      readonly span: Span;
    }
  | {
      readonly expr: CompactExpr;
      readonly kind: 'PatSplice';
      readonly span: Span;
    }
  | {
      readonly body: TextPatternAlt;
      readonly kind: 'PatCapture';
      readonly name: string;
      readonly nameSpan: Span;
      readonly span: Span;
    };

export type TextPatternElem = {
  readonly atom: TextPatternAtom;
  readonly modifiers: readonly TextPatternModifier[];
  readonly span: Span;
};

export type TextPatternAlt = {
  readonly branches: readonly TextPatternElem[];
  readonly span: Span;
};

export type TextPatternExpr = {
  readonly items: readonly TextPatternAlt[];
  readonly kind: 'TextPatternExpr';
  readonly span: Span;
};

export type MatchesExpr = {
  readonly ignoringCase?: boolean;
  readonly kind: 'MatchesExpr';
  readonly opSpan: Span;
  readonly pattern: CompactExpr;
  readonly span: Span;
  readonly target: CompactExpr;
};

export type EveryMatchExpr = {
  readonly ignoringCase?: boolean;
  readonly kind: 'EveryMatchExpr';
  readonly pattern: CompactExpr;
  readonly span: Span;
  readonly target: CompactExpr;
};

export type ReplaceExpr = {
  readonly first: boolean;
  readonly ignoringCase?: boolean;
  readonly keywordSpan: Span;
  readonly kind: 'ReplaceExpr';
  readonly pattern: CompactExpr;
  readonly replacement: CompactExpr;
  readonly span: Span;
  readonly target: CompactExpr;
};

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
  readonly ignoringCase?: boolean;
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
