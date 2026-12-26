// scripts/test-translate-retry.mjs
//
// Regression test for R3-03: a long translation retried a rate-limited batch
// after a fixed 3 s and 6 s and never read the provider's Retry-After. Groq's
// free tier limits per minute and asks for a longer pause than that, so both
// retries were refused again and the translation stopped halfway. Run with:
//   node scripts/test-translate-retry.mjs
//
// The test drives the real background.js ASK handler with a mocked `chrome`
// and a mocked provider (fetch) that answers with real Response objects, so
// the Retry-After header travels the whole way: Response.headers ->
// providers/openai-compatible.js -> err.retryAfterMs -> runBatchWithRetry.
// The retry wait itself is fast-forwarded and recorded: `waits` is what
// background.js asked to sleep, in milliseconds.

import assert from "node:assert/strict";
import { t, LANGUAGE_STORAGE_KEY } from "../i18n.js";

// ---- minimal chrome.* surface that background.js touches ------------------
const store = { apiKey: "test-key", piiFilterEnabled: false };
const listeners = { connect: null };
const noopEvent = { addListener() {} };
globalThis.chrome = {
  sidePanel: { setPanelBehavior: async () => {}, open: async () => {} },
  contextMenus: {
    removeAll: (cb) => cb?.(),
    create: (_o, cb) => cb?.(),
    onClicked: noopEvent,
  },
  runtime: {
    id: "testid",
    getURL: (p = "") => `chrome-extension://testid/${p}`,
    getPlatformInfo: async () => ({}),
    sendMessage: async () => {},
    onInstalled: noopEvent,
    onStartup: noopEvent,
    onMessage: noopEvent,
    onConnect: { addListener: (fn) => { listeners.connect = fn; } },
  },
  storage: {
    onChanged: noopEvent,
    local: {
      get: async (keys) => {
        const list = keys == null ? Object.keys(store) : Array.isArray(keys) ? keys : typeof keys === "string" ? [keys] : Object.keys(keys);
        return Object.fromEntries(list.filter((k) => k in store).map((k) => [k, store[k]]));
      },
      set: async (obj) => { Object.assign(store, obj); },
      remove: async (keys) => { for (const k of [].concat(keys)) delete store[k]; },
    },
    session: { get: async () => ({}), set: async () => {} },
  },
};

// ---- the retry wait, fast-forwarded and recorded ---------------------------
// Only the timer set by background.js's abortableDelay is touched; every other
// timer (the 60 s first-byte timer, stream idle timers) keeps real behaviour.
// With `holdWaits` the wait never elapses by itself: only a STOP can end it.
const realSetTimeout = globalThis.setTimeout;
const waits = [];
let holdWaits = false;
globalThis.setTimeout = (fn, ms, ...args) => {
  if (!(new Error().stack || "").includes("abortableDelay")) return realSetTimeout(fn, ms, ...args);
  waits.push(ms);
  const timer = realSetTimeout(fn, holdWaits ? 2 ** 30 : 0, ...args);
  if (holdWaits) timer.unref?.();
  return timer;
};

await import("../background.js");
assert.equal(typeof listeners.connect, "function", "background.js must register an onConnect listener");

// ---- helpers ---------------------------------------------------------------
const enc = new TextEncoder();
function sseResponse(reply) {
  const frames = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
    "data: [DONE]\n\n",
  ];
  return new Response(
    new ReadableStream({ start(c) { for (const f of frames) c.enqueue(enc.encode(f)); c.close(); } }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}
const lastUserText = (body) => {
  const last = body?.messages?.[body.messages.length - 1];
  return typeof last?.content === "string" ? last.content : (last?.content || []).map((p) => p.text || "").join("");
};
// A model stand-in that answers every "[n] text" line of the request it
// receives, so a multi-batch translation can be driven end to end.
const answerNumberedLines = (body) => [...lastUserText(body).matchAll(/^\[(\d+)\] (.+)$/gm)].map((m) => `[${m[1]}] FR ${m[2]}`).join("\n");
// The global number of the first line a request asks to translate.
const firstLineOf = (body) => Number(lastUserText(body).match(/^\[(\d+)\] /m)?.[1]);

// What the provider answers to successive requests: "ok" or a refusal
// ({ status, retryAfter }). Requests beyond the list are answered "ok".
const refuse = (status, retryAfter = null) => ({ status, retryAfter });
const refuseTimes = (n, status, retryAfter = null) => Array.from({ length: n }, () => refuse(status, retryAfter));

// Starts one ASK through the real handler. `result()` is meant to be read once
// `done` has settled: it rebuilds the reply exactly as the side panel does.
function startTranslation(source, outcomes, opts = {}) {
  waits.length = 0;
  let call = 0;
  const requests = [];
  globalThis.fetch = async (_url, init) => {
    let body = null;
    try { body = JSON.parse(init.body); } catch { /* not a JSON provider call */ }
    requests.push(body);
    const outcome = outcomes[call++] ?? "ok";
    if (outcome === "ok") return sseResponse(answerNumberedLines(body));
    return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
      status: outcome.status,
      headers: outcome.retryAfter == null ? {} : { "Retry-After": String(outcome.retryAfter) },
    });
  };
  const posted = [];
  let onMessage = null;
  const port = {
    name: "ai-chat",
    sender: { id: "testid", url: "chrome-extension://testid/sidepanel/sidepanel.html" },
    postMessage: (m) => posted.push(m),
    disconnect() {},
    onMessage: { addListener: (fn) => { onMessage = fn; } },
    onDisconnect: noopEvent,
  };
  listeners.connect(port);
  const done = onMessage({
    type: "ASK",
    payload: {
      requestId: "r1",
      question: "Translate to French",
      pageContext: null,
      includePageContext: false,
      history: [],
      modelId: "deepseek-flash",
      translateMode: true,
      translateSource: source,
      noWebResearch: true,
    },
  });
  return {
    posted,
    done,
    stop: () => onMessage({ type: "STOP", requestId: "r1" }),
    result() {
      let reply = "";
      for (const m of posted) {
        if (m.type === "CHUNK") reply += m.delta;
        else if (m.type === "RESET_REPLY") reply = "";
      }
      return {
        reply,
        calls: call,
        requests,
        waits: [...waits],
        notices: posted.filter((m) => m.type === "NOTICE").map((m) => m.text),
        error: posted.find((m) => m.type === "ERROR"),
        finished: posted.some((m) => m.type === "DONE"),
      };
    },
  };
}
async function runTranslation(source, outcomes, opts) {
  const run = startTranslation(source, outcomes, opts);
  await run.done;
  return run.result();
}
async function until(cond, what) {
  for (let i = 0; i < 400; i++) {
    if (cond()) return;
    await new Promise((resolve) => realSetTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push(true);
    console.log(`PASS  ${name}`);
  } catch (err) {
    results.push(false);
    console.log(`FAIL  ${name}\n      ${String(err?.message || err).split("\n").join("\n      ")}`);
  }
}

// ~28k characters of translatable lines: several 8000-character batches.
const LONG_LINES = Array.from({ length: 400 }, (_, i) => `Paragraph ${i + 1}: the quick brown fox jumps over the lazy dog, again and again.`);
const LONG_SOURCE = LONG_LINES.join("\n");
const LONG_TRANSLATED = LONG_LINES.map((l) => `FR ${l}`).join("\n");

const pauseNotice = (status, seconds, lang = "en") => t(lang, "bg_notice_translateRateLimitedWaiting_template", { status, seconds });
const stoppedNotice = (line, status, lang = "en") => t(lang, "bg_notice_translateStoppedAtLine_template", { line: String(line), status, translated: String(line - 1), total: String(LONG_LINES.length) });
// What the panel shows when the translation breaks off before `line`: the
// lines before it translated, the rest left in the original.
const brokenOffAt = (line) => LONG_LINES.map((l, i) => (i < line - 1 ? `FR ${l}` : l)).join("\n");

// Control: the fast-forward and the stand-in model alone produce no wait.
let BATCHES = 0;
await test("control: an unrefused long translation sleeps never and notices nothing", async () => {
  const r = await runTranslation(LONG_SOURCE, []);
  assert.ok(r.finished, `request did not finish: ${JSON.stringify(r.error)}`);
  BATCHES = r.requests.length;
  assert.ok(BATCHES >= 3, `expected a multi-batch translation, got ${BATCHES} request(s)`);
  assert.equal(r.reply, LONG_TRANSLATED);
  assert.deepEqual(r.waits, []);
  assert.deepEqual(r.notices, []);
});

await test("429 with Retry-After: 7 waits 7 s (not 3 s), then the translation completes", async () => {
  const r = await runTranslation(LONG_SOURCE, ["ok", refuse(429, 7)]);
  assert.ok(r.finished, `request did not finish: ${JSON.stringify(r.error)}`);
  assert.deepEqual(r.waits, [7000]);
  assert.equal(r.requests.length, BATCHES + 1, "the refused batch is sent once more, nothing else repeats");
  assert.equal(r.reply, LONG_TRANSLATED, "every line is translated, in order, once");
  assert.deepEqual(r.notices, [pauseNotice("429", "7")], "one notice says why the stream stands still, and no stop notice");
});

await test("429 without Retry-After keeps the plain 3 s backoff and says nothing (as before)", async () => {
  const r = await runTranslation(LONG_SOURCE, ["ok", refuse(429)]);
  assert.ok(r.finished, `request did not finish: ${JSON.stringify(r.error)}`);
  assert.deepEqual(r.waits, [3000]);
  assert.equal(r.reply, LONG_TRANSLATED);
  assert.deepEqual(r.notices, []);
});

await test("a Retry-After that is not a usable hint changes nothing", async () => {
  for (const hint of ["0", "-5", "soon", "7s", "hello 1", "Mon, 01 Jan 2001 00:00:00 GMT"]) {
    const r = await runTranslation(LONG_SOURCE, ["ok", refuse(429, hint)]);
    assert.ok(r.finished, `${JSON.stringify(hint)}: request did not finish: ${JSON.stringify(r.error)}`);
    assert.deepEqual(r.waits, [3000], `Retry-After ${JSON.stringify(hint)}`);
    assert.deepEqual(r.notices, [], `Retry-After ${JSON.stringify(hint)}`);
  }
});

await test("a Retry-After shorter than the backoff never shortens it", async () => {
  for (const seconds of [1, 2, 3]) {
    const r = await runTranslation(LONG_SOURCE, ["ok", refuse(429, seconds)]);
    assert.deepEqual(r.waits, [3000], `Retry-After ${seconds}: first retry keeps 3 s`);
    assert.deepEqual(r.notices, []);
  }
  // Second retry: the backoff is 6 s, so a 5 s hint must not shorten it.
  const r = await runTranslation(LONG_SOURCE, ["ok", refuse(429), refuse(429, 5)]);
  assert.ok(r.finished, `request did not finish: ${JSON.stringify(r.error)}`);
  assert.deepEqual(r.waits, [3000, 6000]);
  assert.deepEqual(r.notices, []);
});

await test("the hint is honoured on the second retry as well (mixed: plain backoff, then 7 s)", async () => {
  const r = await runTranslation(LONG_SOURCE, ["ok", refuse(429), refuse(429, 7)]);
  assert.ok(r.finished, `request did not finish: ${JSON.stringify(r.error)}`);
  assert.deepEqual(r.waits, [3000, 7000]);
  assert.equal(r.reply, LONG_TRANSLATED);
  assert.deepEqual(r.notices, [pauseNotice("429", "7")]);
});

await test("a 5xx that carries Retry-After is waited out like a 429", async () => {
  const r = await runTranslation(LONG_SOURCE, ["ok", refuse(503, 5)]);
  assert.ok(r.finished, `request did not finish: ${JSON.stringify(r.error)}`);
  assert.deepEqual(r.waits, [5000]);
  assert.deepEqual(r.notices, [pauseNotice("503", "5")]);
});

await test("a pause under 5 s is not announced: it ends before anyone wonders", async () => {
  const r = await runTranslation(LONG_SOURCE, ["ok", refuse(429, 4)]);
  assert.ok(r.finished, `request did not finish: ${JSON.stringify(r.error)}`);
  assert.deepEqual(r.waits, [4000], "4 s is longer than the 3 s backoff, so it is still honoured");
  assert.deepEqual(r.notices, []);
});

await test("Retry-After as an HTTP-date is read against the clock", async () => {
  const r = await runTranslation(LONG_SOURCE, ["ok", refuse(429, new Date(Date.now() + 30_000).toUTCString())]);
  assert.ok(r.finished, `request did not finish: ${JSON.stringify(r.error)}`);
  assert.equal(r.waits.length, 1);
  // The header has whole-second resolution, so the wait is 29-30 s.
  assert.ok(r.waits[0] > 28_000 && r.waits[0] <= 30_000, `waited ${r.waits[0]} ms`);
  assert.equal(r.notices.length, 1);
});

await test("the longest hint taken is 60 s; one second more is not waited out", async () => {
  const atCap = await runTranslation(LONG_SOURCE, ["ok", refuse(429, 60)]);
  assert.ok(atCap.finished, `request did not finish: ${JSON.stringify(atCap.error)}`);
  assert.deepEqual(atCap.waits, [60_000]);
  assert.deepEqual(atCap.notices, [pauseNotice("429", "60")]);

  // Over the cap: a pause of minutes would look like a hang and will not clear
  // inside two retries anyway, so the plain 3 s / 6 s backoff applies, exactly
  // as without a hint, and the translation stops with the usual notice.
  const r = await runTranslation(LONG_SOURCE, ["ok", ...refuseTimes(3, 429, 61)]);
  assert.ok(r.finished, `request did not finish: ${JSON.stringify(r.error)}`);
  assert.deepEqual(r.waits, [3000, 6000]);
  const line = firstLineOf(r.requests[1]);
  assert.deepEqual(r.notices, [stoppedNotice(line, "429")], "no pause notice, only the stop notice");
  assert.equal(r.reply, brokenOffAt(line), "the translated part is kept, the rest stays in the original");
});

await test("still refused after both retries: stops at that batch, earlier batches kept, one pause notice", async () => {
  const r = await runTranslation(LONG_SOURCE, ["ok", ...refuseTimes(3, 429, 7)]);
  assert.ok(r.finished, `request did not finish: ${JSON.stringify(r.error)}`);
  assert.deepEqual(r.waits, [7000, 7000]);
  assert.equal(r.calls, 4, "batch 1 once, batch 2 three times (the request and two retries), then no more");
  const line = firstLineOf(r.requests[1]);
  assert.ok(line > 1, "the broken-off batch is not the first one");
  assert.deepEqual(r.notices, [pauseNotice("429", "7"), stoppedNotice(line, "429")], "the pause is announced once, not once per wait");
  assert.equal(r.reply, brokenOffAt(line));
});

await test("one pause notice per request even when several batches are limited", async () => {
  const r = await runTranslation(LONG_SOURCE, ["ok", refuse(429, 7), "ok", refuse(429, 8)]);
  assert.ok(r.finished, `request did not finish: ${JSON.stringify(r.error)}`);
  assert.deepEqual(r.waits, [7000, 8000]);
  assert.equal(r.reply, LONG_TRANSLATED);
  assert.deepEqual(r.notices, [pauseNotice("429", "7")]);
});

await test("a refused FIRST batch is still reported as an error, after the same waits", async () => {
  const r = await runTranslation(LONG_SOURCE, refuseTimes(3, 429, 7));
  assert.deepEqual(r.waits, [7000, 7000]);
  assert.ok(r.error, "with nothing translated yet there is nothing to keep: the error is reported");
  assert.match(r.error.error, /HTTP 429/);
  assert.ok(!r.finished);
  assert.equal(r.reply, "");
  assert.deepEqual(r.notices, [pauseNotice("429", "7")]);
});

await test("Retry-After never makes a non-retryable status retryable", async () => {
  for (const status of [400, 401, 403, 404]) {
    const r = await runTranslation(LONG_SOURCE, ["ok", refuse(status, 7)]);
    assert.deepEqual(r.waits, [], `HTTP ${status}: no wait`);
    assert.equal(r.calls, 2, `HTTP ${status}: no retry`);
    assert.match(r.error?.error ?? "", new RegExp(`HTTP ${status}`), `HTTP ${status}: reported as before`);
    assert.deepEqual(r.notices, []);
  }
});

await test("the pause notice follows the interface language", async () => {
  const saved = store[LANGUAGE_STORAGE_KEY];
  try {
    for (const lang of ["zh-CN", "fr", "ja"]) {
      store[LANGUAGE_STORAGE_KEY] = lang;
      const r = await runTranslation(LONG_SOURCE, ["ok", refuse(429, 7)]);
      assert.deepEqual(r.notices, [pauseNotice("429", "7", lang)], lang);
      assert.notEqual(r.notices[0], pauseNotice("429", "7", "en"), `${lang}: a translated text, not the English fallback`);
    }
  } finally {
    if (saved === undefined) delete store[LANGUAGE_STORAGE_KEY]; else store[LANGUAGE_STORAGE_KEY] = saved;
  }
});

await test("Stop ends a long pause at once: no further request, no error, nothing reported", async () => {
  holdWaits = true;
  try {
    const run = startTranslation(LONG_SOURCE, ["ok", refuse(429, 45)]);
    await until(() => run.posted.some((m) => m.type === "NOTICE"), "the pause notice");
    assert.deepEqual(waits, [45_000], "the translation is sleeping the 45 s the provider asked for");
    await run.stop();
    await Promise.race([
      run.done,
      new Promise((_, reject) => realSetTimeout(() => reject(new Error("STOP did not end the pause")), 2000)),
    ]);
    const r = run.result();
    assert.equal(r.calls, 2, "no request is sent after the Stop");
    assert.ok(!r.error, `a Stop is not an error: ${JSON.stringify(r.error)}`);
    assert.ok(!r.finished, "an aborted request does not report DONE");
    assert.deepEqual(r.notices, [pauseNotice("429", "45")], "no stop notice either: the user asked for this");
  } finally {
    holdWaits = false;
  }
});

await test("Groq Qwen OTPM Limit 1000 fallback propagates across translation batches without sleeping", async () => {
  const savedKey = store.groqApiKey;
  store.groqApiKey = "gsk_test_groq";
  waits.length = 0;
  const requests = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    if (!body.max_completion_tokens) {
      return new Response(JSON.stringify({
        error: { message: "Request too large for model `qwen/qwen3.8-27b` in organization `o` service tier `on_demand` on output tokens per minute (OTPM): Limit 1000, Requested 1916. The request's expected output tokens exceed the enforced limit; reduce max_tokens (or the request's expected output) and try again." },
      }), { status: 429 });
    }
    return sseResponse(answerNumberedLines(body));
  };
  const posted = [];
  let onMessage = null;
  listeners.connect({
    name: "ai-chat",
    sender: { id: "testid", url: "chrome-extension://testid/sidepanel/sidepanel.html" },
    postMessage: (m) => posted.push(m),
    disconnect() {},
    onMessage: { addListener: (fn) => { onMessage = fn; } },
    onDisconnect: noopEvent,
  });
  try {
    await onMessage({
      type: "ASK",
      payload: {
        requestId: "r-qwen-otpm",
        question: "Translate to French",
        pageContext: null,
        includePageContext: false,
        history: [],
        modelId: "groq-qwen3.8-27b",
        translateMode: true,
        translateSource: LONG_SOURCE,
        noWebResearch: true,
      },
    });
    const reply = posted.filter((m) => m.type === "CHUNK").map((m) => m.delta).join("");
    assert.ok(posted.some((m) => m.type === "DONE"), `expected DONE, got: ${JSON.stringify(posted.find((m) => m.type === "ERROR"))}`);
    assert.equal(reply, LONG_TRANSLATED);
    assert.deepEqual(waits, [], "OTPM admission fallback retries immediately without backoff sleep");
    assert.equal(requests.length, BATCHES + 1, "only the first batch hits 429 once before clamping");
    assert.equal(requests[0].max_completion_tokens, undefined, "batch 1 starts uncapped");
    for (let i = 1; i < requests.length; i++) {
      assert.equal(requests[i].max_completion_tokens, 1000, `request ${i + 1} sends learned Limit 1000 up front`);
    }
  } finally {
    if (savedKey === undefined) delete store.groqApiKey; else store.groqApiKey = savedKey;
  }
});

await test("Groq OTPM: a later batch learning Limit 1000 overrides an earlier groqOmitMaxCompletionTokens state", async () => {
  const savedKey = store.groqApiKey;
  store.groqApiKey = "gsk_test_groq";
  waits.length = 0;
  const requests = [];
  let batch1Done = false;
  let batch2Clamped = false;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    // Batch 1 starts capped (gpt-oss 65536) and hits OTPM 429 without a numeric Limit -> sets groqOmitMaxCompletionTokens.
    if (!batch1Done && body.max_completion_tokens === 65536) {
      return new Response(JSON.stringify({
        error: { message: "Request too large for model `openai/gpt-oss-120b` on output tokens per minute (OTPM). Reduce max_tokens." },
      }), { status: 429 });
    }
    if (!batch1Done) {
      batch1Done = true;
      return sseResponse(answerNumberedLines(body));
    }
    // Batch 2 arrives uncapped (due to groqOmitMaxCompletionTokens) and hits OTPM 429 WITH Limit 1000.
    if (!batch2Clamped && body.max_completion_tokens === undefined) {
      batch2Clamped = true;
      return new Response(JSON.stringify({
        error: { message: "Request too large for model `openai/gpt-oss-120b` on output tokens per minute (OTPM): Limit 1000, Requested 1916. Reduce max_tokens." },
      }), { status: 429 });
    }
    return sseResponse(answerNumberedLines(body));
  };
  const posted = [];
  let onMessage = null;
  listeners.connect({
    name: "ai-chat",
    sender: { id: "testid", url: "chrome-extension://testid/sidepanel/sidepanel.html" },
    postMessage: (m) => posted.push(m),
    disconnect() {},
    onMessage: { addListener: (fn) => { onMessage = fn; } },
    onDisconnect: noopEvent,
  });
  try {
    await onMessage({
      type: "ASK",
      payload: {
        requestId: "r-otpm-override",
        question: "Translate to French",
        pageContext: null,
        includePageContext: false,
        history: [],
        modelId: "groq-gpt-oss-120b",
        translateMode: true,
        translateSource: LONG_SOURCE,
        noWebResearch: true,
      },
    });
    const reply = posted.filter((m) => m.type === "CHUNK").map((m) => m.delta).join("");
    assert.ok(posted.some((m) => m.type === "DONE"), `expected DONE, got: ${JSON.stringify(posted.find((m) => m.type === "ERROR"))}`);
    assert.equal(reply, LONG_TRANSLATED);
    assert.equal(requests[0].max_completion_tokens, 65536, "batch 1 starts with catalog cap");
    assert.equal(requests[1].max_completion_tokens, undefined, "batch 1 retries uncapped");
    assert.equal(requests[2].max_completion_tokens, undefined, "batch 2 starts uncapped");
    for (let i = 3; i < requests.length; i++) {
      assert.equal(requests[i].max_completion_tokens, 1000, `request ${i + 1} applies learned Limit 1000 instead of staying omitted`);
    }
  } finally {
    if (savedKey === undefined) delete store.groqApiKey; else store.groqApiKey = savedKey;
  }
});

console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
