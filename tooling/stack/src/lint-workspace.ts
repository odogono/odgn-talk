// The Lints of several sources together, as the language server reports them.
import { parseSourceRecovering } from '@northtalk/ts';
import type { HostManifest, Lint } from './lint';
import { analyzeWorkspace, type WorkspaceSource } from './lsp/workspace';

/**
 * Lint these sources as one program, by URI. A source with a `library` name is
 * that Library, in place of the manifest's copy, so no two may share one.
 */
export const lintWorkspace = (
  sources: readonly WorkspaceSource[],
  manifest: HostManifest | null,
) => {
  const all = analyzeWorkspace(sources, manifest);
  return new Map(
    sources.map(({ text, uri }) => [
      uri,
      {
        lints: [...all.get(uri)!.lints].sort(
          (a: Lint, b: Lint) =>
            a.span.start - b.span.start || a.id.localeCompare(b.id),
        ),
        diagnostics: parseSourceRecovering(text).diagnostics,
      },
    ]),
  );
};
