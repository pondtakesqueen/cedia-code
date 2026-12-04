import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { openSandbox, sandboxConfig } from '../src/core/safety/sandbox.ts';
import { bashTool } from '../src/core/tools/bash.ts';

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(['git', ...args], { cwd });
  if (!result.success) throw new Error(result.stderr.toString().trim());
  return result.stdout.toString().trim();
}

test('the sandbox stages and commits in a linked worktree without permitting Git configuration changes', async () => {
  // Create both checkouts outside the temp directory, which the sandbox already permits.
  const scratch = realpathSync(mkdtempSync(join(homedir(), '.cedia-linked-test-')));
  const main = join(scratch, 'main');
  const linked = join(scratch, 'linked');
  const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid'];
  let close: (() => Promise<void>) | undefined;
  try {
    mkdirSync(main);
    git(main, 'init', '-qb', 'main');
    git(main, ...identity, 'commit', '-qm', 'initial', '--allow-empty');
    git(main, 'config', 'extensions.worktreeConfig', 'true');
    const startingHead = git(main, 'rev-parse', 'HEAD');
    git(main, 'worktree', 'add', '-qb', 'linked', linked);
    expect(sandboxConfig(linked, [], join(scratch, 'cedia')).filesystem.denyWrite).toContain(join(linked, '.git'));
    writeFileSync(join(linked, 'note.txt'), 'linked change\n');

    const { sandbox } = await openSandbox(linked, process.env.CEDIA_REQUIRE_SANDBOX ? 'on' : 'auto', {
      allowedDomains: [], cediaHome: join(scratch, 'cedia'),
    });
    close = sandbox.close;
    if (!sandbox.on) return;
    const run = (command: string) => bashTool.run({ command }, {
      cwd: linked, signal: new AbortController().signal, wrap: sandbox.wrap,
    });
    const commit = await run(`git add note.txt && git ${identity.join(' ')} commit -qm linked-change`);
    expect(commit.exitCode, commit.text).toBe(0);
    expect(git(linked, 'show', 'HEAD:note.txt')).toBe('linked change');
    expect(git(main, 'rev-parse', 'HEAD')).toBe(startingHead);
    expect((await run('git config --local cedia.test no')).exitCode).not.toBe(0);
    expect((await run('git config --worktree cedia.test no')).exitCode).not.toBe(0);
    expect((await run(`printf test > "${join(main, '.git/hooks/cedia-test')}"`)).exitCode).not.toBe(0);
    expect(existsSync(join(main, '.git/hooks/cedia-test'))).toBe(false);
  } finally {
    await close?.();
    rmSync(scratch, { recursive: true });
  }
});
