import type {
  ProviderArchiveAdapter,
  ProviderArchiveRequest,
} from './archive.js';

/** Stable code for "Claude Code has nothing for Dispatch to call". */
export const CLAUDE_ARCHIVE_UNSUPPORTED = 'claude_no_native_local_archive_api';

/** Enrolled Claude Project sessions live in the cloud, not a local transcript. */
const CLAUDE_PROJECT_PROFILE = 'claude-project';

/** Only an ID safe to paste into a shell is named in the continue command. */
const SAFE_SESSION_ID = /^[\w-]+$/;

const sessionIdForCommand = ({
  nativeKeys,
}: ProviderArchiveRequest): string => {
  const [key, ...others] = nativeKeys;
  return others.length === 0 &&
    SAFE_SESSION_ID.test(key?.nativeConversationId ?? '')
    ? (key?.nativeConversationId ?? '<session-id>')
    : '<session-id>';
};

const isClaudeProjectSession = ({
  nativeKeys,
}: ProviderArchiveRequest): boolean =>
  nativeKeys.some((key) => key.profileKey === CLAUDE_PROJECT_PROFILE);

/** How the operator can continue the conversation after a Dispatch-only archive. */
const continueHint = (request: ProviderArchiveRequest): string => {
  const id = sessionIdForCommand(request);
  return isClaudeProjectSession(request)
    ? `The cloud session is unchanged, so \`claude --teleport ${id}\` still works`
    : `The transcript is unchanged, so \`claude --resume ${id}\` still works`;
};

/**
 * Claude Code has no local archive or unarchive command (DIS-170 checked
 * 2.1.340; the command list of 2.1.358 has none either), so the Dispatch
 * archive is the only one. This adapter never starts `claude` and never touches
 * `~/.claude`: moving a transcript can break `claude --resume`, `claude purge`
 * deletes a whole project, and `claude rm` deletes a background session's
 * worktree. Replace `sync` once Claude Code ships an official way.
 */
export const createClaudeArchiveAdapter = (): ProviderArchiveAdapter => ({
  provider: 'claude',
  sync: (request) =>
    Promise.resolve({
      reason:
        request.action === 'archive'
          ? `Archived in Dispatch only: Claude Code has no local archive command. ${continueHint(request)} (${CLAUDE_ARCHIVE_UNSUPPORTED})`
          : `Claude Code has no local archive command, so its conversation was never archived (${CLAUDE_ARCHIVE_UNSUPPORTED})`,
      status: 'unsupported',
    }),
});
