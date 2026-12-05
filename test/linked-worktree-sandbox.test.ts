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

test('the linked worktree sandbox protects hooks, config and refs outside its branch', async () => {
  // Create both checkouts outside the temp directory, which the sandbox already permits.
  const scratch = realpathSync(mkdtempSync(join(homedir(), '.cedia-linked-test-')));
  const main = join(scratch, 'main');
  const linked = join(scratch, 'linked');
  const sibling = join(scratch, 'sibling');
  const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid'];
  let close: (() => Promise<void>) | undefined;
  try {
    mkdirSync(main);
    git(main, 'init', '-qb', 'main');
    git(main, ...identity, 'commit', '-qm', 'initial', '--allow-empty');
    git(main, 'config', 'extensions.worktreeConfig', 'true');
    const startingHead = git(main, 'rev-parse', 'HEAD');
    git(main, 'worktree', 'add', '-qb', 'topic/linked]', linked);
    git(main, 'worktree', 'add', '-qb', 'topic/sibling', sibling);
    const gitDir = git(linked, 'rev-parse', '--absolute-git-dir');
    const customHooks = join(gitDir, 'custom-hooks');
    git(main, 'config', 'core.hooksPath', customHooks);
    expect(existsSync(customHooks)).toBe(false);
    const cfg = sandboxConfig(linked, [], join(scratch, 'cedia'));
    expect(cfg.filesystem.denyWrite).toContainEqual({ path: join(linked, '.git'), literal: true });
    expect(cfg.filesystem.denyWrite).toContainEqual({ path: customHooks, literal: true });
    writeFileSync(join(linked, 'note.txt'), 'linked change\n');
    if (process.platform === 'linux') git(main, 'pack-refs', '--all');

    const { sandbox } = await openSandbox(linked, process.env.CEDIA_REQUIRE_SANDBOX ? 'on' : 'auto', {
      allowedDomains: [], cediaHome: join(scratch, 'cedia'),
    });
    close = sandbox.close;
    if (!sandbox.on) return;
    const run = (command: string) => bashTool.run({ command }, {
      cwd: linked, signal: new AbortController().signal, wrap: sandbox.wrap,
    });
    const stage = await run('git add note.txt');
    expect(stage.exitCode, stage.text).toBe(0);
    const commitLine = `git ${identity.join(' ')} commit -qm linked-change`;
    const commit = await run(process.platform === 'linux'
      ? `git branch sandbox-view-only && ${commitLine}` : commitLine);
    expect(commit.exitCode, commit.text).toBe(0);
    expect(git(linked, 'show', 'HEAD:note.txt')).toBe('linked change');
    expect(git(main, 'rev-parse', 'HEAD')).toBe(startingHead);
    expect(git(sibling, 'rev-parse', 'HEAD')).toBe(startingHead);
    expect(git(main, 'branch', '--list', 'sandbox-view-only')).toBe('');
    expect(git(linked, 'reflog', '--format=%H', 'HEAD').split('\n').filter(oid => oid === git(linked, 'rev-parse', 'HEAD'))).toHaveLength(1);
    const refGrants = ['refs/[h]eads/topic/linked]', 'logs/refs/[h]eads/topic/linked]']
      .flatMap(ref => [join(main, '.git', ref), join(main, '.git', `${ref}.lock`)]);
    const sharedWrites = cfg.filesystem.allowWrite.map(entry => typeof entry === 'string' ? entry : entry.path)
      .filter(path => ['refs', 'logs'].some(dir => path === join(main, '.git', dir) || path.startsWith(`${join(main, '.git', dir)}/`)));
    expect(sharedWrites).toEqual(process.platform === 'darwin' ? refGrants : []);
    for (const ref of ['main', 'topic/sibling', 'topic/new']) {
      const siblingLock = join(main, '.git/refs/heads', `${ref}.lock`);
      expect((await run(`(set -C; : > "${siblingLock}")`)).exitCode).not.toBe(0);
      expect(existsSync(siblingLock)).toBe(false);
    }
    expect((await run(`mkdir -p "${join(main, '.git/refs/heads/topic/linked].lock/child')}"`)).exitCode).not.toBe(0);
    expect((await run(`mkdir -p "${customHooks}" && printf test > "${join(customHooks, 'cedia-test')}"`)).exitCode).not.toBe(0);
    expect((await run('git config --local cedia.test no')).exitCode).not.toBe(0);
    expect((await run('git config --worktree cedia.test no')).exitCode).not.toBe(0);
    expect((await run(`printf test > "${join(main, '.git/hooks/cedia-test')}"`)).exitCode).not.toBe(0);
    expect(existsSync(join(main, '.git/hooks/cedia-test'))).toBe(false);
    if (process.platform === 'linux') {
      const settled = git(linked, 'rev-parse', 'HEAD');
      const tree = git(linked, 'rev-parse', 'HEAD^{tree}');
      const outside = git(linked, ...identity, 'commit-tree', tree, '-p', settled, '-m', 'concurrent commit');
      const pending = run(`${commitLine} --allow-empty && touch .sandbox-ready && while [ ! -f .sandbox-continue ]; do sleep 0.02; done`);
      try {
        for (let i = 0; i < 150 && !existsSync(join(linked, '.sandbox-ready')); i++) await Bun.sleep(20);
        expect(existsSync(join(linked, '.sandbox-ready'))).toBe(true);
        git(linked, 'update-ref', 'refs/heads/topic/linked]', outside, settled);
      } finally {
        writeFileSync(join(linked, '.sandbox-continue'), '');
      }
      const raced = await pending;
      expect(raced.exitCode).not.toBe(0);
      expect(raced.text).toContain('changed before the sandbox commit could be published');
      expect(git(linked, 'rev-parse', 'HEAD')).toBe(outside);
    }
  } finally {
    await close?.();
    rmSync(scratch, { recursive: true });
  }
}, 12_000);
