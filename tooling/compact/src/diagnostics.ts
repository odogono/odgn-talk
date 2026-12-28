import type { Span } from './source';

export type CompactDiagnosticCode =
  | 'bad character'
  | 'bad path'
  | 'bad unit'
  | 'duplicate declaration'
  | 'empty interpolation'
  | 'invalid manifest'
  | 'invalid source'
  | 'invalid text delimiter'
  | 'invalid text escape'
  | 'invalid text indentation'
  | 'limit exceeded'
  | 'name clash'
  | 'not a container'
  | 'reserved public name'
  | 'unexpected token'
  | 'unknown operation'
  | 'unsupported syntax'
  | 'unterminated comment'
  | 'unterminated interpolation'
  | 'unterminated text';

export type CompactDiagnostic = {
  readonly code: CompactDiagnosticCode;
  readonly col: number;
  readonly filename?: string;
  readonly line: number;
  readonly message: string;
  readonly span: Span;
};

export const makeDiagnostic = (
  code: CompactDiagnosticCode,
  message: string,
  span: Span,
  filename?: string,
): CompactDiagnostic => ({
  code,
  message,
  line: span.start.line,
  col: span.start.col,
  span,
  ...(filename === undefined ? {} : { filename }),
});

/** Formats a diagnostic in CLI `file:line:col: code: message` style. */
export const formatDiagnostic = (
  diagnostic: CompactDiagnostic,
  fallbackFilename = '<input>',
): string => {
  const file = diagnostic.filename ?? fallbackFilename;
  const body = diagnostic.message.startsWith(diagnostic.code)
    ? diagnostic.message
    : `${diagnostic.code}: ${diagnostic.message}`;
  return `${file}:${diagnostic.line}:${diagnostic.col}: ${body}`;
};
