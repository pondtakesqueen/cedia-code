import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { secretPaths } from './secrets.ts';
import { inside, realExisting, realPrefix, strictlyInside } from '../fs-safety.ts';
import { openLinkedRefBridge } from './linked-refs.ts';

// Where git looks for hooks in the repository holding `cwd`: core.hooksPath when set (`.husky`), otherwise
// .git/hooks. Undefined outside a repository.
export function hooksDir(cwd: string): string | undefined {
  try {
    const r = Bun.spawnSync(['git', '-c', 'core.fsmonitor=false', 'rev-parse', '--path-format=absolute', '--git-path', 'hooks'], { cwd, stdout: 'pipe', stderr: 'ignore' });
    const out = r.success ? r.stdout.toString().trim() : '';
    return out ? resolve(cwd, out) : undefined;
  } catch {
    return undefined; // no git, or no such directory
  }
}

type LinkedGitDirs = { gitDir: string; common: string; gitFile: string; branchRef?: string };

function checkedOutBranch(cwd: string): string | undefined {
  const options = { cwd, stdout: 'pipe', stderr: 'ignore' } as const;
  const head = Bun.spawnSync(['git', 'symbolic-ref', '--quiet', '--no-recurse', 'HEAD'], options);
  const ref = head.success ? head.stdout.toString().trimEnd() : '';
  if (ref.startsWith('refs/heads/') && Bun.spawnSync(['git', 'check-ref-format', ref], options).success) return ref;
}

function branchWritePatterns(common: string, ref: string): string[] {
  // Seatbelt translates globs to anchored regexes. A literal runtime entry also grants descendants.
  // `[h]eads` matches only `heads`, and Git ref names cannot contain `[`, `*` or `?`.
  if (/[\[?*]/.test(common)) return [];
  const branch = ref.slice('refs/heads/'.length);
  const patterns: string[] = [];
  for (const dir of [common, join(common, 'logs')]) {
    const alias = join(dir, 'refs', '[h]eads');
    try {
      lstatSync(alias);
      continue; // The runtime also accepts a glob as a literal when that spelling exists.
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') continue;
    }
    for (const name of [branch, `${branch}.lock`]) {
      const path = join(dir, 'refs', 'heads', name);
      if (realPrefix(path) === path) patterns.push(join(alias, name));
    }
  }
  return patterns;
}

// Match Git's linked-worktree registration before granting writes outside cwd.
function linkedGitDirs(cwd: string): LinkedGitDirs | undefined {
  try {
    const r = Bun.spawnSync(['git', '-c', 'core.fsmonitor=false', 'rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--show-toplevel'], { cwd, stdout: 'pipe', stderr: 'ignore' });
    const [gitPath, commonPath, topPath] = r.success ? r.stdout.toString().trimEnd().split('\n') : [];
    if (!gitPath || !commonPath || !topPath) return undefined;
    const [gitDir, common, top] = [realpathSync(gitPath), realpathSync(commonPath), realpathSync(topPath)];
    if (dirname(gitDir) !== join(common, 'worktrees') || !inside(top, cwd)) return undefined;
    const gitFile = join(top, '.git');
    const backlink = join(gitDir, 'gitdir');
    if (!lstatSync(gitFile).isFile() || !lstatSync(backlink).isFile()) return undefined;
    if (realpathSync(resolve(gitDir, readFileSync(backlink, 'utf8').trimEnd())) !== gitFile) return undefined;
    return { gitDir, common, gitFile, branchRef: checkedOutBranch(cwd) };
  } catch {
    return undefined; // no git
  }
}

// OS sandbox for bash, from @anthropic-ai/sandbox-runtime (Apache-2.0, used as a dependency):
// bubblewrap on Linux, sandbox-exec on macOS. Writes only inside the working directory and the temp dir,
// no reads of credential stores, network only to the allowed domains.
export type SandboxSetting = 'auto' | 'on' | 'off';
export const SANDBOX_SETTINGS: SandboxSetting[] = ['auto', 'on', 'off'];

export type SandboxWrap = ((command: string) => Promise<string>) & {
  prepareCommit?: () => { env: Record<string, string>; finish(publish: boolean): void } | undefined;
};

export type Sandbox = {
  on: boolean;
  allowedDomains: string[];
  // Paths the sandbox mounts placeholders on while it is up; snapshots must not count them as changes.
  placeholders: string[];
  wrap: SandboxWrap;
  // The same sandbox with writes held to `dir` (and the sandbox's own $TMPDIR): for a work sub-thread in a
  // worktree, which must not write the parent's files, the other worktrees or its own directory's place.
  within(dir: string): (command: string) => Promise<string>;
  close(): Promise<void>;
};

// Package registries only, so installs work; anything else is the user's call (--allow-domain or settings).
export const DEFAULT_DOMAINS = [
  'registry.npmjs.org',
  'registry.yarnpkg.com',
  'pypi.org',
  'files.pythonhosted.org',
  'crates.io',
  'index.crates.io',
  'static.crates.io',
  'proxy.golang.org',
  'sum.golang.org',
];

// sandbox-runtime 0.0.81 always denies writes to these under the working directory, and on Linux puts a
// placeholder at each one that is missing until reset(). Keep in step when the pinned version changes.
const MANDATORY_DENY = ['.gitconfig', '.gitmodules', '.bashrc', '.bash_profile', '.zshrc', '.zprofile', '.profile', '.ripgreprc', '.mcp.json', '.vscode', '.idea', '.claude/commands', '.claude/agents'];

// A path (relative to the working directory) the sandbox never lets bash write there: what reaches the working
// directory another way, such as a worktree's changes, must not write it either.
export const sandboxGuarded = (rel: string) => MANDATORY_DENY.some((p) => rel === p || rel.startsWith(`${p}/`));

export const NO_SANDBOX: Sandbox = { on: false, allowedDomains: [], placeholders: [], wrap: async (c) => c, within: () => async (c) => c, close: async () => {} };

export function sandboxConfig(cwd: string, allowedDomains: string[], cediaHome: string, hooks = hooksDir(cwd), linked = linkedGitDirs(dereference(cwd))) {
  // By real path throughout: the sandbox matches paths as the kernel resolves them, so a boundary written
  // with a symlinked parent would not apply at the real location (Claude Code 2.1.309: macOS denyWrite globs
  // bypassed through a symlinked folder).
  const root = dereference(cwd);
  const baseWrites = [root, tmpdir()];
  const coveredByBase = (path: string) => baseWrites.some(dir => inside(realPrefix(dir), realPrefix(path)));
  // A common directory under a writable root would also expose other worktrees' metadata.
  const coveredCommon = linked && coveredByBase(linked.common) ? linked.common : undefined;
  const sharedRefs = linked ? ['refs', 'logs', 'packed-refs', 'packed-refs.lock', 'reftable'].map(name => join(linked.common, name)) : [];
  const coveredRefs = coveredCommon ? [] : sharedRefs.filter(coveredByBase);
  const gitWrites = linked && !coveredCommon ? [linked.gitDir, join(linked.common, 'objects')].filter(path => realExisting(path) === path) : [];
  // Seatbelt can authorize a ref and its atomic lock by name. Bubblewrap would need a writable parent
  // directory for the rename, which would also make other refs writable.
  const refWrites = linked?.branchRef && !coveredCommon && process.platform === 'darwin' && coveredRefs.length === 0
    ? branchWritePatterns(linked.common, linked.branchRef) : [];
  const hookPath = hooks && realPrefix(hooks);
  const protectedHooks = hookPath && (existsSync(hookPath) || [...baseWrites, ...gitWrites].some(dir => {
    const real = realPrefix(dir);
    return inside(real, hookPath) || inside(hookPath, real);
  }));
  const literal = (path: string) => ({ path, literal: true as const });
  return {
    network: { allowedDomains, deniedDomains: [] },
    filesystem: {
      denyRead: secretPaths(cediaHome),
      allowWrite: [...baseWrites, ...gitWrites.map(literal), ...refWrites],
      // Files that run code outside the sandbox later (git hooks and config) or set cedia's own rules.
      // On Linux a missing deny path may need a placeholder. Only reserve one when the path needs protection.
      denyWrite: [
        ...[join(root, '.git', 'hooks'), join(root, '.git', 'config'), join(root, '.cedia')].filter((p) => existsSync(p)),
        ...(protectedHooks ? [literal(hookPath)] : []),
        ...(coveredCommon ? [literal(coveredCommon)] : []),
        ...coveredRefs.map(path => literal(realPrefix(path))),
        ...(linked ? [
          linked.gitFile, join(linked.common, 'config'), join(linked.common, 'hooks'),
          join(linked.common, 'objects', 'info'),
          ...['commondir', 'gitdir', 'config.worktree', 'config.worktree.lock'].map(name => join(linked.gitDir, name)),
        ].map(literal) : []),
      ],
    },
  };
}

export async function openSandbox(
  cwd: string,
  setting: SandboxSetting,
  opts: { allowedDomains: string[]; cediaHome: string },
): Promise<{ sandbox: Sandbox; note?: string }> {
  if (setting === 'off') return { sandbox: NO_SANDBOX };
  const fail = (why: string) => {
    if (setting === 'on') throw new Error(`sandbox unavailable: ${why}`);
    return { sandbox: NO_SANDBOX, note: `cedia: sandbox unavailable (${why}); bash runs unsandboxed. Use --sandbox on to require it.` };
  };
  let manager: typeof import('@anthropic-ai/sandbox-runtime').SandboxManager;
  try {
    manager = (await import('@anthropic-ai/sandbox-runtime')).SandboxManager;
  } catch (e) {
    return fail((e as Error).message);
  }
  if (!manager.isSupportedPlatform()) return fail(`${process.platform} is not supported`);
  const deps = manager.checkDependencies();
  if (deps.errors.length) return fail(deps.errors.join('; '));
  // A hooks directory that does not exist yet would be left writable, and a hook written there runs on the
  // user's next commit, outside the sandbox. Make it exist (empty, so git and the snapshots ignore it) to deny it.
  const hooks = hooksDir(cwd);
  for (const dir of [hooks, existsSync(join(cwd, '.git')) && statSync(join(cwd, '.git')).isDirectory() ? join(cwd, '.git', 'hooks') : undefined])
    if (dir && strictlyInside(cwd, dir)) mkdirSync(dir, { recursive: true });
  const missing = MANDATORY_DENY.map((p) => join(cwd, p)).filter((p) => !existsSync(p));
  let bridge: ReturnType<typeof openLinkedRefBridge>;
  try {
    const linked = linkedGitDirs(dereference(cwd));
    if (linked && process.platform === 'linux') {
      // Bubblewrap mounts an unreadable placeholder on missing denyWrite paths.
      // Git treats an unreadable config as fatal. An empty config has no settings
      // and can be mounted read-only just like an existing one.
      try {
        writeFileSync(join(linked.gitDir, 'config.worktree'), '', { flag: 'wx', mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      if (linked.branchRef) {
        try {
          bridge = openLinkedRefBridge({ cwd, ...linked, ref: linked.branchRef }, [cwd, tmpdir()], [...secretPaths(opts.cediaHome), ...(hooks ? [hooks] : [])]);
        } catch {
          // Even when a temporary view cannot be created, keep real shared refs read-only.
        }
      }
    }
    const config = sandboxConfig(cwd, opts.allowedDomains, opts.cediaHome, hooks, linked);
    if (bridge) {
      // Keep every real mount target read-only, including the worktree's own logs, so a concurrent
      // sandbox command cannot replace a target while Bubblewrap is attaching the private view.
      config.filesystem.denyWrite.push(...bridge.mountPaths.map(path => ({ path, literal: true as const })));
    }
    await manager.initialize({ ...config, ...(bridge ? { bwrapPath: bridge.executable } : {}) });
  } catch (e) {
    bridge?.close();
    return fail((e as Error).message);
  }
  const wrap: SandboxWrap = (command) => manager.wrapWithSandbox(command);
  if (bridge) wrap.prepareCommit = bridge.prepare;
  return {
    sandbox: {
      on: true,
      allowedDomains: opts.allowedDomains,
      placeholders: missing,
      wrap,
      within: (dir) => {
        // By its real path: the sandbox matches paths as the kernel resolves them (macOS's temp dir is behind a
        // symlink). Its .git file names the git dir that git there uses, hooks and all.
        const real = realpathSync(dir);
        const filesystem = { denyRead: secretPaths(opts.cediaHome), allowWrite: [real], denyWrite: [join(real, '.git')].filter((p) => existsSync(p)) };
        return (command) => manager.wrapWithSandbox(command, undefined, { filesystem });
      },
      close: async () => {
        try { await manager.reset(); } finally { bridge?.close(); }
      },
    },
  };
}

// realpathSync that tolerates missing paths: a path that does not exist (yet) stays as written.
const dereference = (p: string) => realExisting(p) ?? p;
