# Interactive Antigravity activity and jump in Rex

[DIS-134](https://linear.app/outfitter/issue/DIS-134) was qualified on December 4, 2026 with the installed Antigravity CLI 1.5.24, Rex 0.1.0-preview.27 (API revision 31), and Bun 1.4.5. The TUI ran inside the disposable `radio-test` session in a dedicated workspace with session-local strict tool permissions.

The real Dispatch CLI reported `ready` at the initial prompt, `working` after the synthetic prompt, and `waiting_for_input` with `attention: permission` while the TUI asked to approve `/bin/cat ./proof.txt`. The pane `block:01a2429e-927c-77d0-85eb-82cf798c97b4` moved from window `window:01a2429e-928b-7e9a-9a94-61443757db90` to `window:01a2429e-91eb-7003-875c-b8b6607cca76` while the dialog was open, with PID 21747 and the same process generation.

An explicit Dispatch jump focused the same block in the new active window, confirmed by a fresh Rex view. A stale generation and a station without workspace ownership both refused the jump, and the stale request left focus unchanged. A temporary Antigravity status-line hook reported the same native conversation ID `1aaa3883-08bd-40b6-b89d-58a1f75999f1`, pane ID, and launch correlation ID before and after the move.

After a one-time approval of the verified fixture read, the marker appeared and the roster returned to `ready`. The exact native process then exited with code 0. Rex retained an `idle` report, and Dispatch reported `exited` and refused a jump with the former process generation. The test session and its two panes were removed after exit. The local evidence bundle is `/private/tmp/dis134-live.6QENmX`.

## Review follow-up

A second isolated run started `agy` as a foreground command inside a live `zsh` pane. Antigravity returned to the shell and Rex retained its `idle` report for the former Antigravity PID. The original shell PID remained live and Rex supplied no terminal-child exit receipt. Dispatch checked the Antigravity report’s owner process and showed `exited`. A directly launched `agy` pane in the same test also reported `exited` after exit code 0. Both were visible as exited in the same roster output before the exact test workspace was removed. Evidence is in `/private/tmp/dis134-shell.s4w6HK`.
