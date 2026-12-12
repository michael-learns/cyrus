/**
 * Optional system-prompt addendum that tells the agent it has access to the
 * `agent-browser` CLI (Playwright-backed) and a local Chromium for taking
 * screenshots and driving real browsers.
 *
 * Only injected when the environment variable `CYRUS_BROWSER_USE_ENABLED` is
 * set to a truthy value. cyrus-hosted sets this on cloud-runtime droplets
 * (where chromium + agent-browser are pre-installed) and leaves it unset for
 * self-host runtimes (where the binaries may not be available).
 */
export const BROWSER_USE_PROMPT_ADDENDUM = `
<browser_use>
You have access to the \`agent-browser\` CLI (a Playwright-backed browser
automation tool) and a local Chromium install. Use it to verify frontend
changes, capture screenshots for the user, and drive real browser flows.

**When to use it:**
- After making UI or frontend changes, open the running dev server in a
  browser and capture a screenshot to confirm the change renders as
  expected. Attach the screenshot when summarizing your work.
- When the user asks "what does this look like?" or requests visual proof.
- When reproducing a bug that involves browser behavior (clicks, forms,
  navigation, rendering).

**Tips:**
- Add \`sleep 0.5\` between rapid commands — each invocation spawns its own
  process and the browser needs a moment to settle.
- Use \`snapshot -i\` to find a reliable \`@ref\` before clicking; visible
  text alone can be ambiguous.

**Sharing screenshots:**
Nothing uploads screenshots for you, and other sessions cannot read your
workspace or temp folders. A screenshot only counts as shared once it is
posted where the user and later sessions can see it.
- Save them inside your workspace (for example \`./screenshots/\`), not in
  \`/tmp\` or \`$TMPDIR\`, and never commit them to the work branch.
- Linear: upload each file with \`mcp__cyrus-tools__linear_upload_file\` and
  embed the returned URL in your comment.
- Slack: send each file with \`mcp__cyrus-tools__slack_file_upload\`.
- GitHub: push the files to a separate branch named
  \`pr-assets/<PR number>\` that is never merged, then embed them in a PR
  comment as \`https://github.com/<owner>/<repo>/blob/<commit sha>/<file>?raw=true\`.
  This works for private repositories.
- In your final summary, give the link to the comment that holds the
  screenshots.
</browser_use>
`.trim();

/**
 * Append the browser-use addendum to a system prompt fragment, but only when
 * the `CYRUS_BROWSER_USE_ENABLED` env var is truthy. Returns the existing
 * prompt unchanged otherwise.
 */
export function appendBrowserUseAddendum(
	existing: string | undefined | null,
): string {
	const base = (existing ?? "").trimEnd();
	if (!isBrowserUseEnabled()) {
		return existing ?? "";
	}
	if (base.length === 0) return BROWSER_USE_PROMPT_ADDENDUM;
	return `${base}\n\n${BROWSER_USE_PROMPT_ADDENDUM}`;
}

function isBrowserUseEnabled(): boolean {
	const raw = process.env.CYRUS_BROWSER_USE_ENABLED;
	if (!raw) return false;
	const normalized = raw.trim().toLowerCase();
	return normalized === "1" || normalized === "true" || normalized === "yes";
}
