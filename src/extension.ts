// Rewritten 2026-12-14 by pi session pi-compaction-research; images.blockImages route added the same day (v0.3.2).
// The brief is written as one more turn of the conversation pi last sent, so the provider's prompt cache serves it.
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import { isContextOverflow, retryAssistantCall } from "@earendil-works/pi-ai";
import { convertToLlm, type ExtensionAPI, type SessionEntry, SettingsManager } from "@earendil-works/pi-coding-agent";
import { assemble, BRIEF_PROMPT, checkedText, summarize, userBlock } from "./brief.ts";
import { type KeptStart, keptStart, type Payload, summaryPayload, trailingMessages } from "./cached.ts";

/** Must occur in BRIEF_PROMPT (checked by test/cached.test.ts). */
export const KEPT_PHRASE = "The messages in <kept-messages> also stay";

export interface Captured {
	transcript: AgentMessage[];
	payload: Payload;
	model: Model<Api>;
}

export function cachedInstruction(kept: KeptStart, block: string, sessionFile: string, customInstructions?: string): string {
	const repeated = kept.fromEnd > 1 ? ` Several kept messages begin with this text: it is number ${kept.fromEnd} of them, counting back from the end.` : "";
	const toolCalls = kept.text.includes("[tool call: ") ? " Tool calls are written as [tool call: name arguments]." : "";
	const prompt = BRIEF_PROMPT.replace(KEPT_PHRASE, "The kept messages (from the <kept-start> message on) also stay");
	const focus = customInstructions?.trim() ? `\n\nAdditional focus: ${customInstructions.trim()}` : "";
	return `Stop working on the task. Do NOT call any tools and do NOT continue the conversation. Your context is about to be reset; write a handoff brief for the agent that continues after the reset. Output only the brief.

After the reset that agent sees only its system prompt, the user's messages in the block below, your brief, and the last ${kept.count} messages of this conversation: the kept messages, starting with the message that begins with the text in <kept-start>.${repeated}${toolCalls} Everything before them is what the brief covers. If this conversation contains an earlier context brief, the block below replaces that brief's copy of the user's messages.

<kept-start>
${kept.text}
</kept-start>

${block}

<session-file>${sessionFile}</session-file>

${prompt}${focus}`;
}

/**
 * The messages to send before the instruction, or why the text brief runs instead: overflow (the whole conversation
 * doesn't fit, by definition), or no usable capture (none since start or resume, another model, or the conversation
 * changed since: a compaction, a moved branch), where the cache is cold or unusable anyway, or no text marks the cut,
 * or pi's images.blockImages is on and the conversation contains an image.
 */
export function conversationToSend(
	reason: string,
	captured: Captured | undefined,
	model: Pick<Model<Api>, "provider" | "id" | "api">,
	branchEntries: SessionEntry[],
	firstKeptEntryId: string,
	blockImages: boolean,
): { messages: AgentMessage[]; request: Captured; kept: KeptStart } | { why: string } {
	if (reason === "overflow") return { why: "the context overflowed" };
	// Measured only on Anthropic. Codex shares a provider session (continuation state) by session id, which a
	// replayed summary request could disturb; pi-hydra needed a fallback and tripwire there (its docs/architecture.md).
	if (model.provider !== "anthropic" || model.api !== "anthropic-messages") return { why: `the cached path is only used for Anthropic models, not ${model.provider}` };
	if (!captured) return { why: "no request sent since pi started" };
	if (captured.model.provider !== model.provider || captured.model.id !== model.id) return { why: "the model changed since the last request" };
	const trailing = trailingMessages(branchEntries, captured.transcript);
	if (!trailing) return { why: "the conversation changed since the last request" };
	const messages = [...captured.transcript, ...trailing];
	// pi replaces images only inside its own request conversion, which extensions can't reach. The text brief sends
	// text only, so it keeps the setting without copying pi's replacement.
	if (blockImages && convertToLlm(messages).some((m) => m.role !== "assistant" && Array.isArray(m.content) && m.content.some((c) => c.type === "image")))
		return { why: "images are blocked (images.blockImages) and the conversation contains one" };
	const kept = keptStart(branchEntries, firstKeptEntryId, messages);
	if (!kept) return { why: "the first kept message has no text to mark where the brief ends" };
	return { messages, request: captured, kept };
}

export default function (pi: ExtensionAPI) {
	let pending: AgentMessage[] | undefined;
	let captured: Captured | undefined;

	// pi's own request, exactly as sent: its messages after every transform, and the payload for system prompt and tools.
	pi.on("context_with_system", (event) => {
		pending = [...event.messages];
	});
	pi.on("before_provider_request", (event, ctx) => {
		const transcript = pending;
		pending = undefined;
		if (transcript && ctx.model && typeof event.payload === "object" && event.payload !== null)
			captured = { transcript, payload: event.payload as Payload, model: ctx.model };
	});

	pi.on("session_before_compact", async (event, ctx) => {
		// Opt-out for one session: start pi with PI_COMPACTION_BRIEF=off and pi's own compaction runs, with every other
		// extension still loaded (`pi -ne` would switch all extensions off). An explicit choice, not a fallback.
		if (process.env.PI_COMPACTION_BRIEF === "off") return undefined;
		const { preparation, branchEntries, customInstructions, signal } = event;
		try {
			const selected = ctx.model;
			if (!selected) throw new Error("no model selected");
			const auth = await ctx.modelRegistry.getApiKeyAndHeaders(selected);
			if (!auth.ok) throw new Error(`no credentials for ${selected.provider}/${selected.id}: ${auth.error}`);
			const sessionFile = ctx.sessionManager.getSessionFile();
			if (!sessionFile) throw new Error("session has no file (in-memory session); the brief needs its path");
			const settings = SettingsManager.create(ctx.cwd);
			const retry = settings.getRetrySettings();

			const textBrief = async (why: string) => {
				ctx.ui.notify(`Compaction brief: text path at full price, because ${why}`, "info");
				const result = await summarize(preparation, {
					model: auth.baseUrl ? { ...selected, baseUrl: auth.baseUrl } : selected,
					apiKey: auth.apiKey,
					// null marks a header to delete; pi strips those the same way before its own summary call.
					headers: auth.headers && Object.fromEntries(Object.entries(auth.headers).filter((h): h is [string, string] => h[1] !== null)),
					env: auth.env,
					thinkingLevel: ctx.thinkingLevel,
					signal,
					retry,
					sessionFile,
					branchEntries,
					customInstructions,
				});
				return { compaction: { summary: result.summary, firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: preparation.tokensBefore, usage: result.usage, details: result.details } };
			};

			const route = conversationToSend(event.reason, captured, selected, branchEntries, preparation.firstKeptEntryId, settings.getBlockImages());
			if ("why" in route) return await textBrief(route.why);

			const { messages: sent, request, kept } = route;
			const opts = { sessionFile, branchEntries };
			const block = userBlock(preparation, opts);
			const instruction: AgentMessage = {
				role: "user",
				content: [{ type: "text", text: cachedInstruction(kept, block, sessionFile, customInstructions) }],
				timestamp: Date.now(),
			};
			const response = await retryAssistantCall(
				() =>
					ctx.modelRegistry
						.streamSimple(request.model, { messages: convertToLlm([...sent, instruction]) }, {
							reasoning: ctx.thinkingLevel === "off" ? undefined : ctx.thinkingLevel,
							sessionId: ctx.sessionManager.getSessionId(),
							// Like pi's cache warming: a one-off request must not continue or replace the session's Anthropic thread.
							disableContinuation: true,
							signal,
							onPayload: (params: unknown) => summaryPayload(params, request.payload),
						})
						.result(),
				retry,
				signal,
			);
			// Out of room near the window limit: the answer hit its limit, or pi-ai recognizes a context overflow.
			if (response.stopReason === "length" || isContextOverflow(response, request.model.contextWindow))
				return await textBrief("the cached request ran out of room");
			const text = checkedText(response);
			const { summary, details } = assemble(text, block, preparation, opts);
			const { input, cacheRead, cacheWrite } = response.usage;
			const share = input + cacheRead + cacheWrite > 0 ? cacheRead / (input + cacheRead + cacheWrite) : 0;
			ctx.ui.notify(`Compaction brief: ${Math.round(share * 100)}% of ${input + cacheRead + cacheWrite} input tokens read from the prompt cache`, share < 0.95 ? "warning" : "info");
			return { compaction: { summary, firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: preparation.tokensBefore, usage: response.usage, details } };
		} catch (error) {
			if (!signal.aborted) {
				const message = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(`Compaction brief failed, compaction cancelled (no fallback to pi's default): ${message}`, "error");
			}
			return { cancel: true };
		}
	});
}
