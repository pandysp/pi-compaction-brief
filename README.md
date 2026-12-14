# pi-compaction-brief

When a saved [pi](https://pi.dev) conversation gets too long, keep the user's requests in their own words and give the next turn a brief about unfinished work. This extension replaces the summary used by `/compact` and automatic compaction. It uses the session's selected model; there is no second provider to configure.

## Install

```sh
pi install git:github.com/pandysp/pi-compaction-brief@v0.3.0
```

Start a new session or `/reload`. Use a **saved** session, not `--no-session`. If you previously installed a loose copy, disable that copy first; use one compaction handler at a time.

## What survives a reset?

Suppose you said *“Use SQLite”* and later *“Correction: use Postgres. The migration is still pending.”* If both messages are before the cut and fit, both appear in the copied history. The brief should distinguish the current decision (Postgres) from the abandoned one (SQLite). Copying the words is deterministic; interpreting them correctly is still the model's job.

- The user-message block is capped at **15,000 characters**, including its markers. Over the cap, keep the first and newest messages, clip long pastes in the middle, and mark gaps. Injected Hydra notes are excluded; recognized skill and cross-session wrappers are shortened.
- The model sees the older conversation, the previous brief if any, and the recent messages pi will keep. It writes a handoff covering decisions, constraints, dead ends, and next steps. Modified paths are appended. On another compaction, the extension rebuilds the copied history rather than nesting it.
- **How the brief is requested (since v0.3.0, the `anthropic` provider only):** the extension remembers the last request pi sent and asks for the brief as one more turn of that same conversation: every field of that request (system prompt, tools, thinking settings) is reused, and only the messages (with the instruction appended) and the output limit are new. While the provider's prompt cache is warm, almost all of it is read from the cache, about a tenth of the normal input price. In a test on three Opus 5.5 sessions (102k, 248k and 623k tokens), 98%, 90% and 99% was read from cache, and the brief cost $0.07, $0.28 and $0.19, against $0.16, $0.51 and $1.56 with v0.2.0. The model also sees full tool output, not the first 2,000 characters. In a live check with the maintainer's usual extensions (including pi-hydra with a head active), 97.6% of a 78k-token request was read from cache. After each compaction a notice shows how much was read from the cache.
- **Quality** has not been shown to be equal. In the same test a judge model compared the two briefs against facts listed in advance. In one of three sessions the new brief dropped a standing rule that v0.2.0 kept; that rule was still in the copied user messages. The other two sessions tied, and the facts in the test came mostly from the user's messages, which both versions copy, so the test could hardly tell the two apart.
- **When the cache is cold** (for example a session left idle past the cache lifetime), the same request is sent and written to the cache again: 1.25× the input price per token with pi's default 5-minute cache, 2× with `PI_CACHE_RETENTION=long`. That is about 3–5× the v0.2.0 price, calculated from token counts, not measured. The v0.2.0 text brief runs instead, with a notice saying why, on a context overflow; when no request was sent since pi started, the model changed or the conversation changed since that request; when the first kept message has no text to mark where the brief ends; when the cached request runs out of room for the answer; and for other providers, including gateways that use Anthropic's API.
- **Data flow:** the selected provider receives conversation text and the local path to the session file. With a hosted model, these leave your machine. The stored brief also includes the path for retrieving omitted detail. This is not a redaction tool.

If the model fails for any other reason (an error, a tool call, an empty answer), compaction is cancelled rather than silently switching prompts. Fix the cause and retry `/compact`; repeated failures can leave you with a full context. To use pi's default for one session, set `PI_COMPACTION_BRIEF=off` when starting pi. To uninstall:

```sh
pi remove git:github.com/pandysp/pi-compaction-brief@v0.3.0
```

## Tests and evidence

With Node 24 or newer and the pnpm version in `package.json`:

```sh
pnpm install --frozen-lockfile
pnpm typecheck && pnpm test
```

The offline tests use pi's compaction preparation and a fake provider; no login or model calls. [Fictional cases](test/fixtures/handoffs.json) pair conversations with facts a good brief should preserve. Tests check which text is copied and which reaches the model, **not** whether a generated brief satisfies the rubric. Dependencies for these tests are pinned to pi 1.5.2.

In a private comparison on 30 first compactions, two model judges ranked this approach first against two experimental alternatives on 30/30 and 25/30 cases respectively. They read summaries; they did not resume the tasks or compare this version with pi's default. The underlying conversations are not distributed. Background: [You don't need long context](https://arxiv.org/abs/2611.05306).

For a runnable comparison see the [public eval](eval/README.md), its [baseline control](eval/results/control.md), and the [historical study methods](eval/history.md).

For a new prompt, run the released tag and the candidate on the same held-out cases with the same model and cut. Check must-preserve facts in the **model-written section**, then judge handoffs blind in both orders; allow ties and both-fail outcomes. Known regression fixtures aren't held-out evidence.

## License

[MIT](LICENSE). See [third-party notices](THIRD-PARTY-NOTICES).
