# DIS-98 — bounded native Claude/Codex integration probe

Date: 2026-10-26 (America/New_York)

## Outcome

- **Codex:** native owner-addressed delivery is proven end to end for an idle,
  already-running Codex TUI. `codex queue --thread <UUID> --message <text>`
  accepted one synthetic message, the exact live conversation consumed it as a
  new turn, and the conversation returned the requested ACK. No competing
  resume process and no terminal prompt injection were used for this delivery.
- **Claude:** exact live-session observation is proven. `claude agents --json`
  reported the disposable interactive session's UUID, name, state, cwd, and
  PID; the PID/cwd matched Rex's exact block, and the native transcript recorded
  the launch prompt and ACK. Claude Code 2.1.310 exposes attach/resume/background
  and optional remote-control surfaces, but its CLI help exposes no equivalent
  owner-addressed `send`/`queue` command for this already-running interactive
  owner. Post-launch native delivery therefore remains **unproven**, not failed.
- **Hooks:** the existing Codex hook path is not healthy enough to establish the
  Rex/native binding in this probe. Codex requested trust for two new or changed
  hook definitions; the probe continued without trusting them, then displayed
  `Hook failed` / exit code 127. The existing Rex session recorder returned no
  binding for the disposable Codex block. Claude was intentionally launched in
  `--safe-mode`, so no Claude hooks were loaded or changed.

This advances the first communication slice for Codex. It does not establish
Claude wake-up delivery, hook collector health, active/busy Codex queue
semantics, interruption behavior, or remote-host behavior.

## Installed versions and local owner surfaces

```text
Rex:        0.0.1792787366-g623b2d
Rex commit: 623b2d17d416b146ce9993a7cd2dfce964ea60e5
Rex API:    revision 7 (supports 0 through 7)
Claude:     Claude Code 2.1.310
Codex:      codex-cli 0.164.0
Codex app-server daemon: 0.164.0, already running before this probe
```

All Rex commands used the explicit local server endpoint and explicitly named
the isolated session:

```sh
rex_endpoint='unix:///Users/operator/Library/Application%20Support/rex/server.sock'
rex -S "$rex_endpoint" ... -s radio-test ...
```

The live server identified itself as instance
`853e5ea9-32fa-471b-a368-806e5e6c3709` on host
`24a140f8-a090-4b21-a7a0-5c1772a68007`. No remote server, default Rex session,
or active user block was targeted.

Useful installed syntax:

```sh
codex queue --thread <SESSION_UUID_OR_EXACT_NAME> --message <TEXT>
claude agents --json --cwd <PATH>
claude attach <BACKGROUND_ID_OR_NAME>
claude --resume <SESSION_ID_OR_NAME>
```

`claude attach` is documented by the installed CLI for background sessions.
`--resume` starts or continues a conversation owner and is not a safe substitute
for sending to an already-running interactive owner.

## Isolation and identity proof

The probe created one dedicated Rex session because none named `radio-test`
existed:

```text
Rex session: session:01a17a09-1198-7aec-b38d-fe8fbfdadc7e (radio-test)
Probe cwd:   /Users/operator/grid/artifacts/dispatch-next/DIS-98
```

The session was inspected before agent launch. It contained only the shell block
created by this probe. Every subsequent launch/capture/process call named the
server, session, and block explicitly.

### Codex binding

```text
Rex window:          window:01a17a09-6f75-7357-99f3-1c324f4ceab1
Rex block:           block:01a17a09-6f60-7de2-9d2e-f0c1ae5c624a
Rex label:           dis98-codex
Native session UUID: 01a17a09-aeb8-7f50-8c01-d48082eb1cf1
Process at verify:   PID 50421, codex 0.164.0, exact probe cwd
```

Rex's `process` block method identified the block child and foreground process
as the installed Codex executable, PID 50421, in the probe cwd. Independently,
the newly created canonical Codex rollout metadata recorded the same cwd,
`codex-tui` originator, CLI 0.164.0, and the native session UUID above. Because
the hook recorder did not register this session, this is strong probe evidence
but not proof that the current automated collector can reconstruct the binding.

### Claude binding

```text
Rex window:          window:01a17a0b-15f8-70b7-a127-ecaffa6bbe0a
Rex block:           block:01a17a0b-15e1-7309-bf89-863fe4cd4ae3
Rex label:           dis98-claude
Native session UUID: 1456f31e-6d8b-4d41-a956-968dfb2ae000
Native name:         dis98-claude
Process at verify:   PID 53004, Claude Code 2.1.310, exact probe cwd
```

The UUID was assigned explicitly at launch. `claude agents --json --cwd <probe>`
then reported exactly one matching interactive session with that UUID, name,
`idle` state, cwd, and PID 53004. Rex's `process` method independently reported
the same PID/cwd and the installed Claude executable. The native transcript path
was derived from that UUID and contained only the synthetic prompt/ACK turn for
this probe (aside from provider-generated session context, which is not copied
into this note).

## Live probe commands and evidence

### 1. Codex launch and native queue

Launch, in the exact `radio-test` session:

```sh
rex -S "$rex_endpoint" run \
  -s radio-test \
  -c /Users/operator/grid/artifacts/dispatch-next/DIS-98 \
  --label dis98-codex --focus=false --json -- \
  codex --no-alt-screen --sandbox read-only --ask-for-approval on-request \
  -C /Users/operator/grid/artifacts/dispatch-next/DIS-98 \
  'DIS-98 synthetic probe. Do not call tools. Reply exactly DIS98_CODEX_READY, then wait for further messages.'
```

Codex presented a hook-trust dialog for two changed/new definitions. After
confirming the exact probe block and that there was no draft, the probe used one
explicitly targeted Rex input (`3` + Enter) to choose **continue without
trusting hooks**. This input was only dialog navigation; it was not the message
delivery test. The TUI then returned `DIS98_CODEX_READY` and became idle.

Native post-launch send, executed once from an ordinary shell:

```sh
codex queue \
  --thread 01a17a09-aeb8-7f50-8c01-d48082eb1cf1 \
  --message 'DIS-98 queued probe. Reply exactly DIS98_CODEX_QUEUED_ACK.'
```

Observed evidence, in order:

1. CLI exited 0 and returned queue message ID
   `01a17a0a-b71b-76e3-9262-4b8bd4f965e6` for the exact thread UUID.
2. The exact Rex block displayed the queued prompt and
   `DIS98_CODEX_QUEUED_ACK`.
3. The canonical native rollout recorded a distinct user turn
   `01a17a0a-b71c-76c0-bf24-13c5a5eb83a5` for the queued prompt and a completed
   agent response containing the exact ACK.

Therefore this is stronger than queue acceptance alone: submission, native
consumption, and an explicit recipient response are separately evidenced.

### 2. Claude launch and observation

Launch, in the exact `radio-test` session:

```sh
rex -S "$rex_endpoint" run \
  -s radio-test \
  -c /Users/operator/grid/artifacts/dispatch-next/DIS-98 \
  --label dis98-claude --focus=false --json -- \
  claude --safe-mode --restricted --permission-mode manual --tools '' \
  --session-id 1456f31e-6d8b-4d41-a956-968dfb2ae000 \
  -n dis98-claude \
  'DIS-98 synthetic probe. Do not call tools. Reply exactly DIS98_CLAUDE_READY, then wait for further messages.'
```

Observed evidence:

1. The exact Rex block displayed `DIS98_CLAUDE_READY` and returned to the idle
   input prompt.
2. `claude agents --json --cwd /Users/operator/grid/artifacts/dispatch-next/DIS-98`
   reported the exact UUID/name, `kind: interactive`, `status: idle`, matching
   cwd, and PID 53004.
3. Rex's exact block process reported PID 53004 and the installed Claude binary.
4. The native transcript named by the exact UUID recorded the user prompt and
   assistant ACK.

No post-launch message was sent. The installed command surface offers no
owner-addressed CLI send/queue for this live interactive owner. Trying
`claude --resume <UUID> <prompt>` could create a competing owner or copy;
starting Remote Control would require a differently launched session and a
separately verified control client. Terminal typing would only prove bytes were
queued to the TTY, not that the provider accepted a message. Those paths were
deliberately not attempted.

## Proven, source-backed, and still unknown

| Capability | Status | Evidence / boundary |
| --- | --- | --- |
| Exact Rex targeting | Proven | Explicit server + `radio-test` + exact block on every Rex action |
| Rex-to-Codex process identity | Proven for this probe | Exact block child PID/cwd plus canonical native rollout metadata |
| Idle Codex native queue submission | Proven | Exit 0 and returned queue message ID |
| Idle Codex native consumption | Proven | New turn in exact native rollout and exact Rex block |
| Idle Codex recipient ACK | Proven | Exact requested ACK in native completed response |
| Codex hook/recorder binding | Unhealthy / not proven | Hook trust was declined; hook still exited 127; recorder lookup had no binding |
| Rex-to-Claude process identity | Proven for this probe | `claude agents --json`, Rex process method, explicit UUID, transcript agree |
| Claude launch prompt and response | Proven | Exact block and native transcript recorded synthetic ACK |
| Claude post-launch owner-addressed send | Unsupported by inspected CLI / unproven | No `send`/`queue`; attach is background-only; resume risks a second writer |
| Rex terminal input as agent delivery | Not tested | Rex write acceptance is weaker than provider consumption and lacks the required interlock proof |
| Busy/interrupted delivery semantics | Not tested | Only idle Codex was exercised |
| Remote-host behavior | Not tested | Local Unix Rex server and local provider owners only |

The repository design already states the correct proof boundary: queue
acceptance is distinct from consumption; exact native identity must be retained;
and terminal writes need native transcript evidence or a recipient reply before
being treated as delivery. This probe supplies that full evidence chain for the
idle Codex path only.

## Resource ownership and cleanup

The following resources were created solely by DIS-98:

- Rex session `radio-test`
- Initial shell block `block:01a17a09-1198-7d79-8166-fce7d05939c2`
- Codex block `block:01a17a09-6f60-7de2-9d2e-f0c1ae5c624a`
- Claude block `block:01a17a0b-15e1-7309-bf89-863fe4cd4ae3`
- Codex native conversation `01a17a09-aeb8-7f50-8c01-d48082eb1cf1`
- Claude native conversation `1456f31e-6d8b-4d41-a956-968dfb2ae000`

After evidence review, the two disposable agent blocks were cleaned up. Before
closing them, the probe freshly verified:

- The Codex block still had PID 50421 as both child and foreground process in
  the exact probe cwd, was visibly at an empty input prompt, and its native
  rollout had no activity after the completed queued ACK turn.
- The Claude block still had PID 53004 as both child and foreground process in
  the exact probe cwd, was visibly at an empty input prompt, and
  `claude agents --json` reported the expected native UUID as `idle`.

Cleanup used one documented Rex block operation scoped to the exact server,
session, and two verified block IDs:

```sh
rex -S "$rex_endpoint" block close -s radio-test \
  block:01a17a09-6f60-7de2-9d2e-f0c1ae5c624a \
  block:01a17a0b-15e1-7309-bf89-863fe4cd4ae3
```

The command exited 0. Post-cleanup verification showed both exact agent blocks
as not found, neither agent PID remained, and the Claude native registry no
longer listed the disposable UUID. The `radio-test` session remains intact with
only its original `probes` window and initial shell block
`block:01a17a09-1198-7d79-8166-fce7d05939c2`. No global process kill was used,
and no other Rex block was touched.

No repository files, Git state, Linear issues, shared configuration, hook
definitions, credentials, services, or unrelated Rex resources were changed.


## Subsequent native-route qualification

The [Claude channel proof](2026-10-26-claude-native-channel.md) establishes a
local development-channel route into the same running owner. The
[Codex busy/interruption proof](2026-10-26-codex-busy-interrupted-queue.md)
establishes normal busy queue consumption and an accepted-but-unknown boundary
after interruption. Neither transport receipt is recipient acknowledgment.

These later results supersede the first probe's unknown Claude-route and busy
Codex questions. The channel currently requires explicit experimental launch
configuration; approved-plugin distribution remains a separate capability.
DIS-106 separately proves global lifecycle capture. Exact durable identity
binding and complete product recovery remain implementation/proof work under
DIS-99 through DIS-105.
