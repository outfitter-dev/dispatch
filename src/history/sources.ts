import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  opendirSync,
  realpathSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path';

export type HistoryProvider = 'claude' | 'codex';
export interface HistorySource {
  provider: HistoryProvider;
  path: string;
}
export type HistoryEnv = Readonly<Record<string, string | undefined>>;

const ENTRY_BUDGET = 2048;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const uuid = new RegExp(`^${UUID}$`, 'iu');
const claudeFile = new RegExp(`^${UUID}\\.jsonl$`, 'iu');
const rollout = new RegExp(
  `^rollout-\\d{4}-\\d{2}-\\d{2}T[\\d-]+-${UUID}\\.jsonl$`,
  'iu'
);

interface Root {
  path: string;
  provider: HistoryProvider;
  optional?: boolean;
}

// macOS exposes these system directory aliases. Normalize that leading
// component alone, then reject links anywhere in the configured profile.
export const physicalPath = (path: string): string => {
  const absolute = resolve(path);
  if (process.platform !== 'darwin') {
    return absolute;
  }
  const prefix = ['tmp', 'var', 'etc'].find(
    (part) => absolute === `/${part}` || absolute.startsWith(`/${part}/`)
  );
  if (prefix === undefined) {
    return absolute;
  }
  const base = `/${prefix}`;
  return join(realpathSync(base), relative(base, absolute));
};

const rootsFor = (env: HistoryEnv, provider?: HistoryProvider): Root[] => {
  const home = env.HOME?.trim() || homedir();
  const selected: Root[] = [];
  if (provider === undefined || provider === 'claude') {
    const base = env.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude');
    if (!isAbsolute(base)) {
      throw new Error('Claude profile root must be absolute');
    }
    selected.push({
      path: physicalPath(join(base, 'projects')),
      provider: 'claude',
    });
  }
  if (provider === undefined || provider === 'codex') {
    const base = env.CODEX_HOME?.trim() || join(home, '.codex');
    if (!isAbsolute(base)) {
      throw new Error('Codex profile root must be absolute');
    }
    for (const directory of ['sessions', 'archived_sessions']) {
      selected.push({
        optional: directory === 'archived_sessions',
        path: physicalPath(join(base, directory)),
        provider: 'codex',
      });
    }
  }
  return selected;
};

const checkDirectories = (path: string): void => {
  const { root } = parse(path);
  let current = root;
  for (const component of relative(root, path).split(sep).filter(Boolean)) {
    current = join(current, component);
    const stat = lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error('History directories must not be symlinks');
    }
  }
};

const segments = (root: Root, path: string): string[] | null => {
  const suffix = relative(root.path, path);
  if (
    suffix === '' ||
    suffix === '..' ||
    suffix.startsWith(`..${sep}`) ||
    isAbsolute(suffix)
  ) {
    return null;
  }
  return suffix.split(sep);
};

const validFile = (provider: HistoryProvider, parts: string[]): boolean => {
  const name = parts.at(-1);
  if (name === undefined) {
    return false;
  }
  if (provider === 'claude') {
    return (
      (parts.length === 2 && claudeFile.test(name)) ||
      (parts.length === 4 &&
        uuid.test(parts[1] ?? '') &&
        parts[2] === 'subagents' &&
        /^agent-[A-Za-z0-9_-]{1,128}\.jsonl$/u.test(name))
    );
  }
  return (
    rollout.test(name) &&
    (parts.length === 1 ||
      (parts.length === 4 &&
        /^\d{4}$/u.test(parts[0] ?? '') &&
        /^(?:0[1-9]|1[0-2])$/u.test(parts[1] ?? '') &&
        /^(?:0[1-9]|[12]\d|3[01])$/u.test(parts[2] ?? '')))
  );
};

const validDirectory = (
  provider: HistoryProvider,
  parts: string[]
): boolean => {
  if (provider === 'claude') {
    return (
      parts.length === 1 ||
      (parts.length === 2 && uuid.test(parts[1] ?? '')) ||
      (parts.length === 3 &&
        uuid.test(parts[1] ?? '') &&
        parts[2] === 'subagents')
    );
  }
  const dateParts = [
    /^\d{4}$/u,
    /^(?:0[1-9]|1[0-2])$/u,
    /^(?:0[1-9]|[12]\d|3[01])$/u,
  ];
  return (
    parts.length > 0 &&
    parts.length <= dateParts.length &&
    parts.every((part, index) => dateParts[index]?.test(part))
  );
};

// A previously complete search also becomes stale if someone added a file.
// Stat only directories visited during explicit discovery. Queries never
// enumerate directories or open transcript files.
export const directoryStamp = (path: string): string | null => {
  try {
    const stat = lstatSync(path, { bigint: true });
    return stat.isDirectory()
      ? `${stat.dev}:${stat.ino}:${stat.mtimeNs}`
      : null;
  } catch {
    return null;
  }
};

const compressedTranscript = (
  provider: HistoryProvider,
  parts: string[],
  name: string
) =>
  name.endsWith('.jsonl.zst') &&
  validFile(provider, [...parts.slice(0, -1), name.slice(0, -4)]);

const optionalMissing = (directory: string, root: Root, error: unknown) =>
  directory === root.path &&
  root.optional &&
  (error as NodeJS.ErrnoException).code === 'ENOENT';

// Directory enumeration order is unspecified. Visit newer Codex date
// partitions before old ones can exhaust the bounded discovery pass.
const nextDirectory = (pending: string[], provider: HistoryProvider) => {
  if (provider === 'codex') {
    pending.sort((a, b) => a.localeCompare(b));
  }
  return pending.pop();
};

/** An explicit bounded probe. No startup or attachment path calls this. */
export const discoverHistory = (
  env: HistoryEnv,
  provider?: HistoryProvider,
  directories: Record<string, string | null> = {}
): {
  sources: HistorySource[];
  incomplete: boolean;
} => {
  const sources: HistorySource[] = [];
  let incomplete = false;
  let roots: Root[];
  try {
    roots = rootsFor(env, provider);
  } catch {
    return { incomplete: true, sources };
  }
  const remaining: Record<HistoryProvider, number> = {
    claude: ENTRY_BUDGET,
    codex: ENTRY_BUDGET,
  };
  for (const root of roots) {
    const pending = [root.path];
    while (pending.length > 0) {
      const directory = nextDirectory(pending, root.provider);
      if (directory === undefined) {
        break;
      }
      if (remaining[root.provider] === 0) {
        incomplete = true;
        break;
      }
      directories[directory] = directoryStamp(directory);
      let handle: ReturnType<typeof opendirSync> | undefined;
      try {
        checkDirectories(directory);
        handle = opendirSync(directory, { bufferSize: 32 });
        while (remaining[root.provider] > 0) {
          const entry = handle.readSync();
          if (entry === null) {
            break;
          }
          remaining[root.provider] -= 1;
          const path = join(directory, entry.name);
          const parts = segments(root, path);
          if (parts === null) {
            continue;
          }
          if (entry.isSymbolicLink()) {
            incomplete = true;
            continue;
          }
          if (entry.isDirectory()) {
            if (validDirectory(root.provider, parts)) {
              pending.push(path);
            }
          } else if (entry.isFile()) {
            if (validFile(root.provider, parts)) {
              sources.push({ path, provider: root.provider });
            } else if (compressedTranscript(root.provider, parts, entry.name)) {
              incomplete = true;
            }
          }
        }
        // The cap is conservative even if this was exactly the final entry.
        if (remaining[root.provider] === 0) {
          incomplete = true;
        }
      } catch (error) {
        if (!optionalMissing(directory, root, error)) {
          incomplete = true;
        }
      } finally {
        handle?.closeSync();
      }
    }
  }
  sources.sort(
    (left, right) =>
      left.provider.localeCompare(right.provider) ||
      left.path.localeCompare(right.path)
  );
  return { incomplete, sources };
};

/** For already-selected local artifacts, after the caller validates the layout. */
export const openLocalFile = (path: string): number => {
  checkDirectories(join(path, '..'));
  const before = lstatSync(path, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink()) {
    throw new Error('History source must be a regular file');
  }
  const descriptor = openSync(
    path,
    // oxlint-disable-next-line no-bitwise -- POSIX open flags require bitwise OR.
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  try {
    const opened = fstatSync(descriptor, { bigint: true });
    checkDirectories(join(path, '..'));
    const after = lstatSync(path, { bigint: true });
    if (
      !opened.isFile() ||
      after.isSymbolicLink() ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      opened.dev !== after.dev ||
      opened.ino !== after.ino
    ) {
      throw new Error('History source changed while opening');
    }
    return descriptor;
  } catch (error) {
    closeSync(descriptor);
    throw error;
  }
};

/** Returns an owned read-only descriptor. The caller closes it after its bounded read. */
export const openHistorySource = (
  env: HistoryEnv,
  source: HistorySource
): number => {
  if (
    !isAbsolute(source.path) ||
    source.path.includes('\0') ||
    source.path.split(sep).includes('..')
  ) {
    throw new Error('History path must be a clean absolute path');
  }
  const path = physicalPath(source.path);
  const root = rootsFor(env, source.provider).find((candidate) => {
    const parts = segments(candidate, path);
    return parts !== null && validFile(source.provider, parts);
  });
  if (root === undefined) {
    throw new Error('History path is outside the provider transcript layout');
  }
  return openLocalFile(path);
};
