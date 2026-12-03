import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { completePrompt, windowStart } from '../src/core/editor/complete.ts';
import { parseServeLine, serveCompletions, type CompleteFn } from '../src/core/editor/complete-serve.ts';

const BIN = join(import.meta.dir, '..', 'bin', 'cedia');
const FILE = ['function add(a, b) {', '  return ', '}', ''].join('\n');

// Lines the test pushes one at a time, as a client writes them.
function input() {
  const queue: string[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  const iter: AsyncIterable<string> = {
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (queue.length) yield queue.shift()!;
        else if (ended) return;
        else await new Promise<void>((r) => (wake = r));
      }
    },
  };
  const poke = () => (wake?.(), (wake = undefined));
  return { iter, send: (o: unknown) => (queue.push(typeof o === 'string' ? o : JSON.stringify(o)), poke()), end: () => ((ended = true), poke()) };
}

const tick = () => new Promise((r) => setTimeout(r, 5));
const ask = (id: string, extra: object = {}) => ({ id, file: 'math.js', at: { line: 2, column: 10 }, ...extra });

describe('cedia complete --serve', () => {
  test('answers each ask under its id, with one routing id for all and the model read per ask', async () => {
    const calls: Parameters<CompleteFn>[0][] = [];
    const out: string[] = [];
    const io = input();
    const done = serveCompletions(io.iter, (l) => out.push(l), {
      cwd: '/repo',
      model: (asked) => asked ?? 'faux/scripted',
      complete: async (o) => (calls.push(o), { file: o.file, at: o.at, text: `t-${calls.length}`, model: o.model, costUsd: 0, ms: 1 }),
    });
    io.send(ask('a1'));
    await tick();
    io.send(ask('a2', { model: 'other/m', cwd: '/elsewhere', text: 'x' }));
    await tick();
    io.end();
    await done;
    expect(out.map((l) => JSON.parse(l))).toEqual([
      { id: 'a1', file: 'math.js', at: { line: 2, column: 10 }, text: 't-1', model: 'faux/scripted', costUsd: 0, ms: 1 },
      { id: 'a2', file: 'math.js', at: { line: 2, column: 10 }, text: 't-2', model: 'other/m', costUsd: 0, ms: 1 },
    ]);
    expect(calls.map((c) => c.cwd)).toEqual(['/repo', '/elsewhere']);
    expect(calls[1]!.text).toBe('x');
    expect(calls[0]!.routeId).toMatch(/^complete-/);
    expect(calls[1]!.routeId).toBe(calls[0]!.routeId);
  });

  test('a newer ask stops the one before, a cancel stops its ask, and neither gets an answer', async () => {
    const out: string[] = [];
    const signals: AbortSignal[] = [];
    const io = input();
    const done = serveCompletions(io.iter, (l) => out.push(l), {
      cwd: '/repo',
      model: () => 'faux/scripted',
      // Answers once its signal is aborted (as a stopped request does), or after a while.
      complete: (o) => (signals.push(o.signal), new Promise((r) => {
        const t = setTimeout(() => r({ file: o.file, at: o.at, text: 'late', model: o.model, costUsd: 0, ms: 1 }), 30);
        o.signal.addEventListener('abort', () => (clearTimeout(t), r({ error: 'aborted' })));
      })),
    });
    io.send(ask('old'));
    await tick();
    io.send(ask('new'));
    await tick();
    expect(signals[0]!.aborted).toBe(true);
    io.send({ cancel: 'new' });
    await tick();
    expect(signals[1]!.aborted).toBe(true);
    io.send(ask('last'));
    io.end();
    await done;
    expect(out.map((l) => JSON.parse(l).id)).toEqual(['last']);
  });

  test('a line that is not an ask is answered under its id when it has one, and skipped otherwise', async () => {
    expect(parseServeLine('nope')).toEqual({ error: 'not JSON' });
    expect(parseServeLine('{"file":"a"}')).toEqual({ error: 'an ask needs an id' });
    expect(parseServeLine('{"id":"x","file":"a","at":{"line":1}}')).toMatchObject({ id: 'x', error: expect.stringContaining('at') });
    expect(parseServeLine('{"id":"x","file":"a","at":{"line":1,"column":2},"text":3}')).toMatchObject({ id: 'x', error: 'text must be a string' });
    const out: string[] = [];
    const io = input();
    const done = serveCompletions(io.iter, (l) => out.push(l), { cwd: '/r', model: () => 'm', complete: async () => ({ error: 'unused' }) });
    io.send('nope');
    io.send('{"id":"x","file":"a"}');
    io.send('');
    io.end();
    await done;
    expect(out.map((l) => JSON.parse(l))).toEqual([{ id: 'x', error: 'an ask needs a file and an at {line, column}' }]);
  });

  test('a thrown error is the ask\'s answer, and the server goes on', async () => {
    const out: string[] = [];
    const io = input();
    let n = 0;
    const done = serveCompletions(io.iter, (l) => out.push(l), {
      cwd: '/r',
      model: () => 'm',
      complete: async (o) => {
        if (++n === 1) throw new Error('unknown model m');
        return { file: o.file, at: o.at, text: 'ok', model: 'm', costUsd: 0, ms: 1 };
      },
    });
    io.send(ask('a'));
    await tick();
    io.send(ask('b'));
    io.end();
    await done;
    expect(out.map((l) => JSON.parse(l))).toEqual([{ id: 'a', error: 'unknown model m' }, expect.objectContaining({ id: 'b', text: 'ok' })]);
  });

  test('the process answers asks one after another over stdin, as the desktop sends them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cedia-complete-serve-'));
    // Each ask starts the faux script again (a provider per ask), so both answer its one step.
    writeFileSync(join(dir, 'script.json'), JSON.stringify([{ blocks: [{ type: 'text', text: '<completion>a + b;</completion>' }] }]));
    writeFileSync(join(dir, 'math.js'), FILE);
    const p = Bun.spawn([BIN, 'complete', '--serve', '--cwd', dir, '--model', 'faux'], {
      env: { ...process.env, CEDIA_FAUX_SCRIPT: join(dir, 'script.json'), CEDIA_HOME: join(dir, 'home') },
      stdin: 'pipe',
      stdout: 'pipe',
    });
    const reader = p.stdout.getReader();
    let buf = '';
    const next = async () => {
      while (!buf.includes('\n')) buf += new TextDecoder().decode((await reader.read()).value);
      const line = buf.slice(0, buf.indexOf('\n'));
      buf = buf.slice(buf.indexOf('\n') + 1);
      return JSON.parse(line);
    };
    p.stdin.write(`${JSON.stringify(ask('a1'))}\n`);
    p.stdin.flush();
    expect(await next()).toMatchObject({ id: 'a1', text: 'a + b;', model: 'faux/scripted' });
    p.stdin.write(`${JSON.stringify(ask('a2', { text: FILE.replace('return ', 'return x+'), at: { line: 2, column: 12 } }))}\n`);
    p.stdin.flush();
    expect(await next()).toMatchObject({ id: 'a2', text: 'a + b;', at: { line: 2, column: 12 } });
    p.stdin.end();
    expect(await p.exited).toBe(0);
  });
});

describe('the window before the cursor', () => {
  test('starts at a line and stays put as the person types, so the prompt keeps its first bytes', () => {
    const text = Array.from({ length: 2000 }, (_, i) => `const v${i} = ${i};`).join('\n');
    expect(windowStart(text, 5_000)).toBe(0);
    const at = 12_345;
    const from = windowStart(text, at);
    expect(from === 0 || text[from - 1] === '\n').toBe(true);
    expect(at - from).toBeGreaterThanOrEqual(8_000);
    expect(at - from).toBeLessThan(10_000 + 40);
    // Typing 200 characters at the cursor leaves the start where it was.
    const typed = text.slice(0, at) + 'x'.repeat(200) + text.slice(at);
    expect(windowStart(typed, at + 200)).toBe(from);
    const a = completePrompt('v.js', text, at);
    const b = completePrompt('v.js', typed, at + 200);
    const head = a.slice(0, a.indexOf('<<<CURSOR>>>'));
    expect(b.startsWith(head)).toBe(true);
  });

  test('a line longer than a step (minified code) is cut at the step', () => {
    const text = 'x'.repeat(30_000);
    expect(windowStart(text, 20_000)).toBe(12_000);
  });
});
