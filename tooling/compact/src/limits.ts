// Safety bounds enforced on untrusted Compact source before runtime Fuel exists.

export const TRANSPILER_VERSION = '0.1.0-m2';

export type TranspileLimits = {
  /** Maximum AST nesting depth (blocks, parens, brackets, expressions, holes). */
  readonly maxDepth: number;
  /** Maximum AST nodes constructed during parsing. */
  readonly maxNodes: number;
  /** Maximum generated output length in UTF-8 bytes. */
  readonly maxOutputBytes: number;
  /** Maximum output-to-input byte expansion ratio (above outputRatioFloor). */
  readonly maxOutputRatio: number;
  /** Maximum input source length in UTF-8 bytes. */
  readonly maxSourceBytes: number;
  /** Maximum tokens emitted by the lexer. */
  readonly maxTokens: number;
  /** Small-input floor in bytes before maxOutputRatio applies. */
  readonly outputRatioFloor: number;
};

export const DEFAULT_LIMITS: TranspileLimits = Object.freeze({
  maxSourceBytes: 1_048_576,
  maxTokens: 100_000,
  maxDepth: 64,
  maxNodes: 100_000,
  maxOutputBytes: 4_194_304,
  maxOutputRatio: 64,
  outputRatioFloor: 16_384,
});

export const resolveLimits = (
  overrides?: Partial<TranspileLimits>,
): TranspileLimits => ({
  maxSourceBytes: overrides?.maxSourceBytes ?? DEFAULT_LIMITS.maxSourceBytes,
  maxTokens: overrides?.maxTokens ?? DEFAULT_LIMITS.maxTokens,
  maxDepth: overrides?.maxDepth ?? DEFAULT_LIMITS.maxDepth,
  maxNodes: overrides?.maxNodes ?? DEFAULT_LIMITS.maxNodes,
  maxOutputBytes: overrides?.maxOutputBytes ?? DEFAULT_LIMITS.maxOutputBytes,
  maxOutputRatio: overrides?.maxOutputRatio ?? DEFAULT_LIMITS.maxOutputRatio,
  outputRatioFloor:
    overrides?.outputRatioFloor ?? DEFAULT_LIMITS.outputRatioFloor,
});

/** Exact UTF-8 byte length of a validated Unicode scalar string. */
export const utf8ByteLength = (text: string): number => {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x8_00) {
      bytes += 2;
    } else if (code >= 0xd8_00 && code <= 0xdb_ff) {
      bytes += 4;
      i++;
    } else {
      bytes += 3;
    }
  }
  return bytes;
};
