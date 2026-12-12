# Test Drive: Git network timeout recovery

**Date**: 2026-10-02 (Asia/Manila)
**Goal**: Verify a stalled remote branch lookup does not block the EdgeWorker HTTP server and is terminated automatically.
**Test Repo**: `/tmp/cyrus-git-timeout-drive/repo`

## Verification Results

### Issue-Tracker
- [x] Created issue `issue-1` / `DEF-1` with the `primary` routing label.
- [x] Issue metadata and session ID returned through F1 JSON-RPC.

### EdgeWorker
- [x] Started `session-1` using the F1 synthetic runner (no real external messages or model calls).
- [x] Injected a Git executable wrapper that sleeps 45 seconds for `ls-remote`; other commands delegate to `/usr/bin/git` against a local bare remote.
- [x] `/status` returned HTTP 200 / busy in 0.0012 seconds while the lookup was stalled.
- [x] Lookup timed out at the configured 30-second deadline and logged a warning.
- [x] Created `/tmp/cyrus-git-timeout-drive/home-verified/worktrees/DEF-1` from local `main` after the remote failure.
- [x] Session continued past workspace creation.
- [x] Session stopped cleanly; isolated F1 server shut down.

### Renderer
- [x] Two timestamped, readable thought activities appeared (acknowledgement and repository routing).
- [x] `view-session --limit 1 --offset 1` returned the routing activity and correct pagination totals.
- Search and real model tool/final-response rendering were outside this focused Git timeout test.

## Session Log

- `f1 init-test-repo --path /tmp/cyrus-git-timeout-drive/repo`
- Created local bare origin; launched F1 on port 3600 with isolated Cyrus home and `CYRUS_F1_SLACK_ENGINEERING=1`.
- `f1 ping` and `f1 status`: passed.
- JSON-RPC `createIssue` then `startSession`: passed.
- Concurrent `GET /status` during injected network stall: HTTP 200.
- Log: `Remote base branch check failed: git ls-remote timed out after 30000ms`.
- Log: `Creating git worktree ... from local main`.
- `f1 view-session --session-id session-1 --limit 1 --offset 1`: passed.
- `f1 stop-session --session-id session-1`: passed.

## Final Retrospective

The original live freeze was a synchronous `git ls-remote --heads origin main` waiting on SSH indefinitely. Stopping the stuck Git/SSH processes restored the live server and webhook acknowledgements without restarting Cyrus. The permanent change uses asynchronous, bounded remote Git operations, terminates the Unix process group at the deadline, preserves configured SSH commands/variants, and disables interactive Git credential prompting.

The real-process regression test failed before the fix because the event loop could not run a timer while Git waited. Seven network regression tests now cover responsiveness, timeout/process termination, SSH deadlines, failure details, repository SSH configuration, executable paths containing spaces/apostrophes, and alternate SSH variants. All package tests, full typecheck, edge-worker build, and changed-file Biome checks passed. Code review found no remaining actionable issues.

The running service still needs a restart to load the rebuilt code. Its active GitHub task was preserved while awaiting the operator's restart preference.

## Live Network Follow-up

After server recovery, direct `github.com:22` and one `https://github.com` check timed out. Control checks to Google and Slack returned HTTP 200; GitHub's API returned HTTP 200 in 3.7 seconds. TCP connection to `ssh.github.com:443` succeeded. This suggests a GitHub endpoint/routing problem rather than a general internet outage; no machine-wide SSH or network settings were changed.
