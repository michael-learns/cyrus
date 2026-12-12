import { execFile, spawn } from "node:child_process";

/** Run network Git commands without blocking webhook handling or waiting forever. */
export async function runGitNetworkCommand(
	args: string[],
	cwd: string,
	timeoutMs = 30_000,
): Promise<string> {
	const startedAt = Date.now();
	const readConfig = (key: string): Promise<string> =>
		new Promise((resolve, reject) => {
			execFile(
				"git",
				["config", "--get", key],
				{
					cwd,
					timeout: Math.min(5_000, timeoutMs),
					killSignal: "SIGKILL",
				},
				(error, stdout) => {
					if (error && error.code !== 1) reject(error);
					else resolve(stdout.trim());
				},
			);
		});
	const [configuredCommand, configuredVariant] = await Promise.all([
		process.env.GIT_SSH_COMMAND ? "" : readConfig("core.sshCommand"),
		process.env.GIT_SSH_VARIANT ? "" : readConfig("ssh.variant"),
	]);
	// GIT_SSH is an executable path, unlike the shell-interpreted commands.
	const sshExecutable = process.env.GIT_SSH;
	const sshCommand =
		process.env.GIT_SSH_COMMAND ||
		configuredCommand ||
		(sshExecutable ? `'${sshExecutable.replace(/'/g, "'\\''")}'` : "ssh");
	const variant = process.env.GIT_SSH_VARIANT || configuredVariant;
	const openSsh = variant
		? variant === "ssh"
		: /(?:^|[/\\])ssh(?:\.exe)?(?:[\s'" ]|$)/.test(sshCommand);
	const boundedSshCommand = openSsh
		? `${sshCommand} -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=2`
		: sshCommand;
	const remainingMs = timeoutMs - (Date.now() - startedAt);
	if (remainingMs <= 0)
		throw new Error(`git ${args[0]} timed out after ${timeoutMs}ms`);
	return new Promise((resolve, reject) => {
		const child = spawn("git", args, {
			cwd,
			detached: process.platform !== "win32",
			stdio: ["ignore", "pipe", "pipe"],
			env: {
				...process.env,
				GIT_TERMINAL_PROMPT: "0",
				// Preserve operator SSH wrappers while bounding connection and idle waits.
				GIT_SSH_COMMAND: boundedSshCommand,
			},
		});
		let stdout = "";
		let stderr = "";
		const kill = () => {
			try {
				if (process.platform !== "win32" && child.pid) {
					process.kill(-child.pid, "SIGKILL");
				} else {
					child.kill("SIGKILL");
				}
			} catch {
				// The process may have exited immediately before the timeout.
			}
		};
		const timer = setTimeout(() => {
			kill();
			reject(new Error(`git ${args[0]} timed out after ${timeoutMs}ms`));
		}, remainingMs);
		child.stdout.on("data", (data: Buffer) => {
			stdout += data.toString();
		});
		child.stderr.on("data", (data: Buffer) => {
			stderr = (stderr + data.toString()).slice(-8_000);
		});
		child.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on("close", (code, signal) => {
			clearTimeout(timer);
			if (code === 0) resolve(stdout);
			else
				reject(
					new Error(
						`git ${args[0]} failed (${signal ?? code}): ${stderr.trim()}`,
					),
				);
		});
	});
}
