// Tab completion latency, as the desktop asks:
//
//   bun evals/complete-bench.ts [--runs 3] [--one-shot] [--cwd <repo>] <model>... -- <file>...
//
// Cuts each file at eight lines of code (half way along the line) and asks each model for the rest through one
// `cedia complete --serve`, one ask after another as a person pausing would; with --one-shot, also through a
// `cedia complete` process per ask, the way the desktop asked before --serve. Prints, per model and way: the median
// and 90th percentile from writing the ask to reading the answer, cedia's own `ms` (the model's part), how many
// answers start with what the line really had next, the errors and the cost. It calls the models: a few hundred
// short requests to cheap ones cost a few cents.
import { readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const BIN = join(import.meta.dir, '..', 'bin', 'cedia');
// The files follow `--`, which parseArgs would swallow, so they are split off first.
const argv = Bun.argv.slice(2);
const split = argv.indexOf('--');
const files = split < 0 ? [] : argv.slice(split + 1);
const { values, positionals: models } = parseArgs({ args: split < 0 ? argv : argv.slice(0, split), allowPositionals: true, options: { runs: { type: 'string' }, 'one-shot': { type: 'boolean' }, cwd: { type: 'string' } } });
if (!models.length || !files.length) {
  console.error('usage: bun evals/complete-bench.ts [--runs 3] [--one-shot] [--cwd <repo>] <model>... -- <file>...');
  process.exit(2);
}
const cwd = resolve(values.cwd ?? process.cwd());
const runs = Number(values.runs ?? 3);

type Spot = { file: string; text: string; line: number; column: number; want: string };
const spots: Spot[] = [];
for (const f of files) {
  const src = readFileSync(resolve(cwd, f), 'utf8');
  const lines = src.split('\n');
  const code = lines.map((_, i) => i).filter((i) => lines[i]!.trim().length > 25 && !/^\s*(\/\/|\*|#)/.test(lines[i]!));
  for (let k = 1; k <= 8 && code.length; k++) {
    const n = code[Math.floor((k / 9) * code.length)]!;
    const line = lines[n]!;
    const cut = Math.floor(line.length * 0.55);
    const text = [...lines.slice(0, n), line.slice(0, cut), ...lines.slice(n + 1)].join('\n');
    spots.push({ file: relative(cwd, resolve(cwd, f)), text, line: n + 1, column: cut + 1, want: line.slice(cut).trim() });
  }
}

type Row = { wall: number; ms?: number; hit: boolean; error?: string; cost: number };
type Answer = { text?: string; ms?: number; costUsd?: number; error?: string };
const hit = (got: string, want: string) => {
  const first = got.split('\n')[0]!.trim();
  return first.length > 0 && want.startsWith(first.slice(0, 12));
};
const row = (wall: number, a: Answer, s: Spot): Row => ({ wall, ...(a.ms !== undefined ? { ms: a.ms } : {}), hit: !a.error && hit(a.text ?? '', s.want), ...(a.error ? { error: a.error } : {}), cost: a.costUsd ?? 0 });

async function serve(model: string): Promise<Row[]> {
  const p = Bun.spawn([BIN, 'complete', '--serve', '--cwd', cwd, '--model', model], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' });
  const reader = p.stdout.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const next = async (): Promise<Answer> => {
    while (!buf.includes('\n')) {
      const r = await reader.read();
      if (r.done) throw new Error('cedia complete --serve ended');
      buf += decoder.decode(r.value, { stream: true });
    }
    const line = buf.slice(0, buf.indexOf('\n'));
    buf = buf.slice(buf.indexOf('\n') + 1);
    return JSON.parse(line) as Answer;
  };
  const rows: Row[] = [];
  let id = 0;
  for (let r = 0; r < runs; r++) {
    for (const s of spots) {
      const t0 = performance.now();
      p.stdin.write(`${JSON.stringify({ id: `b${id++}`, file: s.file, at: { line: s.line, column: s.column }, text: s.text })}\n`);
      p.stdin.flush();
      const a = await next();
      rows.push(row(performance.now() - t0, a, s));
    }
  }
  p.stdin.end();
  await p.exited;
  return rows;
}

async function oneShot(model: string): Promise<Row[]> {
  const rows: Row[] = [];
  for (let r = 0; r < runs; r++) {
    for (const s of spots) {
      const t0 = performance.now();
      const p = Bun.spawn([BIN, 'complete', '--cwd', cwd, '--model', model, '--file', s.file, '--at', `${s.line}:${s.column}`, '--stdin', '--json'], { stdin: new TextEncoder().encode(s.text), stdout: 'pipe', stderr: 'pipe' });
      const out = await new Response(p.stdout).text();
      await p.exited;
      rows.push(row(performance.now() - t0, JSON.parse(out || '{"error":"no output"}') as Answer, s));
    }
  }
  return rows;
}

const pct = (xs: number[], q: number) => {
  const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  return s.length ? Math.round(s[Math.min(s.length - 1, Math.floor(q * s.length))]!) : NaN;
};
const report = (model: string, way: string, rows: Row[]) => {
  const ok = rows.filter((r) => !r.error);
  const errors = rows.length - ok.length;
  const firstError = rows.find((r) => r.error)?.error;
  console.log(`${model} ${way}: wall p50 ${pct(ok.map((r) => r.wall), 0.5)} ms, p90 ${pct(ok.map((r) => r.wall), 0.9)} ms; model p50 ${pct(ok.map((r) => r.ms ?? NaN), 0.5)} ms; matched ${ok.filter((r) => r.hit).length}/${ok.length}; errors ${errors}${firstError ? ` (${firstError})` : ''}; $${rows.reduce((n, r) => n + r.cost, 0).toFixed(4)}`);
};

console.log(`${spots.length} spots × ${runs} runs in ${cwd}`);
for (const model of models) {
  report(model, 'serve', await serve(model));
  if (values['one-shot']) report(model, 'one-shot', await oneShot(model));
}
