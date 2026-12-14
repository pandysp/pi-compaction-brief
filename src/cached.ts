// Adapted 2026-12-12 and 2026-12-14 by pi session pi-compaction-research.
// Adapted from pi-cached-compaction (MIT, Nico Bailon, commit e1e20de, cached-request.ts): trailingMessages,
// keptStart, without its byte-for-byte prefix check (policy (d): the share read from cache is the proof).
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

/**
 * Text that marks where the kept messages start in the conversation being sent. Undefined when no unambiguous text
 * marker exists (the first kept message has no text, or it is not in the conversation); the caller then uses the
 * text brief. Throws only if firstKeptEntryId is not on the branch at all.
 */
export function keptStart(entries: SessionEntry[], firstKeptEntryId: string, conversation: AgentMessage[]): KeptStart | undefined {
	const projected = buildSessionProjection(entries).entries;
	const start = projected.findIndex((entry) => entry.sourceEntry.id === firstKeptEntryId);
	if (start === -1) throw new Error(`cached brief: ${firstKeptEntryId} is not in the session projection`);
	const sent = conversation.filter((message) => convertToLlm([message]).length > 0);
	let at = -1;
	for (const message of projected.slice(start).flatMap((entry) => entry.messages)) {
		at = sent.findLastIndex((candidate) => sameMessage(candidate, message));
		if (at !== -1) break;
	}
	if (at === -1) return undefined;
	const previews = convertToLlm(sent.slice(at)).map(messagePreview);
	const text = previews[0];
	if (!text) return undefined;
	return { text, fromEnd: previews.filter((preview) => preview === text).length, count: previews.length };
}

/**
 * The summary request: every field of the request pi last sent (system prompt, tools, thinking and effort settings,
 * whatever other extensions set), with only `messages` and `max_tokens` from the request built for the summary
 * (pi's own conversion of the same messages plus the instruction, and the summary's output limit).
 */
export function summaryPayload(built: unknown, captured: Payload): Payload {
	if (typeof built !== "object" || built === null || Array.isArray(built)) throw new Error("cached brief: provider payload is not an object");
	const { messages, max_tokens } = built as Payload;
	return { ...Object.fromEntries(Object.entries(captured).filter(([key]) => key !== "messages" && key !== "max_tokens")), messages, max_tokens };
}
