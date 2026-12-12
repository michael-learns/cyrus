import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	SlackConversationContextService,
	type SlackConversationManifest,
} from "../src/SlackConversationContextService.js";

const PNG = Buffer.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
	0x48, 0x44, 0x52,
]);

function persistedTextFootprint(value: unknown): number {
	if (typeof value === "string") return value.length;
	if (Array.isArray(value))
		return value.reduce(
			(total, item) => total + persistedTextFootprint(item),
			0,
		);
	if (value && typeof value === "object")
		return Object.values(value).reduce(
			(total, item) => total + persistedTextFootprint(item),
			0,
		);
	return 0;
}

describe("SlackConversationContextService", () => {
	let cyrusHome: string;
	let fetchMock: ReturnType<typeof vi.fn>;

	beforeEach(async () => {
		cyrusHome = await mkdtemp(join(tmpdir(), "cyrus-slack-context-"));
		fetchMock = vi.fn();
	});

	afterEach(async () => {
		await rm(cyrusHome, { recursive: true, force: true });
	});

	function service() {
		return new SlackConversationContextService({
			cyrusHome,
			fetch: fetchMock as typeof fetch,
		});
	}

	it("normalizes ordered authors, labeled links, and forwarded content through the kickoff", async () => {
		const result = await service().capture({
			teamId: "T1",
			channelId: "C1",
			threadTs: "1.000",
			kickoffTs: "3.000",
			threadPermalink: "https://workspace.slack.com/archives/C1/p1",
			token: "xoxb-never-persist-this",
			messages: [
				{ user: "U3", text: "after", ts: "4.000" },
				{
					user: "U2",
					user_profile: { display_name: "Mina" },
					text: "See <https://example.com/spec|the spec>",
					ts: "3.000",
					attachments: [
						{
							is_share: true,
							author_name: "Ari",
							channel_name: "eng",
							text: "Forwarded decision",
							title: "Incident",
							title_link: "https://example.com/incident",
						},
					],
				},
				{
					user: "U1",
					text: "root",
					ts: "1.000",
					blocks: [
						{
							type: "rich_text",
							elements: [
								{
									type: "link",
									url: "https://example.com/runbook",
									text: "runbook",
								},
							],
						},
					],
				},
			],
		});

		expect(result.manifest.messages).toEqual([
			expect.objectContaining({ ts: "1.000", author: "U1", text: "root" }),
			expect.objectContaining({
				ts: "3.000",
				author: "Mina",
				links: [
					{ label: "the spec", url: "https://example.com/spec" },
					{ label: "Incident", url: "https://example.com/incident" },
				],
				forwarded: [
					{ author: "Ari", source: "#eng", text: "Forwarded decision" },
				],
			}),
		]);
		expect(result.manifest.messages[0].links).toEqual([
			{ label: "runbook", url: "https://example.com/runbook" },
		]);
		const transcript = await readFile(result.transcriptPath, "utf8");
		expect(transcript).toContain("Forwarded decision");
		expect(transcript).not.toContain("after");
		expect(result.directory.startsWith(cyrusHome)).toBe(true);
	});

	it("preserves an ordinary GitHub attachment when the Slack message text is empty", async () => {
		const result = await service().capture({
			teamId: "T1",
			channelId: "C1",
			threadTs: "1.000",
			kickoffTs: "1.000",
			threadPermalink: "https://workspace.slack.com/archives/C1/p1",
			token: "xoxb-secret",
			messages: [
				{
					user: "UAPP",
					text: "",
					ts: "1.000",
					attachments: [
						{
							footer: "GitHub",
							text: "Implement GitHub issue #451 end-to-end. The payroll engine sends an unsupported field.",
							fallback: "Issue opened by Cyrus",
						},
					],
				},
			],
		});

		expect(result.manifest.messages).toEqual([
			{
				ts: "1.000",
				author: "UAPP",
				text: "",
				links: [],
				attachments: [
					{
						author: "GitHub",
						text: "Implement GitHub issue #451 end-to-end. The payroll engine sends an unsupported field.",
					},
				],
				forwarded: [],
				files: [],
			},
		]);
		expect(await readFile(result.transcriptPath, "utf8")).toContain(
			"[Attachment from GitHub]\nImplement GitHub issue #451 end-to-end.",
		);
	});

	it("preserves a GitHub issue link embedded in the attachment title ahead of unrelated body references", async () => {
		const result = await service().capture({
			teamId: "T1",
			channelId: "C1",
			threadTs: "1.000",
			kickoffTs: "1.000",
			threadPermalink: "https://workspace.slack.com/archives/C1/p1",
			token: "xoxb-secret",
			messages: [
				{
					ts: "1.000",
					text: "",
					bot_profile: { name: "GitHub" },
					attachments: [
						{
							footer: "GitHub",
							title:
								"<https://github.com/example/payroll/issues/941|#941 [Support #170] Display Leave name>",
							text: "Support ticket <https://github.com/example/payroll/pull/170|#170> — app_bug reported from payroll.",
							fallback: "Issue opened by support bot",
						},
					],
				},
			],
		});
		expect(result.manifest.messages[0].links).toEqual([
			{
				label: "#941 [Support #170] Display Leave name",
				url: "https://github.com/example/payroll/issues/941",
			},
		]);
		expect(await readFile(result.transcriptPath, "utf8")).toBe(
			"Slack thread: https://workspace.slack.com/archives/C1/p1\n\n" +
				"[1.000] GitHub\n\n[Attachment from GitHub]\n" +
				"<https://github.com/example/payroll/issues/941|#941 [Support #170] Display Leave name>\n" +
				"Support ticket <https://github.com/example/payroll/pull/170|#170> — app_bug reported from payroll.\n" +
				"Link: #941 [Support #170] Display Leave name — https://github.com/example/payroll/issues/941\n\n",
		);
	});

	it("preserves the root and newest 199 messages and explicitly records message and text truncation", async () => {
		const messages = Array.from({ length: 205 }, (_, index) => ({
			user: `U${index}`,
			text: index === 204 ? "n".repeat(100_500) : `message-${index}`,
			ts: `${String(index + 1).padStart(3, "0")}.000`,
		}));
		const result = await service().capture({
			teamId: "T1",
			channelId: "C1",
			threadTs: "001.000",
			kickoffTs: "205.000",
			threadPermalink: "https://workspace.slack.com/archives/C1/p1",
			token: "xoxb-secret",
			messages,
		});

		expect(result.manifest.messages).toHaveLength(2);
		expect(result.manifest.messages[0].ts).toBe("001.000");
		expect(result.manifest.messages[1].ts).toBe("205.000");
		expect(
			persistedTextFootprint(result.manifest.messages),
		).toBeLessThanOrEqual(100_000);
		expect(result.manifest.truncations).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ kind: "messages", omitted: 5 }),
				expect.objectContaining({ kind: "text" }),
			]),
		);
	});

	it("budgets every persisted message string while preserving distinct root and kickoff records", async () => {
		const result = await service().capture({
			teamId: "T1",
			channelId: "C1",
			threadTs: "1.000",
			kickoffTs: "2.000",
			threadPermalink: "https://workspace.slack.com/archives/C1/p1",
			token: "xoxb-secret",
			messages: [
				{
					user_profile: { display_name: "root-author".repeat(2_000) },
					text: "r".repeat(40_000),
					ts: "1.000",
					blocks: [
						{
							type: "rich_text",
							elements: [
								{
									type: "link",
									text: "label".repeat(2_000),
									url: `https://example.com/${"u".repeat(20_000)}`,
								},
							],
						},
					],
					attachments: [
						{
							is_share: true,
							author_name: "forward-author".repeat(1_000),
							text: "forwarded".repeat(4_000),
						},
					],
					files: [
						{
							id: "file-id".repeat(1_000),
							name: "file-name".repeat(1_000),
							mimetype: "application/pdf",
						},
					],
				},
				{
					user_profile: { display_name: "kickoff-author".repeat(10_000) },
					text: "implement this now",
					ts: "2.000",
				},
			],
		});

		expect(result.manifest.messages.map((message) => message.ts)).toEqual([
			"1.000",
			"2.000",
		]);
		expect(result.manifest.messages[1].text).toContain("implement this now");
		expect(
			persistedTextFootprint(result.manifest.messages),
		).toBeLessThanOrEqual(100_000);
		expect(result.manifest.truncations).toContainEqual(
			expect.objectContaining({ kind: "text" }),
		);
	});

	it("allows exactly 100,000 persisted message characters and truncates the next character", async () => {
		const capture = (textLength: number, kickoffTs: string) =>
			service().capture({
				teamId: "T1",
				channelId: "C1",
				threadTs: kickoffTs,
				kickoffTs,
				threadPermalink: "https://workspace.slack.com/archives/C1/p1",
				token: "xoxb-secret",
				messages: [{ user: "U", text: "x".repeat(textLength), ts: "1" }],
			});
		const exact = await capture(99_998, "1");
		const over = await capture(99_999, "2");

		expect(persistedTextFootprint(exact.manifest.messages)).toBe(100_000);
		expect(exact.manifest.truncations.some(({ kind }) => kind === "text")).toBe(
			false,
		);
		expect(persistedTextFootprint(over.manifest.messages)).toBe(100_000);
		expect(over.manifest.truncations).toContainEqual(
			expect.objectContaining({ kind: "text" }),
		);
	});

	it("downloads a valid Slack PNG with auth and gives an unsafe source name a safe local name", async () => {
		fetchMock.mockResolvedValueOnce(
			new Response(PNG, {
				status: 200,
				headers: {
					"content-type": "image/png",
					"content-length": String(PNG.length),
				},
			}),
		);
		const result = await service().capture({
			teamId: "T1",
			channelId: "C1",
			threadTs: "1.000",
			kickoffTs: "1.000",
			threadPermalink: "https://workspace.slack.com/archives/C1/p1",
			token: "xoxb-secret",
			messages: [
				{
					user: "U1",
					text: "image",
					ts: "1.000",
					files: [
						{
							id: "F/../1",
							name: "../../token-xoxb-secret.png",
							mimetype: "image/png",
							size: PNG.length,
							url_private_download:
								"https://files.slack.com/files-pri/T1-F1/download/image.png",
						},
					],
				},
			],
		});

		expect(fetchMock).toHaveBeenCalledWith(
			"https://files.slack.com/files-pri/T1-F1/download/image.png",
			expect.objectContaining({
				redirect: "manual",
				headers: { Authorization: "Bearer xoxb-secret" },
			}),
		);
		const file = result.manifest.messages[0].files[0];
		expect(file).toEqual(
			expect.objectContaining({
				status: "downloaded",
				localPath: "images/image-001.png",
			}),
		);
		expect(file.localPath).not.toContain("..");
		expect(await readFile(join(result.directory, file.localPath!))).toEqual(
			PNG,
		);
	});

	it("keeps successive caller-owned image captures immutable by event", async () => {
		const firstImage = Buffer.concat([PNG, Buffer.from("first")]);
		const secondImage = Buffer.concat([PNG, Buffer.from("second")]);
		fetchMock
			.mockResolvedValueOnce(
				new Response(firstImage, {
					headers: { "content-type": "image/png" },
				}),
			)
			.mockResolvedValueOnce(
				new Response(secondImage, {
					headers: { "content-type": "image/png" },
				}),
			);
		const captureRoot = join(cyrusHome, "slack-workspaces", "C1_1");
		const capture = (eventId: string, ts: string) =>
			service().capture({
				teamId: "T1",
				channelId: "C1",
				threadTs: "1.000",
				kickoffTs: ts,
				threadPermalink: "https://workspace.slack.com/archives/C1/p1",
				token: "xoxb-secret",
				captureRoot,
				eventId,
				messages: [
					{
						user: "U1",
						text: eventId,
						ts,
						files: [
							{
								id: `F-${eventId}`,
								name: "screen.png",
								mimetype: "image/png",
								url_private: `https://files.slack.com/${eventId}.png`,
							},
						],
					},
				],
			});

		const first = await capture("event-one", "1.000");
		const firstPath = first.manifest.messages[0].files[0].localPath;
		expect(firstPath).toBe("images/event-one/image-001.png");
		expect(await readFile(join(captureRoot, firstPath!))).toEqual(firstImage);

		const second = await capture("event-two", "2.000");
		const secondPath = second.manifest.messages[0].files[0].localPath;
		expect(secondPath).toBe("images/event-two/image-001.png");
		expect(await readFile(join(captureRoot, firstPath!))).toEqual(firstImage);
		expect(await readFile(join(captureRoot, secondPath!))).toEqual(secondImage);
	});

	it("persists trusted effective MIME for missing and inaccurate Slack metadata", async () => {
		const pdf = Buffer.from("%PDF-1.7\n");
		fetchMock.mockImplementation(async (url) => {
			const missing = String(url).endsWith("notes.txt");
			const bytes = missing ? Buffer.from("hello") : pdf;
			return new Response(bytes, {
				headers: {
					"content-type": missing ? "text/plain" : "application/octet-stream",
					"content-length": String(bytes.length),
				},
			});
		});

		const result = await service().capture({
			teamId: "T1",
			channelId: "C1",
			threadTs: "1.000",
			kickoffTs: "1.000",
			threadPermalink: "https://workspace.slack.com/archives/C1/p1",
			token: "xoxb-secret",
			messages: [
				{
					user: "U1",
					text: "files",
					ts: "1.000",
					files: [
						{
							id: "F-TEXT",
							name: "notes.txt",
							url_private: "https://files.slack.com/notes.txt",
						},
						{
							id: "F-PDF",
							name: "report.pdf",
							mimetype: "text/plain",
							url_private: "https://files.slack.com/report.pdf",
						},
					],
				},
			],
		});

		expect(
			result.manifest.messages[0].files.map(({ status, mimeType }) => ({
				status,
				mimeType,
			})),
		).toEqual([
			{ status: "downloaded", mimeType: "text/plain" },
			{ status: "downloaded", mimeType: "application/pdf" },
		]);
	});

	it("keeps a byte-detected PNG with generic declared MIME as a regular attachment", async () => {
		fetchMock.mockResolvedValue(
			new Response(PNG, {
				headers: {
					"content-type": "application/octet-stream",
					"content-length": String(PNG.length),
				},
			}),
		);

		const result = await service().capture({
			teamId: "T1",
			channelId: "C1",
			threadTs: "1.000",
			kickoffTs: "1.000",
			threadPermalink: "https://workspace.slack.com/archives/C1/p1",
			token: "xoxb-secret",
			captureRoot: cyrusHome,
			eventId: "generic-image",
			messages: [
				{
					user: "U1",
					text: "generic image",
					ts: "1.000",
					files: [
						{
							id: "F-PNG",
							name: "image.bin",
							mimetype: "application/octet-stream",
							url_private: "https://files.slack.com/image.bin",
						},
					],
				},
			],
		});

		const file = result.manifest.messages[0].files[0];
		expect(file).toEqual({
			id: "F-PNG",
			name: "image.bin",
			mimeType: "image/png",
			status: "downloaded",
			directImageEligible: false,
			reason: undefined,
			localPath: "attachments/generic-image/file-001.png",
		});
		await expect(
			readFile(join(result.directory, file.localPath!)),
		).resolves.toEqual(PNG);
	});

	it("captures regular non-media files into a caller-owned safe attachment directory", async () => {
		const files = [
			["report.pdf", "application/pdf", Buffer.from("%PDF-1.7")],
			["notes.txt", "text/plain", Buffer.from("hello")],
			["table.csv", "text/csv", Buffer.from("name,value\na,1\n")],
			["page.html", "text/html", Buffer.from("<h1>hello</h1>")],
			[
				"sheet.xlsx",
				"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
				Buffer.from("PK\x03\x04"),
			],
			[
				"deck.pptx",
				"application/vnd.openxmlformats-officedocument.presentationml.presentation",
				Buffer.from("PK\x03\x04"),
			],
			["archive.zip", "application/zip", Buffer.from("PK\x03\x04")],
			["tool.exe", "application/octet-stream", Buffer.from("MZ\x90\x00")],
			[
				"unknown.bin",
				"application/octet-stream",
				Buffer.from([0xde, 0xad, 0xbe, 0xef]),
			],
		] as const;
		fetchMock.mockImplementation(async (url) => {
			const index = Number(
				new URL(String(url)).pathname.match(/\/(\d+)$/)?.[1],
			);
			const [_name, mime, bytes] = files[index]!;
			return new Response(bytes, {
				headers: {
					"content-type": mime,
					"content-length": String(bytes.length),
				},
			});
		});
		const destinationRoot = join(cyrusHome, "caller-owned");
		const result = await service().capture({
			teamId: "T1",
			channelId: "C1",
			threadTs: "1",
			kickoffTs: "1",
			threadPermalink: "https://workspace.slack.com/archives/C1/p1",
			token: "xoxb-secret",
			captureRoot: destinationRoot,
			eventId: "event/../capture",
			messages: [
				{
					user: "U1",
					text: "files",
					ts: "1",
					files: files.map(([name, mimetype], index) => ({
						id: `F${index}`,
						name,
						mimetype,
						url_private: `https://files.slack.com/${index}`,
					})),
				},
			],
		});

		expect(
			result.manifest.messages[0].files.map(({ status, localPath }) => ({
				status,
				localPath,
			})),
		).toEqual([
			{
				status: "downloaded",
				localPath: "attachments/event-capture/file-001.pdf",
			},
			{
				status: "downloaded",
				localPath: "attachments/event-capture/file-002.txt",
			},
			{
				status: "downloaded",
				localPath: "attachments/event-capture/file-003.csv",
			},
			{
				status: "downloaded",
				localPath: "attachments/event-capture/file-004.html",
			},
			{
				status: "downloaded",
				localPath: "attachments/event-capture/file-005.xlsx",
			},
			{
				status: "downloaded",
				localPath: "attachments/event-capture/file-006.pptx",
			},
			{
				status: "downloaded",
				localPath: "attachments/event-capture/file-007.zip",
			},
			{
				status: "downloaded",
				localPath: "attachments/event-capture/file-008.exe",
			},
			{
				status: "downloaded",
				localPath: "attachments/event-capture/file-009.bin",
			},
		]);
		expect(
			await readFile(
				join(destinationRoot, "attachments/event-capture/file-001.pdf"),
			),
		).toEqual(files[0][2]);
		const manifest = await readFile(result.manifestPath, "utf8");
		expect(manifest).not.toContain("xoxb-secret");
	});

	it("rejects media before it can be staged when any capture signal identifies it", async () => {
		fetchMock
			.mockResolvedValueOnce(
				new Response(Buffer.from("hello"), {
					headers: { "content-type": "audio/mpeg" },
				}),
			)
			.mockResolvedValueOnce(
				new Response(Buffer.from([0x49, 0x44, 0x33, 0x04]), {
					headers: { "content-type": "application/octet-stream" },
				}),
			);
		const result = await service().capture({
			teamId: "T1",
			channelId: "C1",
			threadTs: "1",
			kickoffTs: "1",
			threadPermalink: "https://workspace.slack.com/archives/C1/p1",
			token: "xoxb-secret",
			messages: [
				{
					user: "U1",
					text: "media",
					ts: "1",
					files: [
						{
							id: "declared",
							name: "one.bin",
							mimetype: "audio/mpeg",
							url_private: "https://files.slack.com/declared",
						},
						{
							id: "extension",
							name: "voice.ogg",
							mimetype: "application/octet-stream",
							url_private: "https://files.slack.com/extension",
						},
						{
							id: "header",
							name: "three.bin",
							mimetype: "application/octet-stream",
							url_private: "https://files.slack.com/header",
						},
						{
							id: "bytes",
							name: "four.bin",
							mimetype: "application/octet-stream",
							url_private: "https://files.slack.com/bytes",
						},
					],
				},
			],
		});

		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(
			result.manifest.messages[0].files.map((file) => file.reason),
		).toEqual(["media_type", "media_type", "media_type", "media_type"]);
		expect(
			result.manifest.messages[0].files.every((file) => !file.localPath),
		).toBe(true);
	});

	it("stops regular attachment capture after the twentieth file", async () => {
		fetchMock.mockImplementation(
			async () =>
				new Response(Buffer.from("hello"), {
					headers: { "content-type": "text/plain" },
				}),
		);
		const result = await service().capture({
			teamId: "T1",
			channelId: "C1",
			threadTs: "1",
			kickoffTs: "1",
			threadPermalink: "https://workspace.slack.com/archives/C1/p1",
			token: "xoxb-secret",
			messages: [
				{
					user: "U1",
					text: "files",
					ts: "1",
					files: Array.from({ length: 21 }, (_, index) => ({
						id: `F${index}`,
						name: `${index}.txt`,
						mimetype: "text/plain",
						url_private: `https://files.slack.com/${index}`,
					})),
				},
			],
		});

		expect(fetchMock).toHaveBeenCalledTimes(20);
		expect(result.manifest.messages[0].files[20]).toEqual(
			expect.objectContaining({ reason: "file_limit" }),
		);
	});

	it("applies the 25 MiB non-image limit before downloading", async () => {
		const result = await service().capture({
			teamId: "T1",
			channelId: "C1",
			threadTs: "1",
			kickoffTs: "1",
			threadPermalink: "https://workspace.slack.com/archives/C1/p1",
			token: "xoxb-secret",
			messages: [
				{
					user: "U1",
					text: "big",
					ts: "1",
					files: [
						{
							id: "big",
							name: "archive.zip",
							mimetype: "application/zip",
							size: 25 * 1024 * 1024 + 1,
							url_private: "https://files.slack.com/big",
						},
					],
				},
			],
		});

		expect(fetchMock).not.toHaveBeenCalled();
		expect(result.manifest.messages[0].files[0]).toEqual(
			expect.objectContaining({ reason: "file_too_large" }),
		);
	});

	it("rejects non-Slack hosts and non-Slack redirects without leaking authorization", async () => {
		fetchMock.mockResolvedValueOnce(
			new Response(null, {
				status: 302,
				headers: { location: "https://evil.example/steal" },
			}),
		);
		const result = await service().capture({
			teamId: "T1",
			channelId: "C1",
			threadTs: "1",
			kickoffTs: "1",
			threadPermalink: "https://workspace.slack.com/archives/C1/p1",
			token: "xoxb-secret",
			messages: [
				{
					user: "U1",
					text: "files",
					ts: "1",
					files: [
						{
							id: "F1",
							name: "one.png",
							mimetype: "image/png",
							url_private: "https://evil.example/one.png",
						},
						{
							id: "F2",
							name: "two.png",
							mimetype: "image/png",
							url_private: "https://files.slack.com/two.png",
						},
					],
				},
			],
		});

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(
			fetchMock.mock.calls.some(([url]) =>
				String(url).includes("evil.example"),
			),
		).toBe(false);
		expect(
			result.manifest.messages[0].files.map((file) => file.reason),
		).toEqual(["unsafe_host", "unsafe_redirect"]);
	});

	it("aborts each Slack media request at its configured timeout", async () => {
		let observedSignal: AbortSignal | undefined;
		fetchMock.mockImplementation(async (_url, init) => {
			observedSignal = init?.signal ?? undefined;
			if (!observedSignal) throw new Error("missing abort signal");
			await new Promise((_, reject) => {
				observedSignal!.addEventListener("abort", () =>
					reject(observedSignal!.reason),
				);
			});
			throw new Error("unreachable");
		});
		const timedService = new SlackConversationContextService({
			cyrusHome,
			fetch: fetchMock as typeof fetch,
			requestTimeoutMs: 5,
		});

		const result = await timedService.capture({
			teamId: "T1",
			channelId: "C1",
			threadTs: "1",
			kickoffTs: "1",
			threadPermalink: "https://workspace.slack.com/archives/C1/p1",
			token: "xoxb-secret",
			messages: [
				{
					user: "U1",
					text: "file",
					ts: "1",
					files: [
						{
							id: "F1",
							name: "one.png",
							mimetype: "image/png",
							url_private: "https://files.slack.com/one.png",
						},
					],
				},
			],
		});

		expect(observedSignal?.aborted).toBe(true);
		expect(result.manifest.messages[0].files[0]).toEqual(
			expect.objectContaining({ status: "failed", reason: "download_failed" }),
		);
	});

	it("cancels a redirect response body before following it", async () => {
		let redirectCancelled = false;
		fetchMock
			.mockResolvedValueOnce({
				status: 302,
				headers: new Headers({ location: "https://files.slack.com/two.png" }),
				body: new ReadableStream({
					cancel() {
						redirectCancelled = true;
					},
				}),
			} as Response)
			.mockResolvedValueOnce(
				new Response(PNG, { headers: { "content-type": "image/png" } }),
			);

		await service().capture({
			teamId: "T1",
			channelId: "C1",
			threadTs: "1",
			kickoffTs: "1",
			threadPermalink: "https://workspace.slack.com/archives/C1/p1",
			token: "xoxb-secret",
			messages: [
				{
					user: "U1",
					text: "file",
					ts: "1",
					files: [
						{
							id: "F1",
							name: "one.png",
							mimetype: "image/png",
							url_private: "https://files.slack.com/one.png",
						},
					],
				},
			],
		});

		expect(redirectCancelled).toBe(true);
	});

	it.each([
		"https://slack.com/file.png",
		"https://api.slack.com/file.png",
		"https://files.slack.com.evil.example/file.png",
		"https://notfiles.slack.com/file.png",
		"http://files.slack.com/file.png",
		"https://files.slack.com:444/file.png",
	])("never sends authorization to a non-private-file host: %s", async (url) => {
		const result = await service().capture({
			teamId: "T1",
			channelId: "C1",
			threadTs: "1",
			kickoffTs: "1",
			threadPermalink: "https://workspace.slack.com/archives/C1/p1",
			token: "xoxb-secret",
			messages: [
				{
					user: "U1",
					text: "file",
					ts: "1",
					files: [
						{
							id: "F1",
							name: "one.png",
							mimetype: "image/png",
							url_private: url,
						},
					],
				},
			],
		});

		expect(fetchMock).not.toHaveBeenCalled();
		expect(result.manifest.messages[0].files[0]).toEqual(
			expect.objectContaining({ status: "skipped", reason: "unsafe_host" }),
		);
	});

	it.each([
		"https://slack.com/file.png",
		"https://api.slack.com/file.png",
		"https://files.slack.com.evil.example/file.png",
		"https://notfiles.slack.com/file.png",
		"http://files.slack.com/file.png",
		"https://files.slack.com:444/file.png",
	])("never follows an authenticated redirect to: %s", async (location) => {
		fetchMock.mockResolvedValueOnce(
			new Response(null, { status: 302, headers: { location } }),
		);
		const result = await service().capture({
			teamId: "T1",
			channelId: "C1",
			threadTs: "1",
			kickoffTs: "1",
			threadPermalink: "https://workspace.slack.com/archives/C1/p1",
			token: "xoxb-secret",
			messages: [
				{
					user: "U1",
					text: "file",
					ts: "1",
					files: [
						{
							id: "F1",
							name: "one.png",
							mimetype: "image/png",
							url_private: "https://files.slack.com/one.png",
						},
					],
				},
			],
		});

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(fetchMock.mock.calls[0][0]).toBe("https://files.slack.com/one.png");
		expect(result.manifest.messages[0].files[0]).toEqual(
			expect.objectContaining({ status: "skipped", reason: "unsafe_redirect" }),
		);
	});

	it("classifies a malformed redirect location as unsafe without a second request", async () => {
		fetchMock.mockResolvedValueOnce(
			new Response(null, { status: 302, headers: { location: "http://[" } }),
		);
		const result = await service().capture({
			teamId: "T1",
			channelId: "C1",
			threadTs: "1",
			kickoffTs: "1",
			threadPermalink: "https://workspace.slack.com/archives/C1/p1",
			token: "xoxb-secret",
			messages: [
				{
					user: "U1",
					text: "file",
					ts: "1",
					files: [
						{
							id: "F1",
							name: "one.png",
							mimetype: "image/png",
							url_private: "https://files.slack.com/one.png",
						},
					],
				},
			],
		});

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(result.manifest.messages[0].files[0]).toEqual(
			expect.objectContaining({ status: "skipped", reason: "unsafe_redirect" }),
		);
	});

	it("streams an oversized image without content-length and stops at 10 MiB", async () => {
		let cancelled = false;
		const chunks = [
			Buffer.alloc(6 * 1024 * 1024),
			Buffer.alloc(6 * 1024 * 1024),
			Buffer.alloc(6 * 1024 * 1024),
		];
		PNG.copy(chunks[0]);
		fetchMock.mockResolvedValueOnce({
			ok: true,
			status: 200,
			headers: new Headers({ "content-type": "image/png" }),
			body: new ReadableStream({
				pull(controller) {
					const chunk = chunks.shift();
					if (chunk) controller.enqueue(chunk);
					else controller.close();
				},
				cancel() {
					cancelled = true;
				},
			}),
		} as Response);
		const result = await service().capture({
			teamId: "T1",
			channelId: "C1",
			threadTs: "1",
			kickoffTs: "1",
			threadPermalink: "https://workspace.slack.com/archives/C1/p1",
			token: "xoxb-secret",
			messages: [
				{
					user: "U1",
					text: "file",
					ts: "1",
					files: [
						{
							id: "F1",
							name: "one.png",
							mimetype: "image/png",
							url_private: "https://files.slack.com/one.png",
						},
					],
				},
			],
		});

		expect(cancelled).toBe(true);
		expect(result.manifest.messages[0].files[0]).toEqual(
			expect.objectContaining({ status: "skipped", reason: "file_too_large" }),
		);
	});

	it("charges repeated signature-invalid images against the 100 MiB receive budget", async () => {
		const invalidTenMiB = Buffer.alloc(10 * 1024 * 1024);
		fetchMock.mockImplementation(
			async () =>
				new Response(invalidTenMiB, {
					status: 200,
					headers: { "content-type": "image/png" },
				}),
		);
		const result = await service().capture({
			teamId: "T1",
			channelId: "C1",
			threadTs: "1",
			kickoffTs: "1",
			threadPermalink: "https://workspace.slack.com/archives/C1/p1",
			token: "xoxb-secret",
			messages: [
				{
					user: "U1",
					text: "files",
					ts: "1",
					files: Array.from({ length: 11 }, (_, index) => ({
						id: `F${index}`,
						name: `${index}.png`,
						mimetype: "image/png",
						url_private: `https://files.slack.com/${index}.png`,
					})),
				},
			],
		});

		expect(fetchMock).toHaveBeenCalledTimes(10);
		expect(
			result.manifest.messages[0].files
				.slice(0, 10)
				.every((file) => file.reason === "mime_mismatch"),
		).toBe(true);
		expect(result.manifest.messages[0].files[10]).toEqual(
			expect.objectContaining({
				status: "skipped",
				reason: "total_download_limit",
			}),
		);
	});

	it("charges partial failed streams against the 100 MiB receive budget", async () => {
		fetchMock.mockImplementation(async () => {
			let reads = 0;
			return {
				ok: true,
				status: 200,
				headers: new Headers({ "content-type": "image/png" }),
				body: {
					getReader: () => ({
						read: async () => {
							if (reads++ === 0)
								return { done: false, value: Buffer.alloc(10 * 1024 * 1024) };
							throw new Error("connection reset");
						},
						cancel: async () => undefined,
					}),
				},
			} as Response;
		});
		const result = await service().capture({
			teamId: "T1",
			channelId: "C1",
			threadTs: "1",
			kickoffTs: "1",
			threadPermalink: "https://workspace.slack.com/archives/C1/p1",
			token: "xoxb-secret",
			messages: [
				{
					user: "U1",
					text: "files",
					ts: "1",
					files: Array.from({ length: 11 }, (_, index) => ({
						id: `F${index}`,
						name: `${index}.png`,
						mimetype: "image/png",
						url_private: `https://files.slack.com/${index}.png`,
					})),
				},
			],
		});

		expect(fetchMock).toHaveBeenCalledTimes(10);
		expect(
			result.manifest.messages[0].files
				.slice(0, 10)
				.every((file) => file.reason === "download_failed"),
		).toBe(true);
		expect(result.manifest.messages[0].files[10]).toEqual(
			expect.objectContaining({
				status: "skipped",
				reason: "total_download_limit",
			}),
		);
	});

	it("charges the full oversized stream chunk against the aggregate receive budget", async () => {
		const oversizedChunk = Buffer.alloc(30 * 1024 * 1024);
		fetchMock.mockImplementation(
			async () =>
				new Response(oversizedChunk, {
					headers: { "content-type": "application/octet-stream" },
				}),
		);
		const result = await service().capture({
			teamId: "T1",
			channelId: "C1",
			threadTs: "1",
			kickoffTs: "1",
			threadPermalink: "https://workspace.slack.com/archives/C1/p1",
			token: "xoxb-secret",
			messages: [
				{
					user: "U1",
					text: "files",
					ts: "1",
					files: [
						...Array.from({ length: 3 }, (_, index) => ({
							id: `large-${index}`,
							name: `${index}.bin`,
							mimetype: "application/octet-stream",
							url_private: `https://files.slack.com/${index}`,
						})),
						{
							id: "would-exceed-total",
							name: "four.bin",
							mimetype: "application/octet-stream",
							size: 15 * 1024 * 1024,
							url_private: "https://files.slack.com/four",
						},
					],
				},
			],
		});

		expect(fetchMock).toHaveBeenCalledTimes(3);
		expect(result.manifest.messages[0].files[3]).toEqual(
			expect.objectContaining({ reason: "total_download_limit" }),
		);
	});

	it("degrades unsupported, oversized, MIME-mismatched, and over-limit images honestly", async () => {
		fetchMock.mockImplementation(
			async () =>
				new Response(PNG, {
					status: 200,
					headers: { "content-type": "image/jpeg" },
				}),
		);
		const files = [
			{
				id: "PDF",
				name: "doc.pdf",
				mimetype: "application/pdf",
				url_private: "https://files.slack.com/doc.pdf",
			},
			{
				id: "BIG",
				name: "big.png",
				mimetype: "image/png",
				size: 10 * 1024 * 1024 + 1,
				url_private: "https://files.slack.com/big.png",
			},
			...Array.from({ length: 21 }, (_, i) => ({
				id: `F${i}`,
				name: `${i}.jpeg`,
				mimetype: "image/jpeg",
				url_private: `https://files.slack.com/${i}.jpeg`,
			})),
		];
		const result = await service().capture({
			teamId: "T1",
			channelId: "C1",
			threadTs: "1",
			kickoffTs: "1",
			threadPermalink: "https://workspace.slack.com/archives/C1/p1",
			token: "xoxb-secret",
			messages: [{ user: "U1", text: "files", ts: "1", files }],
		});

		const captured = result.manifest.messages[0].files;
		expect(captured[0]).toEqual(
			expect.objectContaining({ status: "downloaded" }),
		);
		expect(captured[1]).toEqual(
			expect.objectContaining({ status: "skipped", reason: "file_too_large" }),
		);
		expect(
			captured.filter((file) => file.reason === "mime_mismatch"),
		).toHaveLength(18);
		expect(
			captured.slice(-2).every((file) => file.reason === "file_limit"),
		).toBe(true);
		expect(result.manifest.truncations).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ kind: "image_size" }),
				expect.objectContaining({ kind: "files" }),
			]),
		);
	});

	it("stops before the 100 MiB total download boundary", async () => {
		const tenMiBPng = Buffer.alloc(10 * 1024 * 1024);
		PNG.copy(tenMiBPng);
		fetchMock.mockImplementation(
			async () =>
				new Response(tenMiBPng, {
					status: 200,
					headers: {
						"content-type": "image/png",
						"content-length": String(tenMiBPng.length),
					},
				}),
		);
		const result = await service().capture({
			teamId: "T1",
			channelId: "C1",
			threadTs: "1",
			kickoffTs: "1",
			threadPermalink: "https://workspace.slack.com/archives/C1/p1",
			token: "xoxb-secret",
			messages: [
				{
					user: "U1",
					text: "files",
					ts: "1",
					files: Array.from({ length: 11 }, (_, index) => ({
						id: `F${index}`,
						name: `${index}.png`,
						mimetype: "image/png",
						size: tenMiBPng.length,
						url_private: `https://files.slack.com/${index}.png`,
					})),
				},
			],
		});

		expect(
			result.manifest.messages[0].files
				.slice(0, 10)
				.every((file) => file.status === "downloaded"),
		).toBe(true);
		expect(result.manifest.messages[0].files[10]).toEqual(
			expect.objectContaining({
				status: "skipped",
				reason: "total_download_limit",
			}),
		);
		expect(fetchMock).toHaveBeenCalledTimes(10);
		expect(result.manifest.truncations).toContainEqual(
			expect.objectContaining({ kind: "total_downloads" }),
		);
	});

	it("redacts tokens and private file URLs from the persisted manifest, transcript, and logs", async () => {
		const warnings: string[] = [];
		const secretUrl = "https://files.slack.com/files-pri/T1-F1/private.png";
		fetchMock.mockRejectedValueOnce(
			new Error(`failed ${secretUrl} with xoxb-top-secret`),
		);
		const capture = new SlackConversationContextService({
			cyrusHome,
			fetch: fetchMock as typeof fetch,
			logger: { warn: (message: string) => warnings.push(message) },
		});
		const result = await capture.capture({
			teamId: "T1",
			channelId: "C1",
			threadTs: "1",
			kickoffTs: "1",
			threadPermalink: "https://workspace.slack.com/archives/C1/p1",
			token: "xoxb-top-secret",
			messages: [
				{
					user: "U1",
					text: `token xoxb-top-secret ${secretUrl} <https://example.com/?auth=xoxb-top-secret|secret>`,
					ts: "1",
					files: [
						{
							id: "F1",
							name: secretUrl,
							mimetype: "image/png",
							url_private: secretUrl,
						},
					],
				},
			],
		});

		const manifest = await readFile(result.manifestPath, "utf8");
		const transcript = await readFile(result.transcriptPath, "utf8");
		for (const output of [manifest, transcript, warnings.join("\n")]) {
			expect(output).not.toContain("xoxb-top-secret");
			expect(output).not.toContain(secretUrl);
		}
		expect(JSON.parse(manifest) as SlackConversationManifest).toEqual(
			result.manifest,
		);
	});
});
