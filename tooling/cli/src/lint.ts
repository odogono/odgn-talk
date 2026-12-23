// Every I/O concern stays here; the shared Lint engine is browser-safe.
import { readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readManifest } from '@northtalk/tooling/lint';
import { lintWorkspace } from '@northtalk/tooling/lint-workspace';

const uriOf = (file: string) => pathToFileURL(resolve(file)).href;

export const lintFiles = (
  files: readonly string[],
  manifestFile?: string,
): number => {
  const manifest = manifestFile
    ? readManifest(readFileSync(manifestFile, 'utf8'))
    : null;
  // As in the language server, a file is a Library only when the manifest has
  // one of its name, whose source it replaces (#2640).
  const names = new Set(manifest?.libraries.map(library => library.name));
  const libraries = new Map<string, string>();
  const sources = new Map<
    string,
    { library?: string; text: string; uri: string }
  >();
  // Read every file before printing: each one's advice depends on the others.
  for (const file of files) {
    const uri = uriOf(file);
    if (sources.has(uri)) {
      continue;
    }
    const name = file.endsWith('.talk') ? basename(file, '.talk') : '';
    const library = names.has(name) ? name : undefined;
    if (library) {
      const other = libraries.get(library);
      if (other) {
        throw new Error(`${other} and ${file} are both the Library ${library}`);
      }
      libraries.set(library, file);
    }
    sources.set(uri, {
      uri,
      text: readFileSync(file, 'utf8'),
      ...(library ? { library } : {}),
    });
  }
  const results = lintWorkspace([...sources.values()], manifest);
  let code = 0;
  for (const file of files) {
    const result = results.get(uriOf(file))!;
    for (const { error } of result.diagnostics) {
      console.error(
        `${file}:${error.tok.line}:${error.tok.col}: ${error.code}: ${error.message}`,
      );
      code = 1;
    }
    for (const item of result.lints) {
      console.log(
        `${file}:${item.span.line}:${item.span.col}: ${item.level} [${item.id}] ${item.message}`,
      );
    }
  }
  // Advice never changes loading or the exit status. Syntax errors are separate.
  return code;
};
