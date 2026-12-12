import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ILogger } from "cyrus-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SkillsPluginResolver } from "../src/SkillsPluginResolver.js";

function createTestLogger(): ILogger {
	const logger = {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn(),
		withContext: () => logger,
	};
	return logger as unknown as ILogger;
}

async function writeSkill(
	dir: string,
	frontmatterName?: string,
): Promise<void> {
	await mkdir(dir, { recursive: true });
	const nameLine = frontmatterName ? `name: ${frontmatterName}\n` : "";
	await writeFile(
		join(dir, "SKILL.md"),
		`---\n${nameLine}description: test\n---\n\nbody\n`,
	);
}

describe("SkillsPluginResolver.resolveClaudePluginSkills", () => {
	let root: string;
	let claudeDir: string;
	let logger: ILogger;
	let resolver: SkillsPluginResolver;
	let flatPlugin: string;
	let manifestPlugin: string;

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "cyrus-claude-plugins-"));
		claudeDir = join(root, "claude");
		logger = createTestLogger();
		resolver = new SkillsPluginResolver(join(root, "cyrus"), logger, claudeDir);

		// Plugin with its manifest at the root and a flat skills/ directory.
		flatPlugin = join(root, "cache", "flat", "1.0.0");
		await writeFile(
			join(await mkdirp(flatPlugin), "plugin.json"),
			JSON.stringify({ name: "flat" }),
		);
		await writeSkill(join(flatPlugin, "skills", "alpha"));
		await writeSkill(join(flatPlugin, "skills", "beta"), "beta-renamed");
		await mkdir(join(flatPlugin, "skills", "not-a-skill"), { recursive: true });

		// Plugin whose manifest lists nested skill paths, plus a folder of skills
		// and a path escaping the plugin directory.
		manifestPlugin = join(root, "cache", "nested", "2.0.0");
		await mkdir(join(manifestPlugin, ".claude-plugin"), { recursive: true });
		await writeFile(
			join(manifestPlugin, ".claude-plugin", "plugin.json"),
			JSON.stringify({
				name: "nested",
				skills: ["./skills/group/gamma", "./extra", "../../flat/1.0.0/skills"],
			}),
		);
		await writeSkill(join(manifestPlugin, "skills", "group", "gamma"));
		await writeSkill(join(manifestPlugin, "skills", "group", "unlisted"));
		await writeSkill(join(manifestPlugin, "extra", "delta"));

		await mkdir(join(claudeDir, "plugins"), { recursive: true });
		await writeFile(
			join(claudeDir, "plugins", "installed_plugins.json"),
			JSON.stringify({
				version: 2,
				plugins: {
					"flat@market": [{ scope: "user", installPath: flatPlugin }],
					"nested@other-market": [
						{ scope: "user", installPath: manifestPlugin },
					],
					"project-only@market": [
						{
							scope: "project",
							projectPath: "/somewhere",
							installPath: flatPlugin,
						},
					],
				},
			}),
		);
	});

	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	it("returns nothing when no plugins are configured", async () => {
		await expect(
			resolver.resolveClaudePluginSkills(undefined),
		).resolves.toEqual({ skillNames: [], pluginRoots: [], skillDirs: {} });
		await expect(resolver.resolveClaudePluginSkills([])).resolves.toEqual({
			skillNames: [],
			pluginRoots: [],
			skillDirs: {},
		});
	});

	it("lists a flat plugin's skills as plugin:skill, preferring the frontmatter name", async () => {
		const result = await resolver.resolveClaudePluginSkills(["flat"]);

		expect(result).toEqual({
			skillNames: ["flat:alpha", "flat:beta-renamed"],
			pluginRoots: [flatPlugin],
			skillDirs: {
				"flat:alpha": join(flatPlugin, "skills", "alpha"),
				"flat:beta-renamed": join(flatPlugin, "skills", "beta"),
			},
		});
	});

	it("follows manifest skill paths inside the plugin, and ignores ones that leave it", async () => {
		const result = await resolver.resolveClaudePluginSkills([
			"nested@other-market",
		]);

		expect(result).toEqual({
			skillNames: ["nested:gamma", "nested:delta"],
			pluginRoots: [manifestPlugin],
			skillDirs: {
				"nested:gamma": join(manifestPlugin, "skills", "group", "gamma"),
				"nested:delta": join(manifestPlugin, "extra", "delta"),
			},
		});
	});

	it("skips plugins that are missing or installed only for another project", async () => {
		const result = await resolver.resolveClaudePluginSkills([
			"missing",
			"project-only",
			"flat",
		]);

		expect(result.skillNames).toEqual(["flat:alpha", "flat:beta-renamed"]);
		expect(logger.warn).toHaveBeenCalledTimes(2);
	});

	it("returns nothing when Claude Code has no plugin record", async () => {
		await rm(join(claudeDir, "plugins"), { recursive: true, force: true });

		await expect(resolver.resolveClaudePluginSkills(["flat"])).resolves.toEqual(
			{
				skillNames: [],
				pluginRoots: [],
				skillDirs: {},
			},
		);
	});
});

describe("SkillsPluginResolver.expandPluginSkillCommands", () => {
	let root: string;
	let resolver: SkillsPluginResolver;
	let logger: ILogger;
	let skillDir: string;

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "cyrus-skill-commands-"));
		const claudeDir = join(root, "claude");
		logger = createTestLogger();
		resolver = new SkillsPluginResolver(join(root, "cyrus"), logger, claudeDir);

		const plugin = join(root, "cache", "pstack", "1.0.0");
		await writeFile(
			join(await mkdirp(plugin), "plugin.json"),
			JSON.stringify({ name: "pstack" }),
		);
		skillDir = join(plugin, "skills", "bro");
		await mkdir(skillDir, { recursive: true });
		await writeFile(
			join(skillDir, "SKILL.md"),
			"---\nname: bro\ndescription: Restate plainly.\ndisable-model-invocation: true\n---\n\nRestate your last message simply.\n",
		);

		await mkdir(join(claudeDir, "plugins"), { recursive: true });
		await writeFile(
			join(claudeDir, "plugins", "installed_plugins.json"),
			JSON.stringify({
				plugins: {
					"pstack@market": [{ scope: "user", installPath: plugin }],
				},
			}),
		);
	});

	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	function invokedBlock(): string {
		return [
			'<invoked_skill name="pstack:bro">',
			`The user invoked the skill /pstack:bro in the message above. Follow these instructions for that request. Paths in them are relative to the skill's directory: ${skillDir}`,
			"",
			"Restate your last message simply.",
			"</invoked_skill>",
		].join("\n");
	}

	it("appends the skill's instructions, without frontmatter, to a message starting with the command", async () => {
		const text = "/pstack:bro what does #2898 change?";

		await expect(
			resolver.expandPluginSkillCommands(text, ["pstack"]),
		).resolves.toBe(`${text}\n\n${invokedBlock()}`);
	});

	it("expands a command after a leading mention, once even if repeated", async () => {
		const text = "@Cyrus /pstack:bro please. Then /pstack:bro again";

		await expect(
			resolver.expandPluginSkillCommands(text, ["pstack"]),
		).resolves.toBe(`${text}\n\n${invokedBlock()}`);
	});

	it("leaves text unchanged when the command names an unknown skill or plugin", async () => {
		for (const text of [
			"/pstack:nope do it",
			"/other:bro do it",
			"see https://example.com/pstack:bro",
			"path/pstack:bro is not a command",
		]) {
			await expect(
				resolver.expandPluginSkillCommands(text, ["pstack"]),
			).resolves.toBe(text);
		}
	});

	it("leaves text unchanged when the plugin is not exposed in claudePluginSkills", async () => {
		const text = "/pstack:bro hi";

		await expect(
			resolver.expandPluginSkillCommands(text, undefined),
		).resolves.toBe(text);
		await expect(
			resolver.expandPluginSkillCommands(text, ["mattpocock-skills"]),
		).resolves.toBe(text);
	});
});

async function mkdirp(dir: string): Promise<string> {
	await mkdir(dir, { recursive: true });
	return dir;
}
