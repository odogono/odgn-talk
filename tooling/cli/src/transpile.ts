// `northtalk transpile [--manifest <file>] <file.nt> [-o <file.talk>]`
// Runtime-neutral: node:* APIs only, so it runs under Bun and in the Node build.
import { readFileSync, writeFileSync } from 'node:fs';
import { formatDiagnostic, transpile } from '@northtalk/compact';

export type TranspileCommandOptions = {
  readonly file: string;
  readonly manifest?: string;
  readonly output?: string;
};

/** Transpiles a Compact `.nt` file to stdout or `-o <file>`. */
export const transpileFile = (options: TranspileCommandOptions): number => {
  let source: string;
  try {
    source = readFileSync(options.file, 'utf8');
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 2;
  }

  let manifestText: string | undefined;
  if (options.manifest !== undefined) {
    try {
      manifestText = readFileSync(options.manifest, 'utf8');
    } catch (error) {
      process.stderr.write(
        `${error instanceof Error ? error.message : String(error)}\n`,
      );
      return 2;
    }
  }

  const result = transpile(source, {
    filename: options.file,
    ...(manifestText === undefined ? {} : { manifest: manifestText }),
  });

  if (!result.ok) {
    for (const diagnostic of result.diagnostics) {
      process.stderr.write(`${formatDiagnostic(diagnostic, options.file)}\n`);
    }
    return result.diagnostics.some(d => d.code === 'invalid manifest') ? 2 : 1;
  }

  if (options.output !== undefined) {
    try {
      writeFileSync(options.output, result.source, 'utf8');
    } catch (error) {
      process.stderr.write(
        `${error instanceof Error ? error.message : String(error)}\n`,
      );
      return 2;
    }
  } else {
    process.stdout.write(result.source);
  }
  return 0;
};
