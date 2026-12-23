// The Lints of several sources together, as the language server reports them.
import { parseSourceRecovering } from '@northtalk/ts';
import { sorted, type HostManifest } from './lint';
import { analyzeWorkspace, type WorkspaceSource } from './lsp/workspace';

/**
 * Lint these sources as one program, by URI. A source with a `library` name is
 * that Library, in place of the manifest's copy, so no two may share one.
 * Nothing is loaded, so no source's code runs.
 */
export const lintWorkspace = (
  sources: readonly WorkspaceSource[],
  manifest: HostManifest | null,
) => {
  const all = analyzeWorkspace(sources, manifest, { load: false });
  return new Map(
    sources.map(({ text, uri }) => [
      uri,
      {
        lints: sorted([...all.get(uri)!.lints]),
        diagnostics: parseSourceRecovering(text).diagnostics,
      },
    ]),
  );
};
