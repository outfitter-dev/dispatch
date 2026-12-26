import type {
  ProviderArchiveAdapter,
  ProviderArchiveRequest,
} from './archive.js';

/** Stable code for "Claude Code has nothing for Dispatch to call". */
export const CLAUDE_ARCHIVE_UNSUPPORTED = 'claude_no_native_local_archive_api';

/** Only an ID safe to paste into a shell is named in the resume command. */
const SAFE_SESSION_ID = /^[\w-]+$/;

const resumeCommand = ({ nativeKeys }: ProviderArchiveRequest): string => {
  const [key, ...others] = nativeKeys;
  const id =
    others.length === 0 && SAFE_SESSION_ID.test(key?.nativeConversationId ?? '')
      ? key?.nativeConversationId
      : '<session-id>';
  return `claude --resume ${id}`;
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
          ? `Archived in Dispatch only: Claude Code has no local archive command. The transcript is unchanged, so \`${resumeCommand(request)}\` still works (${CLAUDE_ARCHIVE_UNSUPPORTED})`
          : `Restored in Dispatch only: Claude Code has no local archive command, so its transcript was never archived (${CLAUDE_ARCHIVE_UNSUPPORTED})`,
      status: 'unsupported',
    }),
});
