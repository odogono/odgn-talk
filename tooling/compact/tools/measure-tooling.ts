// Reproducible tooling latency and bundle-size benchmark for TOOLING-EVIDENCE.md.
// Run from repo root after `bun run --cwd tooling/compact build`:
//   bun tooling/compact/tools/measure-tooling.ts
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { formatCompact, mapGeneratedPosition, transpile } from '../src/index';
import { readManifest } from '../../stack/src/lsp/manifest';
import { analyzeWorkspace } from '../../stack/src/lsp/workspace';

const repoRoot = resolve(import.meta.dir, '../../..');

const BASELINE_16_LINE = `/// Representative 16-line Compact Script
state clicks = 0
const limit = 10

fn pickIndex() {
  return 1
}

on start(args) {
  add = 10
  tags = ["idle", "active", "done"]
  tag = tags[pickIndex()]
  clicks += 1
  say(\`\${tag}:\${clicks + add}\`)
}
`;

const RULES_36_LINE = `state delivered = 0
state failed = []

on event({type: kind, data}) {
  rule = ask rules.match(kind)
  if rule is nothing {
    ask rules.record(kind, "ignored")
    return {status: "ignored"}
  }
  attempts = 0
  loop {
    attempts += 1
    try {
      res = wait ask outbound.post(rule.target, data)
      if res.status >= 200 && res.status < 300 {
        delivered += 1
        ask rules.record(kind, \`delivered:\${res.status}\`)
        return {status: "delivered", code: res.status}
      }
      if res.status >= 500 && attempts < 2 {
        wait 1 s
        continue
      }
      append kind to failed
      ask rules.record(kind, \`rejected:\${res.status}\`)
      return {status: "rejected", code: res.status}
    } catch {code} {
      if code == "refused" && attempts < 2 {
        wait 1 s
        continue
      }
      append kind to failed
      ask rules.record(kind, \`error:\${code}\`)
      return {status: "error", code}
    }
  }
}
`;

const measureMeanMs = (fn: () => void, iters: number): number => {
  const warmup = Math.min(20, iters);
  for (let i = 0; i < warmup; i++) {
    fn();
  }
  const start = performance.now();
  for (let i = 0; i < iters; i++) {
    fn();
  }
  return (performance.now() - start) / iters;
};

const manifestJson = JSON.parse(
  readFileSync(
    resolve(repoRoot, 'impl/ts/examples/webhooks/webhooks.talk-manifest.json'),
    'utf8',
  ),
);
const lspManifest = readManifest(manifestJson);

// Measure cold analyzeWorkspace FIRST before any prior analyzeWorkspace call warms caches.
const coldBaselineStart = performance.now();
const coldBaselineRes = analyzeWorkspace([
  {
    uri: 'file:///w/sample.nt',
    text: BASELINE_16_LINE,
    syntax: 'compact',
    version: 1,
  },
]);
const coldBaselineMs = performance.now() - coldBaselineStart;
if ((coldBaselineRes.get('file:///w/sample.nt')?.diagnostics.length ?? 1) > 0) {
  throw new Error('baseline script produced unexpected diagnostics');
}

const distBytes = readFileSync(
  resolve(repoRoot, 'tooling/compact/dist/index.js'),
);
const gzBytes = gzipSync(distBytes);

const baselineFormatMs = measureMeanMs(() => {
  formatCompact(BASELINE_16_LINE);
}, 200);
const baselineTranspileMs = measureMeanMs(() => {
  transpile(BASELINE_16_LINE, { filename: 'sample.nt' });
}, 200);
const baselineCompiled = transpile(BASELINE_16_LINE, { filename: 'sample.nt' });
if (!baselineCompiled.ok) {
  throw new Error('baseline transpile failed');
}
const baselineMapUs =
  measureMeanMs(() => {
    mapGeneratedPosition(baselineCompiled.map, 8, 5);
  }, 5000) * 1000;
const warmBaselineAnalyzeMs = measureMeanMs(() => {
  analyzeWorkspace([
    {
      uri: 'file:///w/sample.nt',
      text: BASELINE_16_LINE,
      syntax: 'compact',
      version: 1,
    },
  ]);
}, 20);

const rulesFormatMs = measureMeanMs(() => {
  formatCompact(RULES_36_LINE);
}, 200);
const rulesTranspileMs = measureMeanMs(() => {
  transpile(RULES_36_LINE, { filename: 'rules.nt', manifest: manifestJson });
}, 200);
const rulesCompiled = transpile(RULES_36_LINE, {
  filename: 'rules.nt',
  manifest: manifestJson,
});
if (!rulesCompiled.ok) {
  throw new Error('rules.nt transpile failed');
}
const rulesMapUs =
  measureMeanMs(() => {
    mapGeneratedPosition(rulesCompiled.map, 14, 7);
  }, 5000) * 1000;
const firstRulesStart = performance.now();
const firstRulesRes = analyzeWorkspace(
  [
    {
      uri: 'file:///w/rules.nt',
      text: RULES_36_LINE,
      syntax: 'compact',
      version: 1,
    },
  ],
  lspManifest,
);
const firstRulesMs = performance.now() - firstRulesStart;
if ((firstRulesRes.get('file:///w/rules.nt')?.diagnostics.length ?? 1) > 0) {
  throw new Error('rules.nt produced unexpected diagnostics');
}
const warmRulesAnalyzeMs = measureMeanMs(() => {
  analyzeWorkspace(
    [
      {
        uri: 'file:///w/rules.nt',
        text: RULES_36_LINE,
        syntax: 'compact',
        version: 1,
      },
    ],
    lspManifest,
  );
}, 20);

process.stdout.write(
  `${JSON.stringify(
    {
      bundle: {
        rawBytes: distBytes.length,
        rawKB: Number((distBytes.length / 1024).toFixed(2)),
        gzipBytes: gzBytes.length,
        gzipKB: Number((gzBytes.length / 1024).toFixed(2)),
      },
      baseline16: {
        formatMs: Number(baselineFormatMs.toFixed(3)),
        transpileMs: Number(baselineTranspileMs.toFixed(3)),
        mapUs: Number(baselineMapUs.toFixed(3)),
        coldAnalyzeMs: Number(coldBaselineMs.toFixed(2)),
        warmAnalyzeMs: Number(warmBaselineAnalyzeMs.toFixed(2)),
      },
      rules36: {
        formatMs: Number(rulesFormatMs.toFixed(3)),
        transpileMs: Number(rulesTranspileMs.toFixed(3)),
        mapUs: Number(rulesMapUs.toFixed(3)),
        firstAnalyzeAfterStdlibMs: Number(firstRulesMs.toFixed(2)),
        warmAnalyzeMs: Number(warmRulesAnalyzeMs.toFixed(2)),
      },
    },
    null,
    2,
  )}\n`,
);
