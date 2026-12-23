// Every I/O concern stays here; the shared Lint engine is browser-safe.
import { readFileSync, realpathSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readManifest } from '@northtalk/tooling/lint';
import { lintWorkspace } from '@northtalk/tooling/lint-workspace';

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
  const libraries = new Map<string, { file: string; uri: string }>();
  const sources = new Map<
    string,
    { library?: string; text: string; uri: string }
  >();
  // Read every file before printing: each one's advice depends on the others.
  const uris = files.map(file => {
    const uri = pathToFileURL(resolve(file)).href;
    if (sources.has(uri)) {
      return uri;
    }
    const name = file.endsWith('.talk') ? basename(file, '.talk') : '';
    const library = names.has(name) ? name : undefined;
    const other = library && libraries.get(library);
    if (other) {
      // One file, reached through a link, is no clash.
      if (realpathSync(other.file) === realpathSync(file)) {
        return other.uri;
      }
      throw new Error(
        `${other.file} and ${file} are both the Library ${library}`,
      );
    }
    sources.set(uri, {
      uri,
      text: readFileSync(file, 'utf8'),
      ...(library ? { library } : {}),
    });
    if (library) {
      libraries.set(library, { file, uri });
    }
    return uri;
  });
  const results = lintWorkspace([...sources.values()], manifest);
  let code = 0;
  for (const [i, file] of files.entries()) {
    const result = results.get(uris[i]!)!;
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
