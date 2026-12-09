import { closeSync, constants, cpSync, fstatSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { inside, realExisting, realPrefix } from '../fs-safety.ts';

export type LinkedRefScope = { cwd: string; common: string; gitDir: string; ref: string };
type RefMount = { path: string; folder: string };

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const isOid = (value: string) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);

function brokerGit(binary: string, cwd: string, args: string[]) {
  return spawnSync(binary, ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], {
    cwd, encoding: 'utf8', timeout: 5_000,
    env: { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0',
      GIT_COMMITTER_NAME: 'cedia', GIT_COMMITTER_EMAIL: 'cedia@localhost' },
  });
}

// The wrapper receives Bubblewrap's argv verbatim. Only cedia's Bash tool sets the private view path.
// Insert the mounts immediately before the runtime's final `-- shell -c command`.
function bridgeScript(bwrap: string, mounts: RefMount[]): string {
  return `#!/bin/sh
view=\${CEDIA_LINKED_REFS_VIEW-}
[ -n "$view" ] || exec ${quote(bwrap)} "$@"
unset CEDIA_LINKED_REFS_VIEW
remaining=$#
for arg do
  if [ "$remaining" -eq 4 ]; then
    [ "$arg" = -- ] || exit 125
    set -- "$@" ${mounts.map(({ path, folder }) => `--bind "$view/${folder}" ${quote(path)}`).join(' ')}
  fi
  set -- "$@" "$1"
  shift
  remaining=$((remaining - 1))
done
exec ${quote(bwrap)} "$@"
`;
}

// The shadow ref is untrusted. Open each component relative to a pinned directory fd, rejecting links,
// non-regular files and oversized content. The broker never uses the shadow directory as a Git repository.
function readCandidate(root: string, ref: string): string {
  const dirs: number[] = [];
  const directory = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  try {
    dirs.push(openSync(root, directory));
    const parts = ref.split('/');
    const file = parts.pop()!;
    for (const name of parts) dirs.push(openSync(`/proc/self/fd/${dirs.at(-1)}/${name}`, directory));
    const fd = openSync(`/proc/self/fd/${dirs.at(-1)}/${file}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || (stat.size !== 41 && stat.size !== 65)) throw new Error('invalid staged Git ref');
      const bytes = Buffer.alloc(66);
      const length = readSync(fd, bytes, 0, bytes.length, 0);
      const value = bytes.toString('utf8', 0, length - 1);
      if (length !== stat.size || bytes[length - 1] !== 10 || !isOid(value)) throw new Error('invalid staged Git ref');
      return value;
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  } finally {
    for (const fd of dirs.reverse()) closeSync(fd);
  }
}

export function openLinkedRefBridge(scope: LinkedRefScope, roots: string[], protectedPaths: string[]) {
  const underRoot = (path: string) => roots.some(root => inside(realPrefix(root), path));
  const bwrap = realExisting(Bun.which('bwrap') ?? '');
  const gitBinary = realExisting(Bun.which('git') ?? '');
  const commands = [bwrap, gitBinary];
  if (!bwrap || !gitBinary || underRoot(scope.common) || commands.some(path => path && (
    underRoot(path) || inside(scope.gitDir, path) || inside(join(scope.common, 'objects'), path)
  ))) return;
  const git = (...args: string[]) => brokerGit(gitBinary, scope.cwd, args);
  const storage = git('config', '--get', 'extensions.refStorage').stdout?.trim();
  if (storage && storage !== 'files') return;
  const mounts = [
    { path: join(scope.common, 'refs'), folder: 'refs' },
    { path: join(scope.common, 'logs'), folder: 'logs' },
    { path: join(scope.gitDir, 'logs'), folder: 'worktree-logs' },
  ].filter(({ path }) => realExisting(path) === path);
  if (!mounts.some(({ folder }) => folder === 'refs') || mounts.some(({ path }) =>
    underRoot(path) || protectedPaths.some(p => inside(path, realPrefix(p)) || inside(realPrefix(p), path)))) return;

  const scratch = mkdtempSync(join(scope.common, 'cedia-refs-'));
  const executable = join(scratch, 'bwrap');
  const close = () => rmSync(scratch, { recursive: true, force: true });
  try {
    writeFileSync(executable, bridgeScript(bwrap, mounts), { mode: 0o700, flag: 'wx' });
    if (spawnSync(executable, ['--version'], { env: {}, stdio: 'ignore', timeout: 5_000 }).status !== 0) {
      close();
      return;
    }
  } catch (error) {
    close();
    throw error;
  }
  return {
    executable,
    mountPaths: mounts.map(({ path }) => path),
    close,
    prepare() {
      const currentBranch = () => git('symbolic-ref', '--quiet', '--no-recurse', 'HEAD').stdout?.trim();
      if (currentBranch() !== scope.ref || git('symbolic-ref', '--quiet', scope.ref).status === 0) return;
      const before = git('show-ref', '--verify', '--hash', scope.ref).stdout?.trim() ?? '';
      if (!isOid(before)) return;
      const view = mkdtempSync(join(scratch, 'view-'));
      const cleanup = () => rmSync(view, { recursive: true, force: true });
      try {
        for (const { path, folder } of mounts) cpSync(path, join(view, folder), { recursive: true, verbatimSymlinks: true });
      } catch (error) {
        cleanup();
        throw error;
      }
      return {
        env: { CEDIA_LINKED_REFS_VIEW: view },
        finish(publish: boolean) {
          try {
            if (!publish) return;
            if (currentBranch() !== scope.ref) throw new Error('the worktree switched branches during the sandbox commit');
            const after = readCandidate(view, scope.ref);
            if (!after || after === before) return;
            if (git('merge-base', '--is-ancestor', before, after).status !== 0) {
              throw new Error('sandbox commit did not fast-forward the checked-out branch');
            }
            const update = git('update-ref', '--no-deref', '-m', 'cedia: sandbox commit', scope.ref, after, before);
            if (update.status !== 0) throw new Error('the checked-out branch changed before the sandbox commit could be published');
          } finally {
            cleanup();
          }
        },
      };
    },
  };
}
