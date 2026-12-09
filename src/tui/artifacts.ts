export type ArtifactKind = 'file' | 'linear' | 'outpost' | 'pr';

export type ExtractedArtifact = Readonly<{
  kind: ArtifactKind;
  label: string;
  reference: string;
  url: string | null;
}>;

export type ExtractArtifactsOptions = Readonly<{
  limit?: number;
}>;

const DEFAULT_ARTIFACT_LIMIT = 32;

const NON_ISSUE_PREFIXES = new Set([
  'AES',
  'ANSI',
  'ascii',
  'CSS',
  'CVE',
  'CWE',
  'DNS',
  'ECMA',
  'ES',
  'GID',
  'HTML',
  'HTTP',
  'HTTPS',
  'IEEE',
  'ISO',
  'JSON',
  'NODE',
  'OSC',
  'PID',
  'POSIX',
  'RFC',
  'RSA',
  'SHA',
  'SQL',
  'SSH',
  'SSL',
  'TCP',
  'TLS',
  'TOML',
  'UDP',
  'UID',
  'UTF',
  'UUID',
  'YAML',
]);

const GITHUB_PR_URL_PATTERN =
  /https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)(?:[/?#][^\s)\]}>,"'`]*)?/g;
const QUALIFIED_PR_PATTERN =
  /(?:^|[\s([{"'`])([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d{1,7})(?![A-Za-z0-9_-])/g;
const BARE_PR_PATTERN = /(?:^|[\s([{"'`]|PR\s+)#(\d{1,7})(?![A-Za-z0-9_-])/gi;

const LINEAR_URL_PATTERN =
  /https?:\/\/linear\.app\/[A-Za-z0-9_.-]+\/issue\/([A-Z][A-Z0-9]{1,7}-\d{1,6})(?:\/[^\s)\]}>,"'`]*)?/g;
const LINEAR_KEY_PATTERN = /\b([A-Z][A-Z0-9]{1,7})-(\d{1,6})\b/g;

const OUTPOST_URL_PATTERN =
  /https?:\/\/[^\s)\]}>,"'`]*outpost[^\s)\]}>,"'`]*\/(?:threads?|t)\/([A-Za-z0-9_.-]+)(?:[/?#][^\s)\]}>,"'`]*)?/gi;
const OUTPOST_URI_PATTERN =
  /\b(?:outpost:(?:\/\/)?(?:thread\/)?|thread:)([A-Za-z0-9][A-Za-z0-9_.:-]{2,64})\b/gi;
const OUTPOST_TOKEN_PATTERN = /\b(thr_[A-Za-z0-9_-]{4,64})\b/g;

const GENERIC_URL_PATTERN = /https?:\/\/[^\s)\]}>,"'`]+/g;

const FILE_PATH_PATTERN =
  /(?:^|[\s([{"'`,;])((?:\/|~\/|\.\.?\/|[A-Za-z0-9_@.-]+\/)[A-Za-z0-9_@.+/-]+\.[A-Za-z0-9]{1,12}(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)?)(?=$|[\s)\]}.,;:"'`])/g;

const trimTrailingPunctuation = (value: string): string =>
  value.replace(/[.,;:!?]+$/, '');

const stripLineSuffix = (filePath: string): string =>
  filePath.replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)$/, '');

const isLikelyFilePath = (candidate: string): boolean => {
  const base = stripLineSuffix(candidate);
  if (base.startsWith('//') || base.includes('://')) {
    return false;
  }
  const segments = base.split('/').filter((segment) => segment.length > 0);
  if (segments.length < 2) {
    return false;
  }
  const last = segments.at(-1);
  if (last === undefined || !last.includes('.')) {
    return false;
  }
  const ext = last.slice(last.lastIndexOf('.') + 1);
  // Exclude pure numeric suffixes like v1.2/3.4 that aren't file extensions.
  return /[A-Za-z]/.test(ext);
};

interface ArtifactAccumulator {
  items: ExtractedArtifact[];
  linearKeys: Set<string>;
  limit: number;
  prNumbersWithUrl: Set<string>;
  seenKeys: Set<string>;
}

const pushArtifact = (
  acc: ArtifactAccumulator,
  dedupeKey: string,
  artifact: ExtractedArtifact
): void => {
  if (acc.items.length >= acc.limit || acc.seenKeys.has(dedupeKey)) {
    return;
  }
  acc.seenKeys.add(dedupeKey);
  acc.items.push(artifact);
};

const extractUrlsFirst = (text: string, acc: ArtifactAccumulator): string => {
  for (const match of text.matchAll(GITHUB_PR_URL_PATTERN)) {
    const [rawMatch, repo, prNumber] = match;
    if (
      rawMatch === undefined ||
      repo === undefined ||
      prNumber === undefined
    ) {
      continue;
    }
    const rawUrl = trimTrailingPunctuation(rawMatch);
    const label = `${repo}#${prNumber}`;
    acc.prNumbersWithUrl.add(prNumber);
    pushArtifact(acc, `pr:${label.toLowerCase()}`, {
      kind: 'pr',
      label,
      reference: label,
      url: rawUrl,
    });
  }

  for (const match of text.matchAll(LINEAR_URL_PATTERN)) {
    const [rawMatch, key] = match;
    if (rawMatch === undefined || key === undefined) {
      continue;
    }
    const rawUrl = trimTrailingPunctuation(rawMatch);
    const prefix = key.split('-')[0] ?? '';
    if (NON_ISSUE_PREFIXES.has(prefix)) {
      continue;
    }
    acc.linearKeys.add(key);
    pushArtifact(acc, `linear:${key}`, {
      kind: 'linear',
      label: key,
      reference: key,
      url: rawUrl,
    });
  }

  for (const match of text.matchAll(OUTPOST_URL_PATTERN)) {
    const [rawMatch, threadId] = match;
    if (rawMatch === undefined || threadId === undefined) {
      continue;
    }
    const rawUrl = trimTrailingPunctuation(rawMatch);
    const ref = `outpost:${threadId}`;
    pushArtifact(acc, `outpost:${threadId.toLowerCase()}`, {
      kind: 'outpost',
      label: ref,
      reference: ref,
      url: rawUrl,
    });
  }

  // Mask URLs before scanning plain text so URL paths are never mistaken for local files.
  return text.replace(GENERIC_URL_PATTERN, ' ');
};

const extractPlainReferences = (
  maskedText: string,
  acc: ArtifactAccumulator
): void => {
  for (const match of maskedText.matchAll(QUALIFIED_PR_PATTERN)) {
    const [, repo, prNumber] = match;
    if (repo === undefined || prNumber === undefined) {
      continue;
    }
    const label = `${repo}#${prNumber}`;
    acc.prNumbersWithUrl.add(prNumber);
    pushArtifact(acc, `pr:${label.toLowerCase()}`, {
      kind: 'pr',
      label,
      reference: label,
      url: null,
    });
  }

  for (const match of maskedText.matchAll(BARE_PR_PATTERN)) {
    const [, prNumber] = match;
    if (prNumber === undefined || acc.prNumbersWithUrl.has(prNumber)) {
      continue;
    }
    const label = `#${prNumber}`;
    pushArtifact(acc, `pr:#${prNumber}`, {
      kind: 'pr',
      label,
      reference: label,
      url: null,
    });
  }

  for (const match of maskedText.matchAll(LINEAR_KEY_PATTERN)) {
    const [, prefix, num] = match;
    if (
      prefix === undefined ||
      num === undefined ||
      NON_ISSUE_PREFIXES.has(prefix)
    ) {
      continue;
    }
    const key = `${prefix}-${num}`;
    if (acc.linearKeys.has(key)) {
      continue;
    }
    acc.linearKeys.add(key);
    pushArtifact(acc, `linear:${key}`, {
      kind: 'linear',
      label: key,
      reference: key,
      url: null,
    });
  }

  for (const match of maskedText.matchAll(OUTPOST_URI_PATTERN)) {
    const [, threadId] = match;
    if (threadId === undefined) {
      continue;
    }
    const ref = `outpost:${threadId}`;
    pushArtifact(acc, `outpost:${threadId.toLowerCase()}`, {
      kind: 'outpost',
      label: ref,
      reference: ref,
      url: null,
    });
  }

  for (const match of maskedText.matchAll(OUTPOST_TOKEN_PATTERN)) {
    const [, token] = match;
    if (token === undefined) {
      continue;
    }
    const ref = `outpost:${token}`;
    pushArtifact(acc, `outpost:${token.toLowerCase()}`, {
      kind: 'outpost',
      label: ref,
      reference: ref,
      url: null,
    });
  }

  for (const match of maskedText.matchAll(FILE_PATH_PATTERN)) {
    const [, candidate] = match;
    if (candidate === undefined || !isLikelyFilePath(candidate)) {
      continue;
    }
    const normalized = stripLineSuffix(candidate);
    pushArtifact(acc, `file:${normalized}`, {
      kind: 'file',
      label: candidate,
      reference: normalized,
      url: null,
    });
  }
};

/**
 * Extracts deduplicated, bounded PRs, Linear issue keys, Outpost thread refs,
 * and local file paths from agent messages, replies, and event logs.
 */
export const extractArtifacts = (
  texts: readonly string[],
  options: ExtractArtifactsOptions = {}
): ExtractedArtifact[] => {
  const limit = Math.max(0, options.limit ?? DEFAULT_ARTIFACT_LIMIT);
  if (limit === 0) {
    return [];
  }
  const acc: ArtifactAccumulator = {
    items: [],
    limit,
    linearKeys: new Set(),
    prNumbersWithUrl: new Set(),
    seenKeys: new Set(),
  };

  // First pass collects rich URLs across all texts so bare `#123` / `DIS-123`
  // references in sibling messages deduplicate against their canonical URLs.
  const maskedTexts: string[] = [];
  for (const text of texts) {
    maskedTexts.push(extractUrlsFirst(text, acc));
    if (acc.items.length >= acc.limit) {
      return acc.items;
    }
  }
  for (const masked of maskedTexts) {
    extractPlainReferences(masked, acc);
    if (acc.items.length >= acc.limit) {
      return acc.items;
    }
  }
  return acc.items;
};
