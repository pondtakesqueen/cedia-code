import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BIN = join(import.meta.dir, '..', 'bin', 'cedia');

// A long answer read through a slow pipe, as cedian's daemon reads a run: Bun's process.exit dropped what the
// pipe had not taken yet, so the reader got the start of the answer and never the result line.
test('a slow reader gets every line of a long run, through the result', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cedia-drain-'));
  try {
    const text = Array.from({ length: 3000 }, (_, i) => `line ${i} ${'x'.repeat(60)}`).join('\n');
    const script = join(dir, 'faux.json');
    writeFileSync(script, JSON.stringify([{ blocks: [{ type: 'text', text }] }]));
    // A shell pipe whose reader starts a second late: the 64 KiB pipe fills and cedia is done and exiting
    // before anything is read. (Bun.spawn's own pipe reads eagerly and would hide the loss.)
    const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
    const proc = Bun.spawn(['bash', '-c', `${quote(BIN)} -m faux -p hi --output-format stream-json --cwd ${quote(dir)} 2>/dev/null | (sleep 1; cat)`], {
      env: { ...process.env, CEDIA_FAUX_SCRIPT: script, CEDIA_HOME: join(dir, 'home') },
      stdin: 'ignore', stdout: 'pipe', stderr: 'ignore',
    });
    const out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    const lines = out.trimEnd().split('\n');
    expect(JSON.parse(lines.at(-1) ?? '').type).toBe('result');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
