// Reachable Operations in the editor (#2634): what a function or Handler may
// call, where it may suspend, what it sends, and what can't be followed.
import {
  fallbackName,
  reachableFrom,
  type Gap,
  type Reached,
  type ReachUnit,
} from '../reachable';
import { commandSelectors, type HostManifest } from './manifest';
import { rangeAt } from './protocol';
import type { Analysis, WorkspaceSnapshot } from './workspace';

const units = new WeakMap<Analysis, ReachUnit>();
const unitOf = (analysis: Analysis): ReachUnit => {
  let unit = units.get(analysis);
  if (!unit) {
    const { checked, document, syntax } = analysis;
    const work = [syntax];
    let broken = false;
    while (work.length && !broken) {
      const node = work.pop()!;
      broken = node.rule === 'Error';
      for (const c of node.children) {
        if (c.kind === 'node') {
          work.push(c);
        }
      }
    }
    const file = document.uri.split('/').at(-1)!;
    let label = file;
    try {
      label = decodeURIComponent(file);
    } catch {
      // A URI need not be well escaped; show it as it is.
    }
    unit = {
      broken,
      label,
      maySuspend: checked.tree.maySuspend ?? [],
      root: checked.tree.root,
      text: document.text,
    };
    units.set(analysis, unit);
  }
  return unit;
};

const via = ({ path, value }: Pick<Reached, 'path' | 'value'>) =>
  `${value ? ', in a Function Value' : ''}${path.length ? `, via ${path.join(' → ')}` : ''}`;

/**
 * Hover text for what the declaration `name` of `home` may do. A Handler
 * that calls nothing says so; a function with nothing to list gives nothing.
 */
export const reachableText = (
  all: WorkspaceSnapshot,
  home: Analysis,
  kind: 'function' | 'handler',
  name: string,
  manifest: HostManifest | null,
): string | undefined => {
  const unit = unitOf(home);
  const found = reachableFrom(unit, kind, name, {
    command: selector => {
      const commands = [...(manifest?.grants ?? [])].flatMap(
        ([grant, operations]) =>
          [...operations.values()]
            .filter(op => op.command && commandSelectors(op).includes(selector))
            .map(op => ({ grant, operation: op.name })),
      );
      return commands.length === 1 ? commands[0] : undefined;
    },
    library: library => {
      const analysis = all.library(library);
      return analysis && unitOf(analysis);
    },
  });
  if (!found) {
    return undefined;
  }
  const { gaps, operations, points, sends } = found;
  const out: string[] = [];
  const list = (heading: string, lines: string[]) => {
    if (lines.length) {
      out.push(`${heading}:`, ...lines.map(line => `  ${line}`));
    }
  };
  list(
    'Operations',
    operations.map(o => {
      const errors =
        manifest?.grants.get(o.grant)?.get(o.operation)?.errors ?? [];
      return `${o.grant}.${o.operation}${via(o)}${errors.length ? ` (errors: ${errors.join(', ')})` : ''}`;
    }),
  );
  if (!operations.length && kind === 'handler') {
    out.push(gaps.length ? 'Operations: none found' : 'Operations: none');
  }
  // The checker decides whether, so this always agrees with the ⏸ mark.
  if (kind === 'handler' && unit.maySuspend.includes(name)) {
    const own = new Map<string, Set<number>>();
    const others = new Set<string>();
    for (const p of points) {
      if (p.path.length) {
        others.add(`${p.text}${via(p)}`);
      } else {
        own.set(p.text, (own.get(p.text) ?? new Set()).add(p.line));
      }
    }
    list('May suspend', [
      ...[...own].map(
        ([text, lines]) =>
          `${text} (${lines.size > 1 ? 'lines' : 'line'} ${[...lines].join(', ')})`,
      ),
      ...others,
      ...(points.length ? [] : ["in code that can't be followed"]),
    ]);
  }
  list(
    'Sends, not followed',
    sends.map(s => {
      // Only a Host Manifest says which Command Calls are Host Commands.
      const to =
        s.receiver === undefined
          ? `, up the Message Path${manifest ? '' : ', or a Host Command'}`
          : ` to ${s.receiver}`;
      return `${s.message}${to}${via(s)}`;
    }),
  );
  const where = (g: Gap) =>
    g.line === undefined
      ? ''
      : ` (${g.unit === unit ? '' : `${g.unit.label} `}line ${g.line})`;
  const more = gaps.map(g => `${g.reason}${where(g)}${via(g)}`);
  if (more.length === 1) {
    out.push(`May call more: ${more[0]}`);
  } else {
    list('May call more', more);
  }
  return out.length ? out.join('\n') : undefined;
};

/** Hover on `any message` in a Fallback Handler's head. */
export const fallbackHover = (
  all: WorkspaceSnapshot,
  analysis: Analysis,
  offset: number,
  manifest: HostManifest | null,
) => {
  for (const node of analysis.nodes) {
    if (node.rule !== 'Handler') {
      continue;
    }
    const [, any, message] = node.children;
    if (
      any?.kind !== 'token' ||
      any.text !== 'any' ||
      message?.kind !== 'token' ||
      offset < any.span.start ||
      offset >= message.span.end
    ) {
      continue;
    }
    const value = reachableText(
      all,
      analysis,
      'handler',
      fallbackName,
      manifest,
    );
    return value
      ? {
          contents: { kind: 'plaintext', value },
          range: rangeAt(
            analysis.document.text,
            any.span.start,
            message.span.end,
          ),
        }
      : null;
  }
  return null;
};
