import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { GitService } from "../src/GitService.js";
import { runGitNetworkCommand } from "../src/git-network-command.js";

let directory: string;
let originalPath: string | undefined;
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "cyrus-git-network-"));
	originalPath = process.env.PATH;
	process.env.PATH = `${directory}:${originalPath}`;
});
afterEach(() => {
	process.env.PATH = originalPath;
	rmSync(directory, { recursive: true, force: true });
});

it("keeps the event loop responsive during a remote branch check", async () => {
	writeFileSync(
		join(directory, "git"),
		`#!/bin/sh
if [ "$1" = config ]; then exit 1; fi
if [ "$1" = rev-parse ]; then exit 1; fi
sleep 0.3
printf 'abc123\\trefs/heads/main\\n'
`,
		{ mode: 0o755 },
	);
	let responsive = false;
	const timer = setTimeout(() => {
		responsive = true;
	}, 20);
	try {
		expect(await new GitService().branchExists("main", directory)).toBe(true);
		expect(responsive).toBe(true);
	} finally {
		clearTimeout(timer);
	}
});

it("terminates a stalled Git process at the deadline", async () => {
	writeFileSync(
		join(directory, "git"),
		`#!/bin/sh
if [ "$1" = config ]; then exit 1; fi
printf '%s' "$$" > "${directory}/pid"
trap '' TERM
sleep 10
`,
		{ mode: 0o755 },
	);
	const start = Date.now();
	await expect(
		runGitNetworkCommand(["ls-remote", "origin"], directory, 1_500),
	).rejects.toThrow("timed out");
	expect(Date.now() - start).toBeLessThan(4_000);
	const pid = Number(readFileSync(join(directory, "pid"), "utf8"));
	await new Promise((resolve) => setTimeout(resolve, 50));
	expect(() => process.kill(pid, 0)).toThrow();
});

it("bounds SSH waits and disables interactive credential prompts", async () => {
	writeFileSync(
		join(directory, "git"),
		`#!/bin/sh
if [ "$1" = config ]; then exit 1; fi
printf '%s\n%s' "$GIT_TERMINAL_PROMPT" "$GIT_SSH_COMMAND"
`,
		{ mode: 0o755 },
	);
	const output = await runGitNetworkCommand(["fetch", "origin"], directory);
	expect(output.split("\n")[0]).toBe("0");
	expect(output).toContain("BatchMode=yes");
	expect(output).toContain("ConnectTimeout=10");
	expect(output).toContain("ServerAliveCountMax=2");
});

it("reports remote failures with stderr", async () => {
	writeFileSync(
		join(directory, "git"),
		`#!/bin/sh
if [ "$1" = config ]; then exit 1; fi
printf 'connection refused' >&2
exit 128
`,
		{ mode: 0o755 },
	);
	await expect(
		runGitNetworkCommand(["fetch", "origin"], directory),
	).rejects.toThrow("connection refused");
});

it("preserves a repository's custom SSH command", async () => {
	execFileSync("git", ["init", directory]);
	const wrapper = join(directory, "custom-ssh");
	writeFileSync(wrapper, "#!/bin/sh\necho custom-ssh-used >&2\nexit 128\n", {
		mode: 0o755,
	});
	execFileSync("git", ["-C", directory, "config", "core.sshCommand", wrapper]);
	execFileSync("git", [
		"-C",
		directory,
		"remote",
		"add",
		"origin",
		"ssh://git@invalid.example/repo",
	]);
	await expect(
		runGitNetworkCommand(["ls-remote", "origin"], directory, 2_000),
	).rejects.toThrow("custom-ssh-used");
});

it("preserves GIT_SSH executable paths containing spaces", async () => {
	execFileSync("git", ["init", directory]);
	execFileSync("git", [
		"-C",
		directory,
		"remote",
		"add",
		"origin",
		"ssh://git@invalid.example/repo",
	]);
	const wrapper = join(directory, "custom's ssh");
	writeFileSync(
		wrapper,
		"#!/bin/sh\necho spaced-wrapper-used >&2\nexit 128\n",
		{ mode: 0o755 },
	);
	const original = process.env.GIT_SSH;
	process.env.GIT_SSH = wrapper;
	try {
		await expect(
			runGitNetworkCommand(["ls-remote", "origin"], directory, 2_000),
		).rejects.toThrow("spaced-wrapper-used");
	} finally {
		if (original === undefined) delete process.env.GIT_SSH;
		else process.env.GIT_SSH = original;
	}
});

it("does not pass OpenSSH options to a configured plink variant", async () => {
	execFileSync("git", ["init", directory]);
	const wrapper = join(directory, "custom-plink");
	writeFileSync(
		wrapper,
		`#!/bin/sh
for arg in "$@"; do
 if [ "$arg" = -o ]; then echo unsupported-option >&2; exit 128; fi
done
echo plink-used >&2
exit 128
`,
		{ mode: 0o755 },
	);
	execFileSync("git", ["-C", directory, "config", "core.sshCommand", wrapper]);
	execFileSync("git", ["-C", directory, "config", "ssh.variant", "plink"]);
	execFileSync("git", [
		"-C",
		directory,
		"remote",
		"add",
		"origin",
		"ssh://git@invalid.example/repo",
	]);
	await expect(
		runGitNetworkCommand(["ls-remote", "origin"], directory, 2_000),
	).rejects.toThrow("plink-used");
});
