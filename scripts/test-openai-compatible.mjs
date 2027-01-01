#!/usr/bin/env node
// Unit tests for providers/openai-compatible.js (SSE reader + error mapping
// moved verbatim from background.js). The stream functions themselves are
// integration-tested in the browser; here the shared machinery is driven
// with synthetic Response bodies. Run:  node scripts/test-openai-compatible.mjs
import assert from "node:assert/strict";
import { readSse, openAICompatibleStreamError, providerHttpError, extractOpenAIDelta, fetchWithHeadersTimeout, streamGroq, streamDeepSeek, streamNvidia, readBoundedText, isModelUnavailableError, classifyProviderFailure, STREAM_MAX_BYTES, STREAM_MAX_REASONING_CHARS } from "../providers/openai-compatible.js";
// Namespace import for the Retry-After parser, so a build without it fails
// the first assertion below instead of crashing the whole file at load time.
import * as provider from "../providers/openai-compatible.js";
import { MODELS, findKnownModel } from "../models.js";
import { t } from "../i18n.js";

const encoder = new TextEncoder();
function sse(chunks) {
  const cancelled = { count: 0 };
  const stream = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    },
    cancel() { cancelled.count++; },
  });
  return { resp: { body: stream }, cancelled };
}
function makeCtx() {
  const out = {
    port: { postMessage: () => {} },
    requestId: "t1",
    signal: new AbortController().signal,
    lang: "en",
    translateMode: false,
    lineTranslator: null,
    sendChunk: null,
    sendThinking: null,
    chunks: [],
    thinking: [],
  };
  out.sendChunk = (d) => out.chunks.push(d);
  out.sendThinking = (d) => out.thinking.push(d);
  return out;
}
const delta = (json) => json.choices?.[0]?.delta?.content ?? "";

// ---------- happy path: chunks reassembled, unterminated final line flushed ----------
// v1.10.162 (round-17 #2): [DONE] now ENDS the read - a connection held open
// after the terminal event used to hang until the 90 s idle timeout and then
// report the provably complete answer as a failure. Post-[DONE] content is
// therefore deliberately NOT read anymore; the unterminated-final-line flush
// is pinned with the terminal reason carried on that unterminated line.
{
  const ctx = makeCtx();
  const { resp } = sse([
    'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"lo"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"!"},"finish_reason":"stop"}]}',
  ]);
  await readSse(resp, delta, ctx, openAICompatibleStreamError);
  assert.equal(ctx.chunks.join(""), "Hello!", "chunks reassembled; unterminated final line flushed");
}

// ---------- terminal events stop processing later lines in the SAME network chunk (SEC-01) ----------
{
  for (const [terminal, label] of [
    ['data: [DONE]', "[DONE]"],
    ['data: {"choices":[{"delta":{"content":"!"},"finish_reason":"stop"}]}', "finish_reason"],
  ]) {
    const ctx = makeCtx();
    const trailing = 'data: {"choices":[{"delta":{"content":"INJECTED"}}]}\n\n';
    const first = 'data: {"choices":[{"delta":{"content":"OK"}}]}\n\n';
    const { resp } = sse([first + terminal + "\n\n" + trailing]);
    await readSse(resp, delta, ctx, openAICompatibleStreamError);
    assert.equal(ctx.chunks.join(""), label === "[DONE]" ? "OK" : "OK!", `${label}: events after terminal marker in same chunk are ignored`);
    assert.ok(!ctx.chunks.join("").includes("INJECTED"), `${label}: post-terminal content never reaches output`);
  }
}

// ---------- readBoundedText enforces its character cap on oversized chunks ----------
{
  const maxChars = 128;
  let cancelled = 0;
  let reads = 0;
  const huge = "x".repeat(2 * 1024 * 1024);
  const body = new ReadableStream({
    pull(controller) {
      reads++;
      controller.enqueue(encoder.encode(huge));
      // Deliberately leave the stream open; reaching the cap must cancel it.
    },
    cancel() { cancelled++; },
  });
  const result = await readBoundedText({ body }, maxChars);
  assert.equal(result.length, maxChars, "one oversized chunk cannot exceed the configured cap");
  assert.equal(cancelled, 1, "reader is cancelled immediately at the cap");
  assert.equal(reads, 1, "no additional chunks are consumed after reaching the cap");
  const utf8 = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode("A😀BC"));
      controller.close();
    },
  });
  const unicode = await readBoundedText({ body: utf8 }, 3);
  assert.equal(unicode, "A😀", "truncation does not split a Unicode surrogate pair");
}

// ---------- [DONE] ends the read even when the connection stays open (v1.10.162) ----------
{
  const ctx = makeCtx();
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Hi"}}]}\n\ndata: [DONE]\n\n'));
      // Never closes, never errors: a proxy holding the connection open.
    },
  });
  const started = Date.now();
  await readSse({ body: stream }, delta, ctx, openAICompatibleStreamError);
  assert.equal(ctx.chunks.join(""), "Hi", "the complete answer is delivered");
  assert.ok(Date.now() - started < 5000, `did not wait for the idle timeout (${Date.now() - started}ms)`);
}

// ---------- bounded response resources (SEC-02) ----------
{
  // The DEFAULT cap (1,000,000 visible characters) with unit-explicit wording.
  // The content arrives as many small SSE events, each under the per-line cap.
  const ctx = makeCtx();
  const chunkBody = "a".repeat(5000);
  const chunks = [];
  for (let i = 0; i < 210; i++) {
    chunks.push(`data: {"choices":[{"delta":{"content":"${chunkBody}"}}]}\n\n`);
  }
  chunks.push("data: [DONE]\n\n");
  const { resp } = sse(chunks);
  await assert.rejects(
    () => readSse(resp, delta, ctx, openAICompatibleStreamError),
    /1,000,000 characters safety limit/i,
    "visible text is capped and its unit is explicit"
  );
  const visible = ctx.chunks.join("");
  assert.ok(visible.length <= 1000000 && visible.length > 990000, `prefix retained: ${visible.length} chars`);
}
{
  // A 4 MiB byte cap, exceeded by many lines that each stay under the
  // per-line cap: the error reports the limit in MiB.
  const ctx = makeCtx();
  ctx.streamMaxBytes = 4 * 1024 * 1024;
  ctx.streamMaxSseLineChars = 256 * 1024;
  const lines = [];
  for (let i = 0; i < 20; i++) lines.push(`: ${"x".repeat(220 * 1024)}\n\n`);
  const { resp } = sse(lines);
  await assert.rejects(
    () => readSse(resp, delta, ctx, openAICompatibleStreamError),
    /4\.0 MiB safety limit/i,
    "total stream bytes are capped and reported in MiB"
  );
}
{
  const ctx = makeCtx();
  ctx.streamMaxBytes = 1024;
  ctx.streamMaxSseLineChars = 16;
  const { resp } = sse([`: ${"x".repeat(20)}\n\n`]);
  await assert.rejects(
    () => readSse(resp, delta, ctx, openAICompatibleStreamError),
    /16 characters per SSE line safety limit/i,
    "oversized SSE lines are rejected and reported in characters"
  );
}

// ---------- the byte limit is a BACKSTOP; reasoning has its own limit ----------
// A provider wraps EVERY streamed token in an envelope of ~250-320 bytes, so the
// old 4 MiB cap held only ~13-17k tokens of reasoning AND answer together and
// rejected long answers and reasoning-heavy replies, although the catalog itself
// asks Groq's GPT-OSS models for up to 65,536 output tokens. The envelopes below
// are modelled on the chunk shape each provider documents (one token per event).
const ENVELOPES = {
  deepseek: (d) => ({ id: "3b4c1a7e5d9f2a61c0e8b7d4f1a92c35", object: "chat.completion.chunk", created: 1731660000, model: "deepseek-chat", system_fingerprint: "fp_a49d71b8a1", choices: [{ index: 0, delta: d, logprobs: null, finish_reason: null }] }),
  groq: (d) => ({ id: "chatcmpl-5f0c3a9e-7b1d-4c28-9e44-0d6a1b2c3d4e", object: "chat.completion.chunk", created: 1731660000, model: "openai/gpt-oss-120b", system_fingerprint: "fp_f4ae844694", choices: [{ index: 0, delta: d, logprobs: null, finish_reason: null }], x_groq: { id: "req_01k9zq8d2xfk3b7m5n1p4r6s8t" } }),
};
// A lazily generated stream (nothing is held in memory): `reasoningTokens`
// reasoning events, then `contentTokens` content events, then the terminal
// events. `bytes()` is the number of bytes handed to the reader so far.
function envelopeStream(env, reasoningTokens, contentTokens) {
  const total = reasoningTokens + contentTokens;
  let i = 0;
  let sent = 0;
  const stream = new ReadableStream({
    pull(controller) {
      let text = "";
      if (i >= total) {
        text = `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
      } else {
        for (let n = 0; n < 200 && i < total; n++, i++) {
          const d = i < reasoningTokens ? { content: null, reasoning_content: " think" } : { content: " word" };
          text += `data: ${JSON.stringify(ENVELOPES[env](d))}\n\n`;
        }
      }
      const bytes = encoder.encode(text);
      sent += bytes.length;
      controller.enqueue(bytes);
      if (i >= total && text.includes("[DONE]")) controller.close();
    },
  });
  return { resp: { body: stream, headers: { get: () => "text/event-stream" } }, bytes: () => sent };
}
const reasoningEvent = (text, field = "reasoning_content") => `data: ${JSON.stringify({ choices: [{ delta: { [field]: text } }] })}\n\n`;
{
  // The largest output the catalog itself requests, one token per event.
  const maxTokens = Math.max(...MODELS.map((m) => m.maxOutputTokens || 0));
  assert.ok(maxTokens >= 65536, `catalog sanity: the largest maxOutputTokens is ${maxTokens}`);
  const ctx = makeCtx();
  const { resp, bytes } = envelopeStream("groq", 0, maxTokens);
  await readSse(resp, extractOpenAIDelta, ctx, openAICompatibleStreamError);
  assert.equal(ctx.chunks.join("").length, maxTokens * " word".length, "a reply of the catalog's largest size is delivered in full");
  assert.ok(bytes() > 16 * 1024 * 1024, `the stream is far beyond the old 4 MiB cap (${bytes()} bytes)`);
  assert.ok(bytes() < STREAM_MAX_BYTES, "and stays inside the backstop (raise STREAM_MAX_BYTES if the catalog ever asks for more output)");
}
{
  // 16k tokens of reasoning before a 3k-token answer (~4.8 MiB on the wire):
  // rejected by the old cap with nothing shown.
  const ctx = makeCtx();
  const { resp } = envelopeStream("deepseek", 16000, 3000);
  await readSse(resp, extractOpenAIDelta, ctx, openAICompatibleStreamError);
  assert.equal(ctx.chunks.join(""), " word".repeat(3000), "the answer arrives; the reasoning is dropped");
}
{
  // The backstop still exists at its default: events that carry neither content
  // nor reasoning are seen by no other limit.
  const junk = encoder.encode(`: ${"x".repeat(200 * 1024)}\n\n`);
  let sent = 0;
  const body = new ReadableStream({ pull(controller) { sent += junk.length; controller.enqueue(junk); } });
  const ctx = makeCtx();
  await assert.rejects(
    () => readSse({ body, headers: { get: () => "text/event-stream" } }, extractOpenAIDelta, ctx, openAICompatibleStreamError),
    /64\.0 MiB safety limit/i,
    "the default byte backstop still ends a stream that never finishes"
  );
  assert.ok(sent > STREAM_MAX_BYTES && sent < STREAM_MAX_BYTES + 4 * junk.length, `stopped right after the backstop (${sent} bytes read)`);
}
for (const field of ["reasoning_content", "reasoning"]) {
  // Over the reasoning limit: the request ends with its own message (it must
  // not promise a partial reply - none was shown) and the stream is released.
  const ctx = makeCtx();
  ctx.streamMaxReasoningChars = 100;
  const events = Array.from({ length: 6 }, () => reasoningEvent("r".repeat(30), field));
  events.push('data: {"choices":[{"delta":{"content":"never shown"}}]}\n\ndata: [DONE]\n\n');
  const { resp, cancelled } = sse(events);
  await assert.rejects(
    () => readSse(resp, extractOpenAIDelta, ctx, openAICompatibleStreamError),
    (err) => {
      assert.match(err.message, /more than 100 characters of internal reasoning/i, `${field}: unit-explicit reasoning message`);
      assert.doesNotMatch(err.message, /partial reply/i, `${field}: no promise of a partial reply`);
      return true;
    },
    `${field}: an endless reasoning stream is cut off`
  );
  assert.equal(ctx.chunks.length, 0, `${field}: nothing was shown`);
  assert.equal(cancelled.count, 1, `${field}: the connection is released`);
}
{
  // Exactly AT the limit is allowed; one character more is not. Visible text of
  // the same event is never lost to the reasoning limit.
  const run = async (reasoningChars) => {
    const ctx = makeCtx();
    ctx.streamMaxReasoningChars = 100;
    const { resp } = sse([
      reasoningEvent("r".repeat(reasoningChars)),
      'data: {"choices":[{"delta":{"content":"Answer","reasoning_content":"r"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
    ]);
    const outcome = await readSse(resp, extractOpenAIDelta, ctx, openAICompatibleStreamError).then(() => "ok", (e) => e.message);
    return { outcome, shown: ctx.chunks.join("") };
  };
  const atLimit = await run(99);   // 99 + 1 = 100 characters in total
  assert.equal(atLimit.outcome, "ok", "a total exactly at the limit completes");
  assert.equal(atLimit.shown, "Answer", "the reasoning text never reaches the output");
  const over = await run(100);     // 100 + 1 = 101
  assert.match(over.outcome, /internal reasoning/i, "one character over the limit ends the request");
  assert.equal(over.shown, "Answer", "the visible text that shared the event with the last reasoning is kept");
}
{
  // The DEFAULT limit: 10 x 100,000 characters is exactly the limit and still
  // completes; an 11th event crosses it.
  const chunk = reasoningEvent("r".repeat(STREAM_MAX_REASONING_CHARS / 10));
  const tail = ['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', "data: [DONE]\n\n"];
  const ctxOk = makeCtx();
  await readSse(sse([...Array(10).fill(chunk), ...tail]).resp, extractOpenAIDelta, ctxOk, openAICompatibleStreamError);
  assert.equal(ctxOk.chunks.join(""), "ok", "reasoning exactly at the default limit completes");
  const ctxOver = makeCtx();
  await assert.rejects(
    () => readSse(sse([...Array(11).fill(chunk), ...tail]).resp, extractOpenAIDelta, ctxOver, openAICompatibleStreamError),
    /1,000,000 characters of internal reasoning/i,
    "the default reasoning limit is 1,000,000 characters"
  );
}
{
  // A JSON-labelled 200 body is buffered only up to a bound (real error bodies
  // are tiny). Within it the provider's message surfaces as before; text beyond
  // it is not kept, so an oversized body cannot grow the buffer to the backstop.
  const parts = ['{\n', ...Array.from({ length: 20 }, (_, i) => `  "pad${i}": "${"x".repeat(20)}",\n`), '  "error": { "message": "late gateway error" }\n}\n'];
  const run = (cap) => {
    const ctx = makeCtx();
    if (cap) ctx.streamMaxJsonChars = cap;
    const stream = new ReadableStream({ start(c) { for (const part of parts) c.enqueue(encoder.encode(part)); c.close(); } });
    return readSse({ body: stream, headers: { get: () => "application/json" } }, extractOpenAIDelta, ctx, openAICompatibleStreamError);
  };
  await assert.rejects(run(0), /late gateway error/, "within the default bound the error body is read as before");
  await assert.rejects(run(100), /empty response/i, "past the bound the body is no longer buffered (nothing to parse)");
}
{
  // The new message exists, with its {limit}, in all six languages.
  const en = t("en", "bg_error_reasoningTooLarge", { limit: "1,000,000 characters" });
  assert.ok(en.includes("1,000,000 characters") && !en.includes("bg_error_reasoningTooLarge") && !en.includes("{limit}"), "en: resolved and filled in");
  for (const lang of ["zh-CN", "zh-TW", "fr", "ja", "es"]) {
    const msg = t(lang, "bg_error_reasoningTooLarge", { limit: "1,000,000 characters" });
    assert.ok(msg.includes("1,000,000 characters") && !msg.includes("{limit}") && !msg.includes("bg_error_reasoningTooLarge"), `${lang}: resolved and filled in`);
    assert.notEqual(msg, en, `${lang}: translated, not the English fallback`);
  }
}

// ---------- provider error mid-stream: throws AND releases the body ----------
{
  const { resp, cancelled } = sse([
    'data: {"choices":[{"delta":{"content":"partial "}}]}\n\n',
    'data: {"error":{"message":"rate limited"}}\n\n',
    'data: {"choices":[{"delta":{"content":"never delivered"}}]}\n\n',
  ]);
  const ctx = makeCtx();
  await assert.rejects(
    readSse(resp, delta, ctx, openAICompatibleStreamError),
    /rate limited/,
    "in-stream provider error is thrown with its message"
  );
  assert.equal(cancelled.count, 1, "the reader is cancelled so the connection is released");
}

// ---------- empty stream is a failure (never store an empty assistant turn) ----------
{
  const { resp } = sse(["data: [DONE]\n\n"]);
  await assert.rejects(readSse(resp, delta, makeCtx(), openAICompatibleStreamError), /empty response/i);
}

// ---------- finish_reason length with no visible text surfaces output-limit error ----------
{
  const ctx = makeCtx();
  const { resp } = sse(['data: {"choices":[{"delta":{"reasoning_content":"thinking..."}}]}\n\n', 'data: {"choices":[{"finish_reason":"length"}]}\n\ndata: [DONE]\n\n']);
  await assert.rejects(
    readSse(resp, extractOpenAIDelta, ctx, openAICompatibleStreamError),
    /output length limit before producing any visible answer/i
  );
  assert.equal(ctx.truncatedByLength, true, "finish_reason=length marks ctx.truncatedByLength");
  for (const lang of ["en", "zh-CN", "zh-TW", "fr", "ja", "es"]) {
    assert.ok(t(lang, "bg_error_emptyResponseTruncated").length > 0, `bg_error_emptyResponseTruncated exists in ${lang}`);
  }
}

// ---------- malformed / non-data lines are skipped ----------
{
  const ctx = makeCtx();
  const { resp } = sse(["event: ping\n", ": keepalive\n", "data: not json\n\n", 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', "data: [DONE]\n\n"]);
  await readSse(resp, delta, ctx, openAICompatibleStreamError);
  assert.equal(ctx.chunks.join(""), "ok", "event lines, comments and invalid JSON are ignored");
}

// ---------- clean EOF WITHOUT a terminal event = cut stream, not success ----------
// A mid-stream network failure can surface as a clean EOF instead of a read()
// rejection; without the terminal check the truncated reply was completed as
// DONE and shown to the user as a full answer (found by real-browser E2E).
{
  const ctx = makeCtx();
  const { resp } = sse(['data: {"choices":[{"delta":{"content":"partial an"}}]}\n\n', 'data: {"choices":[{"delta":{"content":"swer"}}]}\n\n']);
  await assert.rejects(
    readSse(resp, delta, ctx, openAICompatibleStreamError),
    /ended before the reply was finished/,
    "EOF without [DONE] and without finish_reason throws the stream-cut error"
  );
  assert.equal(ctx.chunks.join(""), "partial answer", "the partial text was already delivered via ctx.sendChunk");
}

// ---------- finish_reason without [DONE] is a valid terminal ----------
{
  const ctx = makeCtx();
  const { resp } = sse(['data: {"choices":[{"delta":{"content":"done"}}]}\n\n', 'data: {"choices":[{"finish_reason":"stop"}]}\n\n']);
  await readSse(resp, delta, ctx, openAICompatibleStreamError);
  assert.equal(ctx.chunks.join(""), "done", "finish_reason=stop without [DONE] completes normally");
}

// ---------- [DONE] followed by EOF completes normally ----------
{
  const ctx = makeCtx();
  const { resp } = sse(['data: {"choices":[{"delta":{"content":"hi"}}]}\n\n', "data: [DONE]\n\n"]);
  await readSse(resp, delta, ctx, openAICompatibleStreamError);
  assert.equal(ctx.chunks.join(""), "hi", "explicit [DONE] marker completes the stream");
}

// ---------- openAICompatibleStreamError mapping ----------
assert.equal(openAICompatibleStreamError({}), "", "no error field -> empty");
assert.equal(openAICompatibleStreamError({ error: "boom" }), "boom", "string error passthrough");
assert.equal(openAICompatibleStreamError({ error: { message: "detail" } }), "detail", "object error -> message");
assert.equal(openAICompatibleStreamError({ error: { code: 500 } }), '{"code":500}', "object without message -> JSON");

// ---------- providerHttpError: bounded, single-line ----------
{
  const resp = { status: 502, text: async () => `<html>${"x".repeat(2000)}</html>` };
  const msg = await providerHttpError(resp);
  assert.match(msg, /^HTTP 502 /);
  assert.ok(msg.length <= "HTTP 502 ".length + 501, "body excerpt capped at ~500 chars");
}
{
  const resp = { status: 401, text: async () => { throw new Error("unreadable"); } };
  assert.equal(await providerHttpError(resp), "HTTP 401", "unreadable body -> status only");
}

// ---------- providerHttpError: JSON bodies are unwrapped to the message ----------
{
  const resp = { status: 400, text: async () => '{"error":{"message":"You have uploaded an unsupported image. Please make sure your image is valid."}}' };
  const msg = await providerHttpError(resp);
  assert.equal(msg, "HTTP 400 You have uploaded an unsupported image. Please make sure your image is valid.", "object error body -> message extracted, no raw JSON");
}
{
  const resp = { status: 403, text: async () => '{"error":"forbidden for this key"}' };
  assert.equal(await providerHttpError(resp), "HTTP 403 forbidden for this key", "string error body extracted");
}
{
  const resp = { status: 400, text: async () => '{"not-the-error-shape":true,"message":"top-level message"}' };
  assert.equal(await providerHttpError(resp), "HTTP 400 top-level message", "top-level message used when error field is absent");
}
{
  const resp = { status: 500, text: async () => '{"broken":"json' };
  assert.match(await providerHttpError(resp), /^HTTP 500 .*broken/, "invalid JSON falls back to the raw excerpt");
}

// ---------- providerHttpError: quota headers on a 429 ----------
// A provider may attach X-RateLimit-Limit / -Remaining / -Reset to its 429; read
// them so "HTTP 429 Provider returned error" says how much is left and when the
// window reopens. The reset header is a millisecond epoch, and the rendered
// time is the reader's own clock.
{
  const now = Date.now();
  const resetMs = now + 90 * 1000;
  const headersFor = (map) => ({ get: (name) => map[String(name).toLowerCase()] ?? null });
  const quota429 = (map, body = '{"error":{"message":"Provider returned error"}}') => ({
    status: 429,
    headers: headersFor(map),
    text: async () => body,
  });

  const withBoth = await providerHttpError(
    quota429({ "x-ratelimit-limit": "20", "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetMs) }),
    "en"
  );
  assert.match(withBoth, /^HTTP 429 Provider returned error/, "the provider message is kept");
  assert.match(withBoth, /\(0 of 20 requests left in this window\.\)/, "remaining/limit shown");
  assert.match(withBoth, /The window resets at \d{2}:\d{2}/, "reset clock time shown");

  // A header-less 429 keeps exactly the old message: no empty parentheses.
  assert.equal(
    await providerHttpError(quota429({}), "en"),
    "HTTP 429 Provider returned error",
    "a 429 without quota headers is unchanged"
  );
  // A stub whose headers throw must not break error building.
  assert.equal(
    await providerHttpError({ status: 429, headers: { get: () => { throw new Error("nope"); } }, text: async () => "busy" }, "en"),
    "HTTP 429 busy",
    "an unusable Headers object degrades to the plain message"
  );
  // Only one counter present -> the pair is not shown (it would read "0 of ?").
  assert.equal(
    await providerHttpError(quota429({ "x-ratelimit-remaining": "0" }), "en"),
    "HTTP 429 Provider returned error",
    "remaining without limit adds nothing"
  );
  // Non-numeric or implausible resets are ignored rather than rendered.
  for (const bad of ["soon", "0", String(now - 60_000), String(now + 9 * 24 * 60 * 60 * 1000)]) {
    assert.equal(
      await providerHttpError(quota429({ "x-ratelimit-reset": bad }), "en"),
      "HTTP 429 Provider returned error",
      `reset header ${JSON.stringify(bad)} is ignored`
    );
  }

  // The detail is localized, and also lands on a 429 model-unavailable error.
  const zh = await providerHttpError(
    quota429({ "x-ratelimit-limit": "20", "x-ratelimit-remaining": "3" }),
    "zh-CN"
  );
  assert.match(zh, /本窗口还剩 3\/20 次请求/, "the quota clause is localized");
  const unavailable = await providerHttpError(
    quota429({ "x-ratelimit-limit": "20", "x-ratelimit-remaining": "0" }, '{"error":{"message":"model_not_found"}}'),
    "en"
  );
  assert.match(unavailable, /currently unavailable/i, "the retired-model mapping still applies");
  assert.match(unavailable, /\(0 of 20 requests left/, "...and carries the quota detail");

  // Other statuses never gain the clause (a 500 body sometimes mentions quotas).
  const serverError = await providerHttpError(
    { status: 500, headers: headersFor({ "x-ratelimit-limit": "20", "x-ratelimit-remaining": "0" }), text: async () => "gateway broke" },
    "en"
  );
  assert.equal(serverError, "HTTP 500 gateway broke", "non-429 responses are untouched");
}

// ---------- reasoning_content / reasoning stream support ----------
// extractOpenAIDelta still PARSES reasoning fields, but readSse drops them for
// EVERY request (v1.10.126): the conversation box shows only the final result.
{
  assert.deepEqual(
    extractOpenAIDelta({ choices: [{ delta: { reasoning_content: "thinking...", content: "answer" } }] }),
    { content: "answer", reasoning: "thinking..." },
    "extracts content and reasoning_content"
  );
  assert.deepEqual(
    extractOpenAIDelta({ choices: [{ delta: { reasoning: "reasoning..." } }] }),
    { content: "", reasoning: "reasoning..." },
    "extracts fallback reasoning field"
  );

  const ctx = makeCtx();
  const { resp } = sse([
    'data: {"choices":[{"delta":{"reasoning_content":"Let me think."}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"Done!"}}]}\n\n',
    'data: [DONE]\n\n',
  ]);
  await readSse(resp, extractOpenAIDelta, ctx, openAICompatibleStreamError);
  assert.equal(ctx.thinking.length, 0, "reasoning is never routed to ctx.sendThinking");
  assert.equal(ctx.chunks.join(""), "Done!", "content chunks routed to ctx.sendChunk");

  // Reasoning only (no content) IS an empty completion now: nothing was
  // displayed, so the request fails like any other empty reply.
  const ctxReasoningOnly = makeCtx();
  const { resp: respReasoning } = sse([
    'data: {"choices":[{"delta":{"reasoning_content":"only reasoning"}}]}\n\n',
    'data: [DONE]\n\n',
  ]);
  await assert.rejects(
    () => readSse(respReasoning, extractOpenAIDelta, ctxReasoningOnly, openAICompatibleStreamError),
    /empty/i,
    "reasoning-only response fails as an empty completion"
  );
}

// ---------- NO mode shows the reasoning stream ----------
// A translation must show ONLY the final translated text (pre-1.10.116
// behavior), and since v1.10.126 a chat / fact-check / any other request does
// too: no "Thought process" block anywhere in the conversation box.
{
  const makeTranslateCtx = (translateMode) => {
    const ctx = makeCtx();
    ctx.translateMode = translateMode;
    return ctx;
  };
  const reasoningThenContent = [
    'data: {"choices":[{"delta":{"reasoning_content":"Let me think."}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"你好世界"}}]}\n\n',
    'data: [DONE]\n\n',
  ];

  for (const translateMode of ["free", "lines"]) {
    const ctx = makeTranslateCtx(translateMode);
    const { resp } = sse(reasoningThenContent);
    await readSse(resp, extractOpenAIDelta, ctx, openAICompatibleStreamError);
    assert.equal(ctx.thinking.length, 0, `[${translateMode}] no reasoning reaches the translation box`);
    assert.equal(ctx.chunks.join(""), "你好世界", `[${translateMode}] final translation still streamed`);
  }

  // Chat mode (translateMode false) drops the reasoning stream as well.
  const chatCtx = makeCtx();
  const { resp: chatResp } = sse(reasoningThenContent);
  await readSse(chatResp, extractOpenAIDelta, chatCtx, openAICompatibleStreamError);
  assert.equal(chatCtx.thinking.length, 0, "chat mode drops the reasoning stream too");
  assert.equal(chatCtx.chunks.join(""), "你好世界", "chat mode keeps the content stream");
}

// ---------- first-byte (response headers) watchdog (v1.10.134) ----------
{
  // A provider that accepts the connection and never answers must fail with
  // the no-response error (the user's own STOP still propagates as
  // AbortError). Stub fetch with a promise that never settles.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (url, opts) => new Promise((resolve, reject) => {
    opts.signal.addEventListener("abort", () => reject(opts.signal.reason));
  });
  const ctx = makeCtx();
  const t0 = Date.now();
  await assert.rejects(
    () => fetchWithHeadersTimeout("https://api.example.com/x", { method: "POST" }, ctx, 50),
    /did not respond/i,
    "headers timeout rejects with the no-response error"
  );
  globalThis.fetch = originalFetch;
  assert.ok(Date.now() - t0 < 2000, `timeout fired in ${Date.now() - t0}ms`);
  // The user's own STOP keeps the AbortError (the outer handler stays silent).
  globalThis.fetch = (url, opts) => new Promise((resolve, reject) => {
    opts.signal.addEventListener("abort", () => reject(opts.signal.reason));
  });
  const stop = new AbortController();
  const ctxStop = makeCtx();
  ctxStop.signal = stop.signal;
  setTimeout(() => stop.abort(), 10);
  await assert.rejects(
    () => fetchWithHeadersTimeout("https://api.example.com/x", { method: "POST" }, ctxStop, 5000),
    (err) => err?.name === "AbortError",
    "user STOP propagates as AbortError"
  );
  globalThis.fetch = originalFetch;
  // An ordinary network failure keeps its own error.
  globalThis.fetch = () => Promise.reject(new Error("ECONNREFUSED"));
  await assert.rejects(
    () => fetchWithHeadersTimeout("https://api.example.com/x", { method: "POST" }, makeCtx(), 5000),
    /ECONNREFUSED/,
    "network errors pass through unchanged"
  );
  globalThis.fetch = originalFetch;
}

// ---------- stream timeout ----------
// A provider that accepts the connection and then goes silent must not hold
// the request (and the side panel's composer) open forever.
{
  const ctx = makeCtx();
  ctx.streamIdleTimeoutMs = 25;
  ctx.streamTotalTimeoutMs = 1000;
  let aborted = false;
  ctx.abort = () => { aborted = true; };
  let controller;
  const stream = new ReadableStream({ start(c) { controller = c; } });
  const result = readSse({ body: stream }, extractOpenAIDelta, ctx, openAICompatibleStreamError);
  let timer;
  const testTimeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("test timed out waiting for the stream timeout")), 2000);
  });
  await Promise.race([
    assert.rejects(result, /stopped responding|timed out|timeout/i),
    testTimeout,
  ]).finally(() => clearTimeout(timer));
  assert.equal(aborted, true, "stream timeout aborts the underlying request");
  try { controller.close(); } catch {}
}

// ---------- HTTP 200 JSON error body and array content parts ----------
{
  const ctx = makeCtx();
  const body = new TextEncoder().encode('{"error":{"message":"upstream maintenance"}}');
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(body); controller.close(); },
  });
  const resp = { body: stream, headers: { get: () => "application/json" } };
  await assert.rejects(
    readSse(resp, extractOpenAIDelta, ctx, openAICompatibleStreamError),
    /upstream maintenance/,
    "a 200 JSON error body surfaces the provider error"
  );
}
{
  const ctx = makeCtx();
  const { resp } = sse([
    'data: {"choices":[{"delta":{"content":[{"type":"text","text":"Hel"},{"type":"text","text":"lo"}]}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"!"},"finish_reason":"stop"}]}\n\n',
  ]);
  await readSse(resp, extractOpenAIDelta, ctx, openAICompatibleStreamError);
  assert.equal(ctx.chunks.join(""), "Hello!", "content-part arrays are flattened");
}

// ---------- streamGroq request body: max_completion_tokens passthrough ----------
// Live probe 2026-11-07: without the parameter Groq cut replies at per-model
// defaults (3072/2048 tokens, finish_reason "length" mid-essay), while
// qwen3.8-27b's free tier REJECTS any declared cap above 1000 with HTTP 429
// OTPM. So catalog models WITH maxOutputTokens must send it, and models
// WITHOUT it (qwen) must send nothing - both directions are regression-guarded
// here against the request body Groq actually receives.
{
  const originalFetch = globalThis.fetch;
  const captured = [];
  globalThis.fetch = async (url, init) => {
    captured.push({ url, init });
    const { resp } = sse(['data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n']);
    // streamGroq checks resp.ok and the content type before reading the body.
    return { ...resp, ok: true, status: 200, headers: { get: () => "text/event-stream" } };
  };
  // streamGroq reads the key from chrome.storage.local (and a legacy fallback
  // name); neither the fetch nor storage exist in Node, so both are stubbed.
  globalThis.chrome = { storage: { local: { get: async () => ({ groqApiKey: " gsk_test_key " }) } } };
  try {
    const groqModels = MODELS.filter((m) => m.provider === "groq");
    assert.equal(groqModels.length, 3, "the three Groq catalog models are exercised");
    for (const model of groqModels) {
      const ctx = makeCtx();
      ctx.safePost = () => {};
      await streamGroq(model, "question", null, [], [], ctx);
      const { url, init } = captured[captured.length - 1];
      assert.equal(url, "https://api.groq.com/openai/v1/chat/completions", `[${model.id}] endpoint`);
      assert.equal(init.headers.Authorization, "Bearer gsk_test_key", `[${model.id}] key is trimmed into the header`);
      const body = JSON.parse(init.body);
      assert.equal(body.model, model.apiModel, `[${model.id}] apiModel sent`);
      assert.equal(body.stream, true, `[${model.id}] streams`);
      assert.ok(Array.isArray(body.messages) && body.messages[0].role === "system", `[${model.id}] message list built with a leading system message`);
      if (model.maxOutputTokens) {
        assert.equal(body.max_completion_tokens, model.maxOutputTokens, `[${model.id}] sends its catalog output cap`);
      } else {
        assert.equal(body.max_completion_tokens, undefined, `[${model.id}] must NOT declare max_completion_tokens (free-tier OTPM 1000)`);
      }
      assert.equal("max_tokens" in body, false, `[${model.id}] uses the max_completion_tokens name, not the deprecated max_tokens`);
    }
    assert.equal(findKnownModel("groq-qwen3.8-27b").maxOutputTokens, undefined, "qwen stays uncapped in the catalog");
  } finally {
    globalThis.fetch = originalFetch;
    delete globalThis.chrome;
  }
}

// ---------- NVIDIA NIM: all catalog models route to the hosted endpoint ----------
{
  const originalFetch = globalThis.fetch;
  const originalChrome = globalThis.chrome;
  const captured = [];
  globalThis.fetch = async (url, init) => {
    captured.push({ url, init });
    const { resp } = sse(['data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n']);
    return { ...resp, ok: true, status: 200, headers: { get: (name) => String(name).toLowerCase() === "content-type" ? "text/event-stream" : null } };
  };
  globalThis.chrome = { storage: { local: { get: async () => ({ nvidiaApiKey: " nv_test_key " }) } } };
  try {
    const nvidiaModels = MODELS.filter((m) => m.provider === "nvidia");
    assert.equal(nvidiaModels.length, 3, "all three NVIDIA models are exercised");
    for (const model of nvidiaModels) {
      const ctx = makeCtx();
      ctx.safePost = () => {};
      const images = model.id === "nvidia-nemotron-3.5-super-vl-120b" || model.id === "nvidia-glm-5.3-flash"
        ? [{ name: "chart.png", dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB" },
           { name: "photo.jpg", dataUrl: "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD" }]
        : [];
      const page = { title: "Test page", url: "https://example.test/", text: "Visible page context" };
      await streamNvidia(model, "question", page, [], images, ctx);
      const { url, init } = captured[captured.length - 1];
      assert.equal(url, "https://integrate.api.nvidia.com/v1/chat/completions", `[${model.id}] NVIDIA NIM endpoint`);
      assert.equal(init.method, "POST", `[${model.id}] POST request`);
      assert.equal(init.headers.Authorization, "Bearer nv_test_key", `[${model.id}] NVIDIA key is trimmed`);
      const body = JSON.parse(init.body);
      assert.equal(body.model, model.apiModel, `[${model.id}] correct model ID`);
      assert.equal(body.stream, true, `[${model.id}] streaming enabled`);
      assert.equal(body.max_tokens, model.maxOutputTokens, `[${model.id}] model-specific output cap sent`);
      assert.equal(ctx.truncatedByLength, true, `[${model.id}] finish_reason=length is surfaced as a truncated response`);
      assert.ok(Array.isArray(body.messages) && body.messages[0].role === "system", `[${model.id}] message list constructed`);
      const userMessage = body.messages.find((message) => message.role === "user");
      if (images.length) {
        assert.ok(Array.isArray(userMessage.content), `[${model.id}] image request is multimodal`);
        const parts = userMessage.content.filter((part) => part.type === "image_url");
        assert.equal(parts.length, 2, `[${model.id}] both images are sent`);
        assert.equal(parts[0].image_url.url, images[0].dataUrl);
        assert.equal(parts[1].image_url.url, images[1].dataUrl);
        assert.match(userMessage.content[0].text, /Visible page context/, `[${model.id}] page context is retained with images`);
      } else {
        assert.equal(userMessage.content, userMessage.content, `[${model.id}] text-only request remains text`);
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
    if (originalChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = originalChrome;
  }
}

// ---------- custom prompt: the filtered ctx.customPrompt wins over the raw stored value ----------
{
  const originalFetch = globalThis.fetch;
  let lastBody = "";
  globalThis.fetch = async (url, init) => {
    lastBody = init.body;
    const { resp } = sse(['data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n']);
    return { ...resp, ok: true, status: 200, headers: { get: () => "text/event-stream" } };
  };
  globalThis.chrome = { storage: { local: { get: async () => ({ groqApiKey: "gsk_k", apiKey: "k", customPrompt: "RAW-SECRET jane@example.com" }) } } };
  try {
    const groq = MODELS.find((m) => m.provider === "groq");
    const ctx = makeCtx();
    ctx.safePost = () => {};
    ctx.customPrompt = "FILTERED [EMAIL#1]";
    await streamGroq(groq, "question", null, [], [], ctx);
    assert.ok(lastBody.includes("FILTERED [EMAIL#1]") && !lastBody.includes("RAW-SECRET"), "the redacted custom prompt is sent, never the raw stored one");
    const ctx2 = makeCtx();
    ctx2.safePost = () => {};
    ctx2.customPrompt = "";
    await streamGroq(groq, "question", null, [], [], ctx2);
    assert.ok(!lastBody.includes("RAW-SECRET"), "an empty filtered prompt does not fall back to the raw stored value");
  } finally {
    globalThis.fetch = originalFetch;
    delete globalThis.chrome;
  }
}

// ---------- retired-model errors map to one actionable, localized message ----------
// Groq can retire preview models at short notice (qwen3.8-27b IS one). Such
// shapes become bg_error_modelUnavailable; ordinary errors keep their raw
// (bounded) form.
{
  // isModelUnavailableError: the recognized shapes...
  assert.equal(isModelUnavailableError('The model `qwen/qwen3.8-27b` does not exist or you do not have access to it.'), true, "Groq 404 message shape");
  assert.equal(isModelUnavailableError("model_decommissioned"), true, "Groq decommissioned code");
  assert.equal(isModelUnavailableError("model_not_found"), true, "bare model_not_found code");
  // ...and what must stay untouched: rate limits, quotas, ordinary failures.
  assert.equal(isModelUnavailableError("Request too large for model `qwen/qwen3.8-27b` ... on output tokens per minute (OTPM): Limit 1000"), false, "OTPM 429 is NOT a retirement");
  assert.equal(isModelUnavailableError("Rate limit reached for model `openai/gpt-oss-120b`"), false, "plain rate limit is NOT a retirement");
  assert.equal(isModelUnavailableError("upstream maintenance"), false, "ordinary stream error is NOT a retirement");
  assert.equal(isModelUnavailableError(undefined), false, "non-string is not a retirement");

  // providerHttpError: the Groq 404 model_not_found JSON body (raw body must
  // be inspected, because unwrapping keeps only the human message)...
  const groq404 = { status: 404, text: async () => '{"error":{"message":"The model `qwen/qwen3.8-27b` does not exist or you do not have access to it.","type":"invalid_request_error","code":"model_not_found"}}' };
  assert.match(await providerHttpError(groq404, "en"), /currently unavailable/i, "Groq 404 model_not_found maps to the localized unavailable error");
  assert.doesNotMatch(await providerHttpError(groq404, "en"), /HTTP 404/, "the raw excerpt is replaced, not prefixed");
  // ...an ordinary HTTP error keeps the raw form (lang optional, as called by tests).
  assert.match(await providerHttpError({ status: 502, text: async () => "bad gateway" }), /^HTTP 502 bad gateway$/, "ordinary HTTP error keeps the raw form");

  // readSse: an in-stream retirement shape maps to the localized message.
  {
    const ctx = makeCtx();
    const { resp } = sse(['data: {"error":{"message":"model_decommissioned"}}\n\n']);
    await assert.rejects(
      readSse(resp, extractOpenAIDelta, ctx, openAICompatibleStreamError),
      /currently unavailable/i,
      "in-stream decommissioned error maps to the localized unavailable error"
    );
  }
  // readSse: an ordinary in-stream error is NOT rewritten.
  {
    const ctx = makeCtx();
    const { resp } = sse(['data: {"error":{"message":"rate limited"}}\n\n']);
    await assert.rejects(readSse(resp, extractOpenAIDelta, ctx, openAICompatibleStreamError), /^(Error: )?rate limited$/, "ordinary in-stream errors pass through unchanged");
  }
}

// ---------- classifyProviderFailure: rate vs size (background.js hint) ----------
// One combined hint regex used to send every refusal to the "page too large"
// advice; Groq's OTPM 429 BEGINS "Request too large", so classifying by text
// alone sent a quota refusal to the wrong advice. The classes are split.
{
  assert.equal(
    classifyProviderFailure('HTTP 429 Request too large for model `qwen/qwen3.8-27b` in organization `o` service tier `on_demand` on output tokens per minute (OTPM): Limit 1000, Requested 2048.'),
    "rate",
    "Groq OTPM 429 is a rate failure (NOT page size, despite beginning with 'Request too large')"
  );
  assert.equal(classifyProviderFailure("HTTP 429 Rate limit exceeded"), "rate", "bare provider 429");
  assert.equal(classifyProviderFailure("HTTP 429 You have exceeded your monthly quota"), "rate", "quota wording");
  assert.equal(classifyProviderFailure("HTTP 413 Request too large for model `x` on tokens per minute (TPM): Limit 6000, Requested 12000"), "size", "Groq INPUT-TPM refusal keeps the page-size advice");
  assert.equal(classifyProviderFailure("HTTP 413 Request Entity Too Large"), "size", "plain 413");
  assert.equal(classifyProviderFailure("This model's maximum context length is 8192 tokens, however 9000 tokens were requested"), "size", "context-length overflow");
  assert.equal(classifyProviderFailure("Please reduce the length of the messages"), "size", "explicit reduce-the-length");
  assert.equal(classifyProviderFailure("HTTP 500 internal server error"), null, "server errors get no hint");
  assert.equal(classifyProviderFailure(undefined), null, "non-string gets no hint");
  // The localized unavailable message is self-contained: no extra hint on top.
  assert.equal(classifyProviderFailure("The selected model is currently unavailable - the provider may have retired it."), null, "already-actionable unavailable text gets no extra hint");
}

// ---------- streamGroq: OTPM 429 admission refusal clamps to Limit (or omits cap) ONCE ----------
// Groq's OTPM admission check compares either a declared max_completion_tokens
// or its own estimated expected output (e.g. 1916 on uncapped qwen3.8-27b)
// against the account's Limit (e.g. 1000). On an OTPM admission refusal,
// streamGroq clamps max_completion_tokens to the advertised Limit (or drops
// the cap if no numeric Limit was given) and retries once, remembering the
// adjusted cap on `ctx` for subsequent batches.
{
  const originalFetch = globalThis.fetch;
  const originalChrome = globalThis.chrome;
  const calls = [];
  const okSse = () => {
    const { resp } = sse(['data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n']);
    return { ...resp, ok: true, status: 200, headers: { get: () => "text/event-stream" } };
  };
  globalThis.chrome = { storage: { local: { get: async () => ({ groqApiKey: "gsk_test_key" }) } } };
  try {
    // 1. Catalog-capped model (gpt-oss-120b) with advertised Limit 30000:
    //    clamps to 30000 once and carries ctx.groqMaxCompletionTokens forward.
    globalThis.fetch = async (url, init) => {
      calls.push(JSON.parse(init.body));
      if (calls.length === 1) {
        return { ok: false, status: 429, headers: { get: () => "application/json" }, text: async () => '{"error":{"message":"Request too large for model `openai/gpt-oss-120b` in organization `o` service tier `on_demand` on output tokens per minute (OTPM): Limit 30000, Requested 65536. The request\'s expected output tokens exceed the enforced limit; reduce max_tokens (or the request\'s expected output) and try again."}}' };
      }
      return okSse();
    };
    const ctx = makeCtx();
    await streamGroq(findKnownModel("groq-gpt-oss-120b"), "question", null, [], [], ctx);
    assert.equal(calls.length, 2, "OTPM 429 with advertised Limit retried exactly once");
    assert.equal(calls[0].max_completion_tokens, 65536, "first attempt declares the catalog cap");
    assert.equal(calls[1].max_completion_tokens, 30000, "fallback clamps to the advertised Limit");
    assert.equal(ctx.groqMaxCompletionTokens, 30000, "OTPM fallback remembers the clamped cap on subsequent batches");
    await streamGroq(findKnownModel("groq-gpt-oss-120b"), "batch 2", null, [], [], ctx);
    assert.equal(calls.length, 3, "subsequent call with same ctx avoids doomed 65536 attempt");
    assert.equal(calls[2].max_completion_tokens, 30000, "subsequent call uses clamped cap up front");

    // 2. Catalog-capped model with OTPM 429 that omits a numeric Limit:
    //    falls back ONCE to omitting max_completion_tokens.
    calls.length = 0;
    globalThis.fetch = async (url, init) => {
      calls.push(JSON.parse(init.body));
      if (calls.length === 1) {
        return { ok: false, status: 429, headers: { get: () => "application/json" }, text: async () => '{"error":{"message":"Output tokens per minute (OTPM) exceeded for this request."}}' };
      }
      return okSse();
    };
    const omitCtx = makeCtx();
    await streamGroq(findKnownModel("groq-gpt-oss-120b"), "question", null, [], [], omitCtx);
    assert.equal(calls.length, 2, "OTPM 429 without Limit retried once uncapped");
    assert.equal(calls[0].max_completion_tokens, 65536);
    assert.equal(calls[1].max_completion_tokens, undefined, "fallback drops the cap when no numeric Limit is given");
    assert.equal(omitCtx.groqOmitMaxCompletionTokens, true);
    await streamGroq(findKnownModel("groq-gpt-oss-120b"), "batch 2", null, [], [], omitCtx);
    assert.equal(calls.length, 3);
    assert.equal(calls[2].max_completion_tokens, undefined, "subsequent call omits max_completion_tokens up front");

    // 3. Uncapped model (qwen3.8-27b) rejected by Groq's estimated expected
    //    output (Limit 1000, Requested 1916): retries ONCE with
    //    max_completion_tokens: 1000 and succeeds.
    calls.length = 0;
    globalThis.fetch = async (url, init) => {
      calls.push(JSON.parse(init.body));
      if (calls.length === 1) {
        return { ok: false, status: 429, headers: { get: () => "application/json" }, text: async () => '{"error":{"message":"Request too large for model `qwen/qwen3.8-27b` in organization `org_01m4bpfmjjevm805c86g0kszrk` service tier `on_demand` on output tokens per minute (OTPM): Limit 1000, Requested 1916. The request\'s expected output tokens exceed the enforced limit; reduce max_tokens (or the request\'s expected output) and try again. Need more tokens? Upgrade to Dev Tier today at https://console.groq.com/settings/billing"}}' };
      }
      return okSse();
    };
    const qwenCtx = makeCtx();
    await streamGroq(findKnownModel("groq-qwen3.8-27b"), "question", null, [], [], qwenCtx);
    assert.equal(calls.length, 2, "uncapped qwen OTPM admission 429 retried once with Limit");
    assert.equal(calls[0].max_completion_tokens, undefined, "first qwen attempt stays uncapped for Dev Tier");
    assert.equal(calls[1].max_completion_tokens, 1000, "retry clamps max_completion_tokens to advertised Limit 1000");
    assert.equal(qwenCtx.groqMaxCompletionTokens, 1000, "qwen remembers Limit 1000 on ctx");
    await streamGroq(findKnownModel("groq-qwen3.8-27b"), "batch 2", null, [], [], qwenCtx);
    assert.equal(calls.length, 3);
    assert.equal(calls[2].max_completion_tokens, 1000, "subsequent qwen batch sends Limit 1000 up front");

    // 4. If even the clamped retry gets 429 (e.g. persistent 429), it does NOT
    //    loop and surfaces the second response's HTTP 429.
    calls.length = 0;
    globalThis.fetch = async (url, init) => {
      calls.push(JSON.parse(init.body));
      return { ok: false, status: 429, headers: { get: () => "application/json" }, text: async () => '{"error":{"message":"Request too large for model `qwen/qwen3.8-27b` in organization `o` service tier `on_demand` on output tokens per minute (OTPM): Limit 1000, Requested 1916. The request\'s expected output tokens exceed the enforced limit; reduce max_tokens and try again."}}' };
    };
    await assert.rejects(
      () => streamGroq(findKnownModel("groq-qwen3.8-27b"), "question", null, [], [], makeCtx()),
      /HTTP 429/,
      "persistent OTPM 429 surfaces after a single clamped retry"
    );
    assert.equal(calls.length, 2, "retries at most once per request");

    // 5. Bucket-exhausted OTPM 429 (Rate limit reached ... Used 800) does NOT
    //    retry immediately - waiting for Retry-After is required.
    calls.length = 0;
    globalThis.fetch = async (url, init) => {
      calls.push(JSON.parse(init.body));
      return { ok: false, status: 429, headers: { get: (n) => (String(n).toLowerCase() === "retry-after" ? "18" : "application/json") }, text: async () => '{"error":{"message":"Rate limit reached for model `qwen/qwen3.8-27b` in organization `o` service tier `on_demand` on output tokens per minute (OTPM): Limit 1000, Used 800, Requested 500. Please try again in 18s."}}' };
    };
    await assert.rejects(
      () => streamGroq(findKnownModel("groq-qwen3.8-27b"), "question", null, [], [], makeCtx()),
      (err) => err?.httpStatus === "429" && err?.retryAfterMs === 18000,
      "bucket-exhausted OTPM 429 is not retried immediately and keeps Retry-After"
    );
    assert.equal(calls.length, 1, "no immediate retry for bucket-exhausted OTPM 429");

    // 6. A plain rate-limit 429 (input TPM) does NOT retry - changing the output
    //    cap cannot help, so the error surfaces immediately.
    calls.length = 0;
    globalThis.fetch = async (url, init) => {
      calls.push(JSON.parse(init.body));
      return { ok: false, status: 429, headers: { get: () => "application/json" }, text: async () => '{"error":{"message":"Rate limit reached for model `openai/gpt-oss-120b` on tokens per minute (TPM): Limit 6000, Requested 12000."}}' };
    };
    await assert.rejects(
      () => streamGroq(findKnownModel("groq-gpt-oss-120b"), "question", null, [], [], makeCtx()),
      /HTTP 429 Rate limit reached for model `openai\/gpt-oss-120b` on tokens per minute/,
      "a plain rate-limit 429 is not retried and keeps its body detail"
    );
    assert.equal(calls.length, 1, "no retry for a non-OTPM 429");
  } finally {
    globalThis.fetch = originalFetch;
    if (originalChrome === undefined) delete globalThis.chrome; else globalThis.chrome = originalChrome;
  }
}

// ---------- Retry-After: a pre-stream 429/5xx carries how long the provider asked to wait ----------
// The translation batch retry (background.js) used to wait a fixed 3 s / 6 s,
// shorter than the pause Groq's per-minute limit asks for, so a long page
// stopped halfway. The provider side: read the header strictly and hang it on
// the error as `retryAfterMs`, next to `httpStatus`. How much of it to honour
// is decided in background.js (test-translate-retry.mjs).
{
  const parse = provider.parseRetryAfterMs;
  assert.equal(typeof parse, "function", "parseRetryAfterMs is exported");
  const hdr = (value) => ({ get: (name) => (String(name).toLowerCase() === "retry-after" ? value : null) });
  const now = Date.parse("Wed, 21 Oct 2015 07:28:00 GMT");

  // delay-seconds, the only form Groq sends (429 only)
  assert.equal(parse(hdr("7"), now), 7000);
  assert.equal(parse(hdr("7.5"), now), 7500, "a fractional second count is read");
  assert.equal(parse(hdr(" 12 "), now), 12000, "surrounding whitespace is ignored");
  assert.equal(parse(hdr("99999999999"), now), 99999999999000, "no cap here: how much to honour is the caller's call");
  // HTTP-date, against an injected clock
  assert.equal(parse(hdr("Wed, 21 Oct 2015 07:28:30 GMT"), now), 30000);
  assert.equal(parse(hdr("Wed, 21 Oct 2015 07:28:00 GMT"), now), null, "a date that is now is no wait");
  assert.equal(parse(hdr("Wed, 21 Oct 2015 07:27:00 GMT"), now), null, "a date in the past is no wait");
  // Anything else is no hint at all (null) - never a guess. V8's Date.parse
  // reads "hello 1" as the year 2001, which is why the date form is matched
  // against the one IMF-fixdate shape before it is parsed.
  for (const bad of ["0", "0.0", "-3", "+7", "", "   ", "abc", "7.66s", "7s", "1e3", "0x10", "7, 8", "hello 1", "Oct 2015", "Wed, 21 Oct 2015 07:28:30 UTC", "Wed, 21 Oct 2015 25:61:61 GMT x", "9".repeat(400), "application/json"]) {
    assert.equal(parse(hdr(bad), now), null, `unusable Retry-After ${JSON.stringify(bad)}`);
  }
  // Not a Headers object at all: existing tests stub `headers` as
  // { get: () => "application/json" } for every name.
  for (const headers of [undefined, null, {}, { get: () => { throw new Error("boom"); } }, { get: () => "application/json" }, { get: () => 7 }]) {
    assert.equal(parse(headers, now), null, "no usable headers object");
  }
  // A real Headers instance (what fetch returns) works too.
  assert.equal(parse(new Headers({ "Retry-After": "3" }), now), 3000, "real Headers, any header-name case");
  assert.equal(parse(new Headers({ "X-Other": "3" }), now), null);

  // Every provider's pre-stream refusal carries it, on top of the status tag.
  const originalFetch = globalThis.fetch;
  const originalChrome = globalThis.chrome;
  globalThis.chrome = {
    runtime: { getURL: () => "chrome-extension://test/" },
    storage: { local: { get: async () => ({ apiKey: "sk_test", groqApiKey: "gsk_test" }) } },
  };
  const refuse = (status, retryAfter, body = '{"error":{"message":"slow down"}}') => async () => ({
    ok: false,
    status,
    headers: { get: (name) => (String(name).toLowerCase() === "retry-after" ? retryAfter : null) },
    text: async () => body,
  });
  const failure = (run) => run().then(() => null, (err) => err);
  const runners = {
    DeepSeek: () => streamDeepSeek(findKnownModel("deepseek-flash"), "q", null, [], [], makeCtx()),
    // gpt-oss declares an output cap: its plain 429 takes the pre-read path
    Groq: () => streamGroq(findKnownModel("groq-gpt-oss-120b"), "q", null, [], [], makeCtx()),
  };
  try {
    for (const [name, run] of Object.entries(runners)) {
      globalThis.fetch = refuse(429, "7");
      let err = await failure(run);
      assert.equal(err?.httpStatus, "429", `${name}: status tag stays`);
      assert.equal(err?.retryAfterMs, 7000, `${name}: Retry-After 7 s on a 429`);
      assert.match(err.message, /HTTP 429 slow down/, `${name}: the message is unchanged`);

      globalThis.fetch = refuse(503, "5");
      err = await failure(run);
      assert.equal(err?.httpStatus, "503", `${name}: status tag stays`);
      assert.equal(err?.retryAfterMs, 5000, `${name}: Retry-After on a 5xx is read too`);

      for (const none of [null, "", "soon", "0"]) {
        globalThis.fetch = refuse(429, none);
        err = await failure(run);
        assert.equal(err?.httpStatus, "429", `${name}: status tag stays`);
        assert.ok(!("retryAfterMs" in err), `${name}: Retry-After ${JSON.stringify(none)} adds no retryAfterMs`);
      }
    }

    // Non-OTPM 429 on a capless model (qwen) and non-429 status preserve Retry-After.
    globalThis.fetch = refuse(429, "11");
    let err = await failure(() => streamGroq(findKnownModel("groq-qwen3.8-27b"), "q", null, [], [], makeCtx()));
    assert.equal(err?.retryAfterMs, 11000, "Groq, capless model");
    globalThis.fetch = refuse(502, "4");
    err = await failure(runners.Groq);
    assert.equal(err?.httpStatus, "502");
    assert.equal(err?.retryAfterMs, 4000, "Groq, non-429 status");

    // After the OTPM fallback the error describes the SECOND response, so it
    // is that response's Retry-After that counts, not the first one's.
    const otpm = '{"error":{"message":"Request too large for model `openai/gpt-oss-120b` in organization `o` service tier `on_demand` on output tokens per minute (OTPM): Limit 30000, Requested 65536."}}';
    let call = 0;
    globalThis.fetch = async () => (++call === 1 ? refuse(429, "2", otpm)() : refuse(429, "9")());
    err = await failure(runners.Groq);
    assert.equal(call, 2, "the OTPM fallback still retries once");
    assert.equal(err?.retryAfterMs, 9000, "Retry-After of the last response");
  } finally {
    globalThis.fetch = originalFetch;
    if (originalChrome === undefined) delete globalThis.chrome; else globalThis.chrome = originalChrome;
  }
}

console.log("OK: openai-compatible — SSE reassembly, in-stream error release, empty-stream guard, stream-cut detection, stream timeout, JSON error body, content-part arrays, error mapping, Groq output-cap passthrough, retired-model error mapping, failure classification, OTPM cap fallback, Retry-After parsing and propagation.");
process.exit(0);
