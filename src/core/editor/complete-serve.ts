import type { Completion } from './complete.ts';
import type { InlineEditPosition } from './inline-edit.ts';

// `cedia complete --serve`: tab completion as one process that stays up, for a client that asks on every pause in
// typing (the desktop's daemon). One JSON line in per ask, one line out per answer:
//
//   in   {"id":"a1","file":"src/x.ts","at":{"line":3,"column":9},"text":"…","cwd":"/repo","model":"<ref>"}   an ask
//        {"cancel":"a1"}                                                                                   drop it
//   out  {"id":"a1", …Completion}
//
// A process per ask paid, on every pause, for starting Bun and loading cedia, reading the Keychain, and a new TLS
// connection to the provider; this one pays once. Its asks share one routing id, so a provider that routes by
// session (OpenCode Go) sends them to the backend whose prefix cache already holds the file. A new ask stops the
// one before it (the person typed on, so that answer is stale), and a cancelled or stopped ask gets no answer. A line
// that does not parse is answered with an error under its id when it has one, and skipped when it has none. `cwd`
// and `model` are optional per ask: the server's `--cwd`, and the model `cedia complete` would pick, read again for
// each ask so a changed `roles.complete` takes effect without a restart. The process ends once its input does.

export type ServeAsk = { id: string; file: string; at: InlineEditPosition; text?: string; cwd?: string; model?: string };
export type ServeLine = ServeAsk | { cancel: string };
export type ServeAnswer = { id: string } & Completion;

export type CompleteFn = (opts: { cwd: string; file: string; at: InlineEditPosition; model: string; text?: string; signal: AbortSignal; routeId: string }) => Promise<Completion>;

export type ServeDeps = {
  cwd: string;
  // The model for an ask: its own, else what `cedia complete` picks (core/config.ts loadCompleteModel).
  model: (asked?: string) => string;
  complete: CompleteFn;
  routeId?: string;
};

const isPosition = (v: unknown): v is InlineEditPosition => typeof v === 'object' && v !== null && Number.isInteger((v as InlineEditPosition).line) && Number.isInteger((v as InlineEditPosition).column);

// One input line as an ask or a cancel, or why it is neither (with the id to answer under, when it has one).
export function parseServeLine(line: string): ServeLine | { error: string; id?: string } {
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return { error: 'not JSON' };
  }
  if (typeof v !== 'object' || v === null) return { error: 'not an object' };
  const o = v as Record<string, unknown>;
  if (typeof o.cancel === 'string') return { cancel: o.cancel };
  const id = typeof o.id === 'string' ? o.id : undefined;
  if (!id) return { error: 'an ask needs an id' };
  if (typeof o.file !== 'string' || !isPosition(o.at)) return { error: 'an ask needs a file and an at {line, column}', id };
  for (const k of ['text', 'cwd', 'model'] as const) if (o[k] !== undefined && typeof o[k] !== 'string') return { error: `${k} must be a string`, id };
  return { id, file: o.file, at: { line: o.at.line, column: o.at.column }, ...(typeof o.text === 'string' ? { text: o.text } : {}), ...(typeof o.cwd === 'string' ? { cwd: o.cwd } : {}), ...(typeof o.model === 'string' ? { model: o.model } : {}) };
}

export async function serveCompletions(lines: AsyncIterable<string>, write: (line: string) => void, deps: ServeDeps): Promise<void> {
  const routeId = deps.routeId ?? `complete-${crypto.randomUUID()}`;
  let current: { id: string; ac: AbortController } | undefined;
  const pending = new Set<Promise<void>>();
  for await (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const ask = parseServeLine(line);
    if ('error' in ask) {
      if (ask.id) write(JSON.stringify({ id: ask.id, error: ask.error }));
      continue;
    }
    if ('cancel' in ask) {
      if (current?.id === ask.cancel) {
        current.ac.abort();
        current = undefined;
      }
      continue;
    }
    current?.ac.abort();
    const mine = { id: ask.id, ac: new AbortController() };
    current = mine;
    const answer = (async (): Promise<Completion> => {
      try {
        return await deps.complete({ cwd: ask.cwd ?? deps.cwd, file: ask.file, at: ask.at, model: deps.model(ask.model), ...(ask.text !== undefined ? { text: ask.text } : {}), signal: mine.ac.signal, routeId });
      } catch (e) {
        return { error: (e as Error).message };
      }
    })().then((c) => {
      if (mine.ac.signal.aborted) return;
      if (current === mine) current = undefined;
      write(JSON.stringify({ id: mine.id, ...c } satisfies ServeAnswer));
    });
    pending.add(answer);
    void answer.finally(() => pending.delete(answer));
  }
  await Promise.all(pending);
}
