# Queue pipe deadline fixture

Run `bun test __tests__/codex-queue.test.ts -t 'descendant retains the pipes'`. The shell exits successfully, leaving a short-lived descendant holding stdout and stderr. The runner must still time out at its 50 ms deadline, report both streams truncated and finish in under one second. The test retains the descendant PID for cleanup.

The previous fixture inserted the PID filename into a generated shell script. A filename containing an apostrophe broke parsing and left no PID file. The revised fixture passes the filename as one argument to a fixed script and starts the shell directly. It also checks the PID and the parent's exit code, distinguishing a pipe timeout from a stalled parent. No provider process is involved.
