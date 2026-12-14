// Offline tests for the cached path. Written 2026-12-14 by pi session pi-compaction-research.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { BRIEF_PROMPT } from "../src/brief.ts";
import { keptStart, trailingMessages } from "../src/cached.ts";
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
const model = { provider: "faux", id: "faux-1", api: "anthropic-messages" };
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
	assert.equal(k.text, "second task");
	assert.equal(k.count, 4);
	assert.equal(k.fromEnd, 1);
	assert.throws(() => keptStart(entries, "missing", all), /not in the session projection/);
});

test("routing: overflow, no capture, another model and a moved branch take the text brief", () => {
	const { entries, sent } = session();
	const why = (r: ReturnType<typeof conversationToSend>) => ("why" in r ? r.why : "sent");
	assert.match(why(conversationToSend("overflow", captured(sent), model, entries)), /overflowed/);
	assert.match(why(conversationToSend("manual", undefined, model, entries)), /no request/);
	assert.match(why(conversationToSend("threshold", captured(sent, { ...model, id: "other" }), model, entries)), /model changed/);
	assert.match(why(conversationToSend("manual", captured(sent), model, entries.slice(0, 3))), /conversation changed/);
	assert.match(why(conversationToSend("manual", captured(sent), { ...model, api: "openai-codex-responses" }, entries)), /only used for Anthropic/);
});

test("routing: a usable capture sends the captured messages plus the trailing reply", () => {
	const { entries, sent } = session();
	for (const reason of ["manual", "threshold"]) {
		const out = conversationToSend(reason, captured(sent), model, entries);
		assert.ok("messages" in out, reason);
		assert.equal(out.messages.length, 6, reason);
		assert.equal(out.messages.at(-1), msg(entries[5]));
	}
});
