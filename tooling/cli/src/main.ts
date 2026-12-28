#!/usr/bin/env bun
// The `northtalk` command (chapter 12, Tooling). The REPL's interface and
// formatting and Lints are outside parity; Session output and recording aren't.
import { realpathSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { format } from './format';
import { lintFiles } from './lint';
import { lsp } from './lsp';
import { replay } from './replay';
import { transpileFile } from './transpile';

const usage = `Usage:
  northtalk [--port <n>] [--listen [tls://|tcp://|ws://]<host:port>] [--peer <name=tls://host:port#key>]… [--peer-key <file>] <file.talk|file.nt> [args…]
                                          run a Script: Deliver start args
  northtalk transpile [--manifest <file>] <file.nt> [-o <file.talk>]
                                          translate a Compact Script to .talk
  northtalk debug <script> [--trace <file>] live debugger in a Bun Host
  northtalk debug --trace <file> [--setup <file>]
                                          replay debugger (case.toml by default)
  northtalk lsp                           language server over stdio
  northtalk [repl] [--transcript <file>]   start a REPL session
  northtalk replay <transcript> [--trace <file>]
                                          replay a Session Transcript
  northtalk fmt [--check] [--syntax talk|compact] [--stdin-filename <file>] <file>…
                                          format in place, or check layout
  northtalk fmt [--check] [--syntax talk|compact] [--stdin-filename <file>] -
                                          read source from stdin
  northtalk lint [--manifest <file>] <file>...
                                          print Lints
  northtalk test [--manifest <file>] [--only <text>] [--seed <n>] [--trials <n>] [<path>…]
                                          run Test Scripts and Transcripts
  northtalk test [--manifest <file>] --replay <test>:<choices> <file.test.talk>
                                          rerun a Property Test's failing input
  northtalk diff-save [--first] [--json] <a> <b>
                                          where two saves differ
  northtalk dump-save [--json] <save>      a save as a tree`;

const commands = new Set([
  'debug',
  'lsp',
  'repl',
  'replay',
  'fmt',
  'lint',
  'test',
  'diff-save',
  'dump-save',
  'transpile',
  'help',
]);

// A first argument that ends in `.talk` or `.nt`, or names an existing file
// and isn't a subcommand, is a Script to run (ADR 0126).
const isScriptFile = (arg: string | undefined): arg is string =>
  arg !== undefined &&
  !arg.startsWith('-') &&
  !commands.has(arg) &&
  (arg.endsWith('.talk') ||
    arg.endsWith('.nt') ||
    statSync(arg, { throwIfNoEntry: false })?.isFile() === true);

// What each option takes, when that isn't a file.
const optionValues = new Map([
  ['--only', 'some text'],
  ['--replay', 'the <test>:<choices> a failure printed'],
  ['--seed', 'a whole number'],
  ['--stdin-filename', 'a filename'],
  ['--syntax', 'talk or compact'],
  ['--trials', 'a whole number'],
]);

const portOf = (value: string | undefined): number => {
  const port = Number(value);
  if (!/^\d+$/u.test(value ?? '') || port > 65_535) {
    throw new Error(`--port needs a port from 0 to 65535, not ${value}`);
  }
  return port;
};

// The Runner's flags, each with a value, before the file (chapter 12).
const runnerFlags = new Set(['--port', '--listen', '--peer', '--peer-key']);

const main = async (args: string[]): Promise<number> => {
  let runs = 0;
  while (runnerFlags.has(args[runs] ?? '') && runs + 1 < args.length) {
    runs += 2;
  }
  if (isScriptFile(args[runs])) {
    const flags = (name: string) =>
      args
        .slice(0, runs)
        .flatMap((arg, i) =>
          i % 2 === 0 && arg === name ? [args[i + 1]!] : [],
        );
    const env = process.env['PORT'];
    const given = flags('--port').at(-1);
    const port =
      given !== undefined ? portOf(given) : env ? portOf(env) : undefined;
    const { runScript } = await import('./run');
    const { parseListen, parsePeerFlag } = await import('./peers');
    const listen = flags('--listen').at(-1);
    const key = flags('--peer-key').at(-1);
    return runScript({
      file: args[runs]!,
      args: args.slice(runs + 1),
      ...(port === undefined ? {} : { port }),
      peers: {
        remotes: new Map(flags('--peer').map(parsePeerFlag)),
        ...(listen === undefined ? {} : { listen: parseListen(listen) }),
        ...(key === undefined ? {} : { keyFile: key }),
      },
    });
  }
  const [command = 'repl', ...rest] = args[0]?.startsWith('--')
    ? ['repl', ...args]
    : args;
  const option = (name: string): string | undefined => {
    const i = rest.indexOf(name);
    if (i < 0) {
      return undefined;
    }
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`${name} needs ${optionValues.get(name) ?? 'a file'}`);
    }
    rest.splice(i, 2);
    return value;
  };
  if (command === 'debug') {
    const trace = option('--trace');
    const setup = option('--setup');
    if (trace && rest.length === 0) {
      const { debugTrace } = await import('./debug-replay');
      return debugTrace(trace, setup);
    }
    if (setup) {
      throw new Error('--setup is for Trace replay');
    }
    if (rest.length !== 1 || rest[0]!.startsWith('-')) {
      throw new Error(usage);
    }
    const { debugScript } = await import('./debug');
    return debugScript(rest[0]!, trace);
  }
  if (command === 'lsp') {
    if (rest.length) {
      throw new Error(usage);
    }
    return lsp();
  }
  if (command === 'repl') {
    const transcript = option('--transcript');
    if (rest.length) {
      throw new Error(usage);
    }
    const { repl } = await import('./repl');
    return repl({ transcript });
  }
  if (command === 'fmt') {
    const syntaxArg = option('--syntax');
    const stdinFilename = option('--stdin-filename');
    if (
      syntaxArg !== undefined &&
      syntaxArg !== 'talk' &&
      syntaxArg !== 'compact'
    ) {
      throw new Error(`--syntax must be talk or compact, not ${syntaxArg}`);
    }
    const check = rest.includes('--check');
    const files = rest.filter(arg => arg !== '--check');
    if (
      !files.length ||
      files.some(arg => arg.startsWith('-') && arg !== '-') ||
      files.filter(file => file === '-').length > 1
    ) {
      throw new Error(usage);
    }
    return format(files, check, {
      ...(syntaxArg === undefined ? {} : { syntax: syntaxArg }),
      ...(stdinFilename === undefined ? {} : { stdinFilename }),
    });
  }
  if (command === 'lint') {
    const manifest = option('--manifest');
    if (!rest.length || rest.some(arg => arg.startsWith('--'))) {
      throw new Error(usage);
    }
    return lintFiles(rest, manifest);
  }
  if (command === 'replay') {
    const trace = option('--trace');
    if (rest.length !== 1) {
      throw new Error(usage);
    }
    return replay(rest[0]!, { trace });
  }
  if (command === 'test') {
    const manifest = option('--manifest');
    const only = option('--only');
    const seed = option('--seed');
    const trials = option('--trials');
    const replayed = option('--replay');
    if (rest.some(arg => arg.startsWith('--'))) {
      throw new Error(usage);
    }
    const { runTests } = await import('./test');
    return await runTests(rest.length ? rest : ['.'], {
      manifest,
      only,
      seed,
      trials,
      replay: replayed,
    });
  }
  if (command === 'diff-save' || command === 'dump-save') {
    const flags = new Set(rest.filter(arg => arg.startsWith('-')));
    const files = rest.filter(arg => !arg.startsWith('-'));
    const allowed =
      command === 'diff-save' ? ['--first', '--json'] : ['--json'];
    if (
      [...flags].some(flag => !allowed.includes(flag)) ||
      files.length !== (command === 'diff-save' ? 2 : 1)
    ) {
      throw new Error(usage);
    }
    const saves = await import('./saves');
    const json = flags.has('--json');
    return command === 'diff-save'
      ? saves.diffSave(files[0]!, files[1]!, {
          first: flags.has('--first'),
          json,
        })
      : saves.dumpSave(files[0]!, json);
  }
  if (command === 'transpile') {
    const manifest = option('--manifest');
    let output: string | undefined;
    const files: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      if (arg === '-o' || arg === '--output') {
        const value = rest[i + 1];
        if (value === undefined || value.startsWith('-')) {
          throw new Error(`${arg} needs a file`);
        }
        if (output !== undefined) {
          throw new Error(usage);
        }
        output = value;
        i++;
      } else if (arg.startsWith('-')) {
        throw new Error(usage);
      } else {
        files.push(arg);
      }
    }
    if (files.length !== 1) {
      throw new Error(usage);
    }
    return transpileFile({
      file: files[0]!,
      ...(manifest === undefined ? {} : { manifest }),
      ...(output === undefined ? {} : { output }),
    });
  }
  if (command === 'help' || command === '--help' || command === '-h') {
    console.log(usage);
    return 0;
  }
  throw new Error(usage);
};

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 2;
  }
}
