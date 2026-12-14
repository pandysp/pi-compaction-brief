// Adapted 2026-12-12 (spike), adapted for v0.3.0 2026-12-14, pi session pi-compaction-research. Not released yet.
// Adapted from pi-cached-compaction (MIT, Nico Bailon, commit e1e20de, cached-request.ts): trailingMessages,
// keptStart and the payload fill, without its byte-for-byte prefix check (policy (d): cacheRead is the proof).
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { contentText, type Message } from "@earendil-works/pi-ai";
import { buildSessionProjection, convertToLlm, sessionEntryToContextMessages, type SessionEntry } from "@earendil-works/pi-coding-agent";

export type Payload = Record<string, unknown>;
const CONTEXT_FREE_ENTRY_TYPES = new Set(["custom", "label", "session_info", "usage", "thinking_level_change"]);

function sameMessage(a: AgentMessage, b: AgentMessage): boolean {
	if (a.role === "custom" && b.role === "custom") return a.customType === b.customType && JSON.stringify(a.content) === JSON.stringify(b.content);
	if (a.role !== b.role || a.timestamp !== b.timestamp) return false;
	return a.role !== "toolResult" || b.role !== "toolResult" || a.toolCallId === b.toolCallId;
}

function entryMessage(entry: SessionEntry): AgentMessage | undefined {
	if (entry.type === "message") return entry.message;
	if (entry.type === "custom_message") return sessionEntryToContextMessages(entry)[0];
	return undefined;
}

/** Messages saved after the last request's final message (normally its assistant reply); undefined if the branch moved. */
export function trailingMessages(entries: SessionEntry[], transcript: AgentMessage[]): AgentMessage[] | undefined {
	const last = transcript.findLast((message) => message.role !== "system");
	const index = !last
		? -1
		: last.role === "custom"
			? entries.findIndex((entry) => entry.type === "custom_message" && Date.parse(entry.timestamp) >= last.timestamp && sameMessage(sessionEntryToContextMessages(entry)[0], last))
			: entries.findLastIndex((entry) => entry.type === "message" && sameMessage(entry.message, last));
	if (index === -1) return undefined;
	const messages: AgentMessage[] = [];
	for (const entry of entries.slice(index + 1)) {
		const message = entryMessage(entry);
		if (message) messages.push(message);
		else if (entry.type === "compaction" && transcript.some((m) => m.role === "compactionSummary" && m.timestamp === Date.parse(entry.timestamp))) continue;
		else if (!CONTEXT_FREE_ENTRY_TYPES.has(entry.type)) return undefined;
	}
	return messages;
}

function messagePreview(message: Message): string | undefined {
	let text: string | undefined;
	if (message.role === "user") text = contentText(message.content);
	else if (message.role === "assistant")
		text = message.content
			.flatMap((block) => (block.type === "text" ? [block.text] : block.type === "toolCall" ? [`[tool call: ${block.name} ${JSON.stringify(block.arguments)}]`] : []))
			.join("\n");
	text = text?.trim();
	if (!text) return undefined;
	return text.length > 400 ? `${text.slice(0, 400)}…` : text;
}

export interface KeptStart {
	text: string;
	fromEnd: number;
	count: number;
}

/** Text that marks where the kept messages start in the conversation being sent. Throws if none has text. */
export function keptStart(entries: SessionEntry[], firstKeptEntryId: string, conversation: AgentMessage[]): KeptStart {
	const projected = buildSessionProjection(entries).entries;
	const start = projected.findIndex((entry) => entry.sourceEntry.id === firstKeptEntryId);
	if (start === -1) throw new Error(`cached brief: ${firstKeptEntryId} is not in the session projection`);
	const sent = conversation.filter((message) => convertToLlm([message]).length > 0);
	let at = -1;
	for (const message of projected.slice(start).flatMap((entry) => entry.messages)) {
		at = sent.findLastIndex((candidate) => sameMessage(candidate, message));
		if (at !== -1) break;
	}
	if (at === -1) throw new Error("cached brief: no kept message was found in the conversation being sent");
	const previews = convertToLlm(sent.slice(at)).map(messagePreview);
	const text = previews[0];
	if (!text) throw new Error("cached brief: the first kept message has no text to mark the cut");
	return { text, fromEnd: previews.filter((preview) => preview === text).length, count: previews.length };
}

/** Fill fields the summary request lacks (system prompt, tools, …) from the captured payload. No prefix check. */
export function fillFromCaptured(params: unknown, captured: Payload): Payload {
	if (typeof params !== "object" || params === null || Array.isArray(params)) throw new Error("cached brief: provider payload is not an object");
	const built = params as Payload;
	const missing = Object.keys(captured).filter((field) => !(field in built));
	return { ...built, ...Object.fromEntries(missing.map((field) => [field, captured[field]])) };
}
