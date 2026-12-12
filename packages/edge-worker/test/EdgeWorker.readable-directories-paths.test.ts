import { homedir } from "node:os";
import { join } from "node:path";
import type { EdgeWorkerConfig } from "cyrus-core";
import { describe, expect, it } from "vitest";
import { EdgeWorker } from "../src/EdgeWorker.js";

describe("EdgeWorker additional readable directory normalization", () => {
	it("expands ~/ in additionalReadableDirectories", () => {
		const input = {
			cyrusHome: "/tmp/cyrus-home",
			repositories: [],
			additionalReadableDirectories: ["~/.claude/scripts", "/opt/shared"],
		} as EdgeWorkerConfig;

		const normalized = (EdgeWorker as any).normalizeConfigPaths(input);

		expect(normalized.additionalReadableDirectories).toEqual([
			join(homedir(), ".claude/scripts"),
			"/opt/shared",
		]);
	});
});
