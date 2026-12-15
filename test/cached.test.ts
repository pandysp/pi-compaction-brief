// Offline tests for the cached path. Written 2026-12-14 by pi session pi-compaction-research.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { BRIEF_PROMPT } from "../src/brief.ts";
import { keptStart, summaryPayload, trailingMessages } from "../src/cached.ts";
import { type Captured, cachedInstruction, conversationToSend, KEPT_PHRASE } from "../src/extension.ts";

let n = 0;
let parent: string | null = null;
function add(fields: Record<string, unknown>): SessionEntry {
	const id = `e${++n}`;
	const e = { id, parentId: parent, timestamp: new Date(n * 1000).toISOString(), ...fields };
	parent = id;
	return e as unknown as SessionEntry;
}
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const user = (text: string) => add({ type: "message", message: { role: "user", content: [{ type: "text", text }], timestamp: n + 1 } });
const assistant = (text: string) =>
	add({ type: "message", message: { role: "assistant", content: [{ type: "text", text }], api: "faux", provider: "faux", model: "faux-1", usage, stopReason: "stop", timestamp: n + 1 } });
const msg = (e: SessionEntry) => (e as unknown as { message: AgentMessage }).message;

function session() {
	n = 0;
	parent = null;
	const entries = [user("first task"), assistant("done one"), user("second task"), assistant("done two"), user("ok?"), assistant("ok")];
	return { entries, sent: entries.slice(0, 5).map(msg) }; // the last request carried messages 1-5; its reply is entry 6
}
const model = { provider: "anthropic", id: "faux-1", api: "anthropic-messages" };
const captured = (transcript: AgentMessage[], m = model): Captured => ({ transcript, payload: {}, model: m as Captured["model"] });

test("BRIEF_PROMPT still contains the phrase the cached instruction rewrites", () => {
	assert.ok(BRIEF_PROMPT.includes(KEPT_PHRASE));
});

test("cachedInstruction carries the marker, the block, the session file and no <kept-messages> tag", () => {
	const text = cachedInstruction({ text: "second task", fromEnd: 2, count: 4 }, "<user-messages count=\"1\">B</user-messages>", "/s.jsonl", "focus on tests");
	assert.match(text, /<kept-start>\nsecond task\n<\/kept-start>/);
	assert.ok(text.includes('<user-messages count="1">B</user-messages>'));
	assert.ok(text.includes("<session-file>/s.jsonl</session-file>"));
	assert.ok(text.includes("last 4 messages") && text.includes("number 2 of them"));
	assert.ok(!text.includes("<kept-messages>"), "the text-path tag is gone");
	assert.ok(text.includes("The kept messages (from the <kept-start> message on) also stay"));
	assert.ok(text.trimEnd().endsWith("Additional focus: focus on tests"));
	assert.match(text, /^Stop working on the task\. Do NOT call any tools/);
});

test("trailingMessages returns what was saved after the last request", () => {
	const { entries, sent } = session();
	const trailing = trailingMessages(entries, sent);
	assert.deepEqual(trailing?.map((m) => ((m as { content: { text: string }[] }).content)[0].text), ["ok"]);
});

test("trailingMessages is undefined when the branch moved or a context entry came after", () => {
	const { entries, sent } = session();
	assert.equal(trailingMessages(entries.slice(0, 3), sent), undefined, "last sent message not on the branch");
	assert.equal(trailingMessages([...entries, add({ type: "branch_summary", summary: "s", fromId: "e1" })], sent), undefined);
	assert.ok(trailingMessages([...entries, add({ type: "custom", customType: "x", data: {} })], sent), "custom entries are context-free");
	assert.equal(trailingMessages([...entries, add({ type: "compaction", summary: "s", firstKeptEntryId: "e3", tokensBefore: 1 })], sent), undefined, "a compaction after the last request");
});

test("keptStart marks the first kept message and counts repeats from the end", () => {
	const { entries, sent } = session();
	const all = [...sent, msg(entries[5])];
	const k = keptStart(entries, entries[2].id, all);
	assert.ok(k);
	assert.equal(k.text, "second task");
	assert.equal(k.count, 4);
	assert.equal(k.fromEnd, 1);
	assert.throws(() => keptStart(entries, "missing", all), /not in the session projection/);
	assert.equal(keptStart(entries, entries[2].id, all.slice(0, 2)), undefined, "kept message not in the conversation sent");
});

test("routing: overflow, no capture, another model and a moved branch take the text brief", () => {
	const { entries, sent } = session();
	const why = (r: ReturnType<typeof conversationToSend>) => ("why" in r ? r.why : "sent");
	assert.match(why(conversationToSend("overflow", captured(sent), model, entries, entries[2].id, false)), /overflowed/);
	assert.match(why(conversationToSend("manual", undefined, model, entries, entries[2].id, false)), /no request/);
	assert.match(why(conversationToSend("threshold", captured(sent, { ...model, id: "other" }), model, entries, entries[2].id, false)), /model changed/);
	assert.match(why(conversationToSend("manual", captured(sent), model, entries.slice(0, 3), entries[2].id, false)), /conversation changed/);
	assert.match(why(conversationToSend("manual", captured(sent), { ...model, api: "openai-codex-responses" }, entries, entries[2].id, false)), /only used for Anthropic/);
});

test("routing: a usable capture sends the captured messages plus the trailing reply", () => {
	const { entries, sent } = session();
	for (const reason of ["manual", "threshold"]) {
		const out = conversationToSend(reason, captured(sent), model, entries, entries[2].id, false);
		assert.ok("messages" in out, reason);
		assert.equal(out.messages.length, 6, reason);
		assert.equal(out.messages.at(-1), msg(entries[5]));
	}
});

// Regression tests for the v0.3.0 review (2026-12-14). Each failed before its fix.
test("keptStart returns undefined, not a throw, when the first kept message has no text (image only)", () => {
	const { entries } = session();
	const image = add({ type: "message", message: { role: "user", content: [{ type: "image", data: "AA==", mimeType: "image/png" }], timestamp: n + 1 } });
	const all = [...entries, image].map(msg);
	assert.equal(keptStart([...entries, image], image.id, all), undefined);
});

test("summaryPayload takes every field but messages and max_tokens from the captured request", () => {
	const captured = { model: "m", system: "S", tools: [1], thinking: { type: "adaptive" }, output_config: { effort: "high" }, stream: true, messages: ["old"], max_tokens: 1 };
	const built = { model: "m", system: "X", thinking: { type: "disabled" }, temperature: 0.5, stream: true, messages: ["old", "instruction"], max_tokens: 9000 };
	assert.deepEqual(summaryPayload(built, captured), { model: "m", system: "S", tools: [1], thinking: { type: "adaptive" }, output_config: { effort: "high" }, stream: true, messages: ["old", "instruction"], max_tokens: 9000 });
});

test("routing: only the anthropic provider takes the cached path, not gateways with the same API", () => {
	const { entries, sent } = session();
	const r = conversationToSend("manual", captured(sent, { ...model, provider: "openrouter" }), { ...model, provider: "openrouter" }, entries, entries[2].id, false);
	assert.ok("why" in r && /Anthropic/.test(r.why));
});

test("routing: no text marker for the cut takes the text brief instead of cancelling", () => {
	const { entries, sent } = session();
	const image = add({ type: "message", message: { role: "user", content: [{ type: "image", data: "AA==", mimeType: "image/png" }], timestamp: n + 1 } });
	const r = conversationToSend("manual", captured(sent), model, [...entries, image], image.id, false);
	assert.ok("why" in r && /no text/.test(r.why));
});

// Review item 5.1 (2026-12-14): with pi's images.blockImages on, the summary must not send images. pi removes them only
// inside its own request conversion, which extensions can't reach, so such a conversation takes the text brief.
test("routing: images.blockImages on and an image in the conversation take the text brief; off keeps the cached path", () => {
	const { entries } = session();
	const shot = add({ type: "message", message: { role: "user", content: [{ type: "text", text: "see screenshot" }, { type: "image", data: "AA==", mimeType: "image/png" }], timestamp: n + 1 } });
	const reply = assistant("seen");
	const all = [...entries, shot, reply];
	const sent = all.slice(0, 7).map(msg);
	const blocked = conversationToSend("manual", captured(sent), model, all, entries[2].id, true);
	assert.ok("why" in blocked && /image/.test(blocked.why));
	assert.ok("messages" in conversationToSend("manual", captured(sent), model, all, entries[2].id, false));
	assert.ok("messages" in conversationToSend("manual", captured(entries.slice(0, 5).map(msg)), model, entries, entries[2].id, true), "no image: cached path");
});
