// providers/openai-compatible.js
//
// The two OpenAI-Chat-Completions-compatible providers (DeepSeek, Groq):
// request construction, the shared SSE reader, and error mapping. Moved
// verbatim from background.js; the request lifecycle
// (port, abort, keep-alive, retry policy) stays in background.js and hands
// each provider a `ctx` ({ port, requestId, signal, lang, translateMode,
// lineTranslator, ... }).

import { t } from "../i18n.js";
import { buildMessages } from "./messages.js";

// Builds the message for a failed provider response. The raw body can be a
// large HTML error page (gateway errors), which used to be dumped whole into
// the chat; keep only a bounded excerpt. JSON bodies (all three providers'
// error format) are unwrapped to their human-readable message so the user
// sees "You have uploaded an unsupported image…" instead of the raw JSON.
// Reads at most ~maxChars characters of an error body. Gateway error pages can
// be megabytes of HTML; the message below is capped at 500 characters anyway,
// so an unbounded resp.text() just buffered the whole page for nothing. Falls
// back to resp.text() for the synthetic responses the unit tests pass (no body
// stream).
export async function readBoundedText(resp, maxChars = 4000) {
  const limit = Number.isSafeInteger(maxChars) && maxChars >= 0 ? maxChars : 4000;
  const reader = resp.body?.getReader?.();
  if (!reader) return (await resp.text()).slice(0, limit);
  const decoder = new TextDecoder();
  let out = "";
  let reachedLimit = limit === 0;
  try {
    while (!reachedLimit) {
      const { done, value } = await reader.read();
      if (done) {
        const tail = decoder.decode();
        const remaining = limit - out.length;
        let part = tail.slice(0, remaining);
        if (part.length && /[\uD800-\uDBFF]/.test(part.at(-1))) part = part.slice(0, -1);
        out += part;
        break;
      }
      const decoded = decoder.decode(value, { stream: true });
      const remaining = limit - out.length;
      if (decoded.length > remaining) {
        let part = decoded.slice(0, remaining);
        // Do not leave an unmatched UTF-16 high surrogate at the boundary.
        if (part.length && /[\uD800-\uDBFF]/.test(part.at(-1))) part = part.slice(0, -1);
        out += part;
        reachedLimit = true;
      } else {
        out += decoded;
        reachedLimit = out.length >= limit;
      }
    }
  } finally {
    if (reachedLimit) {
      try { await reader.cancel(); } catch {}
    }
    try { reader.releaseLock(); } catch {}
  }
  return out;
}

// `preReadText`: a body already read (bounded) by the caller - the OTPM
// fallback reads the 429 body to decide whether to retry, and a consumed body
// cannot be read again (the retry-less path would otherwise lose the error
// detail and degrade to the bare status).
// Builds the error thrown for a pre-stream non-2xx response, tagged with its
// HTTP status. The tag is load-bearing: the translation batch retry gate
// (retryableHttpStatus in background.js) retries ONLY these pre-stream
// refusals - they are thrown before readSse() has pushed a single line to the
// LineTranslator, so a retry cannot duplicate or garble already-translated
// lines. Matching the structured tag - not the message text - is deliberate:
// a mid-stream provider error chunk can carry the very same "HTTP 429 ..."
// text (openAICompatibleStreamError passes provider text through verbatim),
// and retrying that would feed the failed attempt's leftover translator state
// into the retry (round-17 review #1).
//
// When the provider also said how long to wait (Retry-After, see
// parseRetryAfterMs), the error carries it in `retryAfterMs` so the batch
// retry can sit out what was asked instead of a fixed 3 s / 6 s.
function preStreamHttpError(message, status, headers = null) {
  const err = new Error(message);
  err.httpStatus = String(status);
  const wait = parseRetryAfterMs(headers);
  if (wait !== null) err.retryAfterMs = wait;
  return err;
}

// The Retry-After header of a refused request (RFC 9110 section 10.2.3): a
// whole number of seconds, or an HTTP-date. Returns the wait in milliseconds,
// or null when there is no usable hint (absent, zero, in the past, malformed).
// Groq sends it in seconds on HTTP 429 only. Its x-ratelimit-reset-requests
// header is the DAILY request quota (can be hours away), so it is deliberately
// not read: it would turn a one-minute pause into a stalled translation.
//
// The value decides how long a translation sleeps, so only a plain number of
// seconds and the current HTTP-date shape are accepted. A loose Date.parse() is
// not enough: V8 reads junk such as "hello 1" as the year 2001, so the date
// form must first match the one IMF-fixdate shape ("Wed, 21 Oct 2015 07:28:00
// GMT"). The two obsolete date shapes are not read: nobody sends them in this
// header, and ignoring one only means the plain backoff applies. Whatever the
// number is, deciding how much of it to honour is the caller's job
// (background.js).
const IMF_FIXDATE_RE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;

export function parseRetryAfterMs(headers, now = Date.now()) {
  let raw;
  try {
    raw = headers?.get?.("retry-after");
  } catch {
    return null;
  }
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  let ms = NaN;
  if (/^\d+(?:\.\d+)?$/.test(value)) ms = Number(value) * 1000;
  else if (IMF_FIXDATE_RE.test(value)) ms = Date.parse(value) - now;
  return Number.isFinite(ms) && ms > 0 ? Math.ceil(ms) : null;
}

// How much of the quota is left, for a provider that reports its own quota
// counters. A 429 may carry `X-RateLimit-Limit` (requests allowed in the
// binding window), `X-RateLimit-Remaining` and `X-RateLimit-Reset` (the
// window's end, in milliseconds since the Unix epoch). Without them the panel
// showed only "HTTP 429 Provider returned error", which does not say whether
// waiting a minute or a day helps. Both clauses are omitted when their headers
// are absent, so a provider that sends none is unaffected.
function rateLimitDetail(headers, lang, now = Date.now()) {
  const read = (name) => {
    try {
      const raw = headers?.get?.(name);
      return typeof raw === "string" && raw.trim() ? raw.trim() : null;
    } catch {
      return null; // a stubbed or unusual Headers object must not break the error
    }
  };
  const clauses = [];
  const limit = read("x-ratelimit-limit");
  const remaining = read("x-ratelimit-remaining");
  const numeric = (v) => v !== null && /^\d+$/.test(v);
  // Both counters describe the same window, so one without the other is not
  // shown ("0 of ? requests" would read like a bug).
  if (numeric(limit) && numeric(remaining)) {
    clauses.push(t(lang, "bg_error_rateLimitQuota_template", { remaining, limit }));
  }
  const resetRaw = read("x-ratelimit-reset");
  if (numeric(resetRaw)) {
    const resetMs = Number(resetRaw);
    // Reject a value that is not a plausible upcoming window end: a bare
    // seconds count, a stale timestamp or junk would only mislead.
    if (Number.isFinite(resetMs) && resetMs > now && resetMs <= now + 7 * 24 * 60 * 60 * 1000) {
      clauses.push(t(lang, "bg_error_rateLimitReset_template", { time: formatResetTime(resetMs, lang, now) }));
    }
  }
  return clauses.join(" ");
}

const RESET_LOCALE = { en: "en-US", "zh-CN": "zh-CN", "zh-TW": "zh-TW", fr: "fr-FR", ja: "ja-JP", es: "es-ES" };

// The reset instant in the reader's own clock; the date is added when the
// window ends on another day (a daily quota), because "00:00" alone reads like
// a minute from now.
function formatResetTime(ms, lang, now) {
  const date = new Date(ms);
  const sameDay = date.toDateString() === new Date(now).toDateString();
  const options = sameDay
    ? { hour: "2-digit", minute: "2-digit" }
    : { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" };
  try {
    return new Intl.DateTimeFormat(RESET_LOCALE[lang] || "en-US", options).format(date);
  } catch {
    return `${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")} UTC`;
  }
}

async function providerHttpError(resp, lang, preReadText = null) {
  let body = "";
  try {
    body = (preReadText ?? (await readBoundedText(resp))).replace(/\s+/g, " ").trim();
  } catch {
    // Unreadable body: the status code alone is still useful.
  }
  let message = body;
  if (body.startsWith("{")) {
    try {
      const json = JSON.parse(body);
      const error = json?.error;
      message = typeof error === "string" ? error : String(error?.message || json?.message || body);
    } catch {
      // Not valid JSON after all: fall through to the raw excerpt.
    }
  }
  const detail = resp.status === 429 ? rateLimitDetail(resp.headers, lang) : "";
  const withDetail = (text) => (detail ? `${text} ${detail}` : text);
  // Retired-model responses use one actionable, localized message.
  if (isModelUnavailableError(body)) return withDetail(t(lang, "bg_error_modelUnavailable"));
  return withDetail(`HTTP ${resp.status}${message ? ` ${message.slice(0, 500)}${message.length > 500 ? "…" : ""}` : ""}`);
}

// Recognizes every provider shape that means "this model is gone or has no
// active route": Groq's 404 `model_not_found` / `model_decommissioned` codes
// ("The model `x` does not exist or you do not have access to it.").
// Deliberately NOT matched: rate-limit and quota errors (429 OTPM, TPM/TPD) -
// those have their own, size-related guidance in background.js.
const MODEL_UNAVAILABLE_RE = /\bmodel_not_found\b|\bmodel_decommissioned\b|\bdoes not exist\b|\bno longer (?:exists?|available|supported)\b|\bhas been (?:decommissioned|retired)\b/i;

export function isModelUnavailableError(text) {
  return typeof text === "string" && MODEL_UNAVAILABLE_RE.test(text);
}

// ---------------------------------------------------------------------------
// Error-text classification for background.js's catch-all advice (F4). One
// combined regex used to send EVERY refusal to the "page too large" hint, but
// Groq's output-token admission limit sends HTTP 429 with a body that BEGINS
// "Request too large ... on output tokens per minute (OTPM)" - shrinking the
// page cannot help there, the model's per-minute OUTPUT budget is the binding
// constraint. Three classes:
//   "rate" - the provider's budget: bare HTTP 429, "rate limit", quotas, and
//            OUTPUT-token limits (OTPM).
//   "size" - the request itself: HTTP 413, context-window overflow, INPUT
//            tokens-per-minute refusals (a long page inflates the input),
//            explicit "reduce the length".
//    null  - anything else (no hint).
const PROVIDER_OUTPUT_RATE_RE = /\boutput tokens? per (?:minute|day)\b|\bOTPM\b|\bOTPD\b/i;
const PROVIDER_RATE_RE = /^HTTP 429\b|\brate.?limit\b|\bquota\b|\btokens? per day\b|\bTPD\b|resource_exhausted/i;
const PROVIDER_SIZE_RE = /^HTTP 413\b|\btoo large\b|context.?length|maximum context|context window|reduce the length|tokens? per minute|\bTPM\b/i;

export function classifyProviderFailure(errorText) {
  if (typeof errorText !== "string") return null;
  // OUTPUT-rate first: the OTPM message also matches the size patterns
  // ("Request too large", "tokens per minute").
  if (PROVIDER_OUTPUT_RATE_RE.test(errorText) || PROVIDER_RATE_RE.test(errorText)) return "rate";
  if (PROVIDER_SIZE_RE.test(errorText)) return "size";
  return null;
}

// First-byte watchdog: the stream idle/total timers only start once the
// response HEADERS have arrived - a provider (or middlebox) that accepts
// the connection and then never answers used to hang fetch() forever,
// keeping the connection and the service-worker keep-alive alive until
// the user clicked Clear. The user's own STOP still propagates as
// AbortError; the timeout surfaces as a plain, reported error.
//
// ONE AbortController covers the whole request lifecycle - headers AND body.
// Only the first-byte TIMER is torn down when the headers arrive; the link from
// ctx.signal (the user's STOP) to this controller is deliberately kept, so a
// STOP that lands mid-stream still aborts the underlying fetch and its body
// stream. (The link used to be removed in a `finally` as soon as fetch()
// resolved, i.e. at the response headers, so STOP could no longer reach the
// body: the provider kept streaming to completion, burning tokens/quota and
// holding the connection and keep-alive until the stream ended.) The link is
// only dropped when the request fails before a response exists; otherwise it
// lives as long as ctx.signal, which is per request.
export const FIRST_BYTE_TIMEOUT_MS = 60 * 1000;

export async function fetchWithHeadersTimeout(url, init, ctx, timeoutMs = FIRST_BYTE_TIMEOUT_MS) {
  const controller = new AbortController();
  const stop = ctx.signal;
  let onStop = null;
  if (stop) {
    if (stop.aborted) throw new DOMException("Aborted", "AbortError");
    onStop = () => controller.abort(stop.reason);
    stop.addEventListener("abort", onStop, { once: true });
  }
  const timer = setTimeout(() => controller.abort(new DOMException("headers timeout", "TimeoutError")), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    // No response exists, so there is no body left to stop: drop the link.
    if (onStop) stop.removeEventListener("abort", onStop);
    if (stop?.aborted) throw err; // deliberate STOP: keep the AbortError
    if (err?.name === "TimeoutError") {
      throw new Error(t(ctx.lang, "bg_error_noResponse", { seconds: String(Math.round(timeoutMs / 1000)) }));
    }
    throw err; // ordinary network failure (DNS, refused, TLS ...)
  } finally {
    // Only the first-byte timer ends here - NOT the link to ctx.signal (above).
    clearTimeout(timer);
  }
}

// The custom prompt for this request. background.js hands over the version that
// went through the privacy filter (ctx.customPrompt); the stored value is only
// the fallback for callers that build a ctx without one (unit tests).
function customPromptFor(ctx, stored) {
  return ctx.customPrompt !== undefined ? ctx.customPrompt : stored.customPrompt;
}

async function streamDeepSeek(model, question, pageContext, history, images, ctx) {
  const stored = await chrome.storage.local.get(["apiKey", "customPrompt"]);
  // Trim: a key imported from a settings file may carry a trailing newline,
  // which is an illegal character in an HTTP header value.
  const apiKey = String(stored.apiKey || "").trim();
  const customPrompt = customPromptFor(ctx, stored);
  if (!apiKey) throw new Error(t(ctx.lang, "bg_error_apiKeyMissing_template", { provider: "DeepSeek" }));

  // `deepseek-flash` (DeepSeek-V4.1-Flash) accepts image input directly, so
  // the same `apiModel` is used for both text and image requests - there is
  // no separate vision model to swap in (the old deepseek-v4-*-vision-exp
  // endpoint is retired). See the `deepseek-flash` note in models.js.
  const resp = await fetchWithHeadersTimeout("https://api.deepseek.com/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: model.apiModel,
      messages: buildMessages(question, pageContext, history, customPrompt, images, ctx.lang, ctx.translateMode, { boundaryId: ctx.boundaryId, attachments: ctx.attachments, translationSource: ctx.translationSource, translationSections: ctx.translationSections }),
      stream: true,
      ...(model.thinking ? { thinking: { type: model.thinking } } : {}),
      ...(model.reasoningEffort ? { reasoning_effort: model.reasoningEffort } : {}),
    }),
  }, ctx);
  if (!resp.ok) throw preStreamHttpError(await providerHttpError(resp, ctx.lang), resp.status, resp.headers);

  await readSse(resp, extractOpenAIDelta, ctx, openAICompatibleStreamError);
}

// Groq OTPM admission refusals begin "Request too large ... on output tokens
// per minute (OTPM): Limit <N>, Requested <M>. The request's expected output
// tokens exceed the enforced limit; reduce max_tokens...". By contrast, a
// sliding-window bucket exhaustion ("Rate limit reached ... Used <U>") is a
// transient quota wait handled via Retry-After, not a per-request cap mismatch.
const OTPM_ADMISSION_RE = /\bRequest too large\b|\bexpected output tokens exceed\b|\breduce max_tokens\b/i;
const OTPM_BUCKET_EXHAUSTED_RE = /\bRate limit reached\b|\bUsed\s+[\d,]+\b/i;

function parsePositiveIntMatch(text, re) {
  const m = text.match(re);
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ""));
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

// Decides whether a Groq 429 OTPM admission refusal can be retried once with a
// lower (or omitted) `max_completion_tokens`. Remembers the adjusted cap on
// `ctx` so later batches of a multi-batch translation send it up front.
function groqOtpmFallbackBody(preRead, body, ctx) {
  if (!PROVIDER_OUTPUT_RATE_RE.test(preRead)) return null;
  if (OTPM_BUCKET_EXHAUSTED_RE.test(preRead)) return null;
  if (!OTPM_ADMISSION_RE.test(preRead) && !body.max_completion_tokens) return null;

  const limit = parsePositiveIntMatch(preRead, /\bLimit\s+([\d,]+)\b/i);
  const requested = parsePositiveIntMatch(preRead, /\bRequested\s+([\d,]+)\b/i);

  if (limit !== null) {
    const current = body.max_completion_tokens;
    const canClamp = current ? limit < current : (requested === null || limit < requested);
    if (canClamp) {
      ctx.groqMaxCompletionTokens = limit;
      delete ctx.groqOmitMaxCompletionTokens;
      return { ...body, max_completion_tokens: limit };
    }
    // Already at or below the advertised Limit: do not widen back to uncapped.
    return null;
  }

  if (body.max_completion_tokens) {
    ctx.groqOmitMaxCompletionTokens = true;
    delete ctx.groqMaxCompletionTokens;
    const uncapped = { ...body };
    delete uncapped.max_completion_tokens;
    return uncapped;
  }
  return null;
}

// Groq OpenAI-compatible Chat Completions API.
async function streamGroq(model, question, pageContext, history, images, ctx) {
  // Read the current Groq key directly from extension storage. The legacy
  // groqKey fallback keeps keys saved by an intermediate build usable after
  // the provider was standardized on the groqApiKey storage name.
  const stored = await chrome.storage.local.get(["groqApiKey", "groqKey", "customPrompt"]);
  const groqApiKey = String(stored.groqApiKey || stored.groqKey || "").trim();
  const customPrompt = customPromptFor(ctx, stored) || "";
  if (!groqApiKey) throw new Error(t(ctx.lang, "bg_error_apiKeyMissing_template", { provider: "Groq" }));

  const maxCompletionTokens = ctx.groqOmitMaxCompletionTokens
    ? undefined
    : (ctx.groqMaxCompletionTokens ?? model.maxOutputTokens);
  const body = {
    model: model.apiModel,
    messages: buildMessages(question, pageContext, history, customPrompt, images, ctx.lang, ctx.translateMode, { boundaryId: ctx.boundaryId, attachments: ctx.attachments, translationSource: ctx.translationSource, translationSections: ctx.translationSections }),
    stream: true,
    // Catalog-level output cap (see maxOutputTokens in models.js): without
    // it Groq stops the reply at its small per-model default (probed live
    // 2026-11-07: 2048-3072 tokens, finish_reason "length" mid-essay).
    // Models without the field (qwen3.8-27b) send nothing initially so Dev
    // Tier stays uncapped, and fall back to the advertised OTPM Limit below
    // if the account's free-tier admission check rejects the request.
    ...(maxCompletionTokens ? { max_completion_tokens: maxCompletionTokens } : {}),
  };
  const init = {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${groqApiKey}`,
    },
  };
  let resp = await fetchWithHeadersTimeout("https://api.groq.com/openai/v1/chat/completions", { ...init, body: JSON.stringify(body) }, ctx);
  // Groq's OTPM admission check compares either our declared
  // `max_completion_tokens` (e.g. 65536 on GPT-OSS) or its own estimated
  // expected output (e.g. 1916 on uncapped qwen3.8-27b) against the
  // account's per-minute output limit (`Limit 1000`). Fall back ONCE by
  // clamping `max_completion_tokens` to the advertised Limit (or omitting it
  // if no numeric Limit was given); the reply may then stop at that cap
  // (finish_reason "length", surfaced as usual), which still beats refusing
  // outright. Remember the adjusted cap on `ctx` so later batches of a
  // multi-batch translation use it up front without wasting a 429.
  if (!resp.ok && resp.status === 429) {
    const preRead = await readBoundedText(resp).catch(() => "");
    const fallbackBody = groqOtpmFallbackBody(preRead, body, ctx);
    if (fallbackBody) {
      resp = await fetchWithHeadersTimeout("https://api.groq.com/openai/v1/chat/completions", { ...init, body: JSON.stringify(fallbackBody) }, ctx);
    } else {
      // A non-OTPM or unrecoverable 429: no retry. The body was already
      // consumed for the check, so hand it to the error builder instead of
      // re-reading.
      throw preStreamHttpError(await providerHttpError(resp, ctx.lang, preRead), resp.status, resp.headers);
    }
  }
  if (!resp.ok) throw preStreamHttpError(await providerHttpError(resp, ctx.lang), resp.status, resp.headers);

  await readSse(resp, extractOpenAIDelta, ctx, openAICompatibleStreamError);
}

// NVIDIA NIM hosted API (OpenAI-compatible Chat Completions).
async function streamNvidia(model, question, pageContext, history, images, ctx) {
  const stored = await chrome.storage.local.get(["nvidiaApiKey", "customPrompt"]);
  const apiKey = String(stored.nvidiaApiKey || "").trim();
  const customPrompt = customPromptFor(ctx, stored) || "";
  if (!apiKey) throw new Error(t(ctx.lang, "bg_error_apiKeyMissing_template", { provider: "NVIDIA NIM" }));

  const body = {
    model: model.apiModel,
    messages: buildMessages(question, pageContext, history, customPrompt, images, ctx.lang, ctx.translateMode, { boundaryId: ctx.boundaryId, attachments: ctx.attachments, translationSource: ctx.translationSource, translationSections: ctx.translationSections }),
    stream: true,
    max_tokens: model.maxOutputTokens || 8192,
  };
  const resp = await fetchWithHeadersTimeout("https://integrate.api.nvidia.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  }, ctx);
  if (!resp.ok) throw preStreamHttpError(await providerHttpError(resp, ctx.lang), resp.status, resp.headers);
  await readSse(resp, extractOpenAIDelta, ctx, openAICompatibleStreamError);
}

// Z.AI GLM Coding Plan endpoint (OpenAI-compatible Chat Completions).
// This endpoint consumes the user's Coding Plan quota; it is not the metered
// standard API endpoint at /api/paas/v4.
async function streamZai(model, question, pageContext, history, images, ctx) {
  const stored = await chrome.storage.local.get(["zaiApiKey", "customPrompt"]);
  const apiKey = String(stored.zaiApiKey || "").trim();
  const customPrompt = customPromptFor(ctx, stored) || "";
  if (!apiKey) throw new Error(t(ctx.lang, "bg_error_apiKeyMissing_template", { provider: "Z.AI Coding Plan" }));

  const body = {
    model: model.apiModel,
    messages: buildMessages(question, pageContext, history, customPrompt, images, ctx.lang, ctx.translateMode, { boundaryId: ctx.boundaryId, attachments: ctx.attachments, translationSource: ctx.translationSource, translationSections: ctx.translationSections }),
    stream: true,
  };
  const resp = await fetchWithHeadersTimeout("https://api.z.ai/api/coding/paas/v4/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  }, ctx);
  if (!resp.ok) throw preStreamHttpError(await providerHttpError(resp, ctx.lang), resp.status, resp.headers);
  await readSse(resp, extractOpenAIDelta, ctx, openAICompatibleStreamError);
}

// Extracts content and optional reasoning/thinking deltas from an OpenAI-compatible chunk.
export function extractOpenAIDelta(json) {
  const choice = json?.choices?.[0];
  const delta = choice?.delta;
  const content = delta?.content ?? "";
  const reasoning = delta?.reasoning_content ?? delta?.reasoning ?? "";
  return { content, reasoning };
}

// Shared SSE reader: DeepSeek and Groq both send
// "data: {...}\n\n"
// lines (any named "event:" line is ignored since this reader only inspects
// lines starting with "data:"); `extractDelta` picks the text out of each
// parsed chunk. `ctx` (added alongside the STOP/abort
// mechanism) carries the port to post CHUNKs to and the requestId to tag
// them with, so sidepanel.js can tell a chunk belonging to a since-aborted
// request apart from the current one if any are still in flight when a STOP
// lands (see stopActiveRequest() in sidepanel.js).
//
// STOP handling is explicit and does not rely on the fetch plumbing alone:
// this reader listens to ctx.signal and cancels the stream the moment it
// aborts (releasing the connection), and it re-checks ctx.signal after every
// read() and for every line. A cancelled reader resolves a pending read() as
// `done` rather than rejecting, so without the explicit check an aborted stream
// would look like a clean (or cut) end instead of an AbortError.
// A stream that stops producing bytes must not hold the request (and the side
// panel's composer) open forever. The idle timer resets on every chunk; the
// total deadline bounds a provider that keeps dribbling bytes but never ends.
const STREAM_IDLE_TIMEOUT_MS = 90 * 1000;
const STREAM_TOTAL_TIMEOUT_MS = 15 * 60 * 1000;

// Per-request resource limits. Content size counts user-visible text rather
// than provider metadata; reasoning size counts the thinking text that is read
// and dropped; line size bounds one SSE event before JSON.parse.
//
// STREAM_MAX_BYTES counts the complete upstream response INCLUDING the SSE
// framing, and is only the BACKSTOP behind those character limits (a stream of
// events that carry neither content nor reasoning, which no other limit sees).
// It must not be the limit that real replies run into: a provider wraps EVERY
// streamed token in its own envelope (id, model, fingerprint, ... - about
// 250-320 bytes for the DeepSeek and Groq chunk shapes), so the old
// 4 MiB cap held only ~13-17k tokens of reasoning AND answer together - a
// fifth to a quarter of the 65,536 output tokens the catalog itself asks Groq's
// GPT-OSS models for - and cut off long answers and reasoning-heavy replies (a model
// that thought for 16k tokens before a 3k-token answer was rejected with
// nothing shown). 64 MiB holds the catalog's largest request about three
// times over; the total timeout still bounds a runaway stream in time.
export const STREAM_MAX_BYTES = 64 * 1024 * 1024;
export const STREAM_MAX_CONTENT_CHARS = 1_000_000;
export const STREAM_MAX_REASONING_CHARS = 1_000_000;
export const STREAM_MAX_SSE_LINE_CHARS = 256 * 1024;
// A 200 response labelled application/json is buffered whole, only to find a
// gateway's error message in it. Real error bodies are a few hundred bytes;
// without a bound the buffer could grow to STREAM_MAX_BYTES.
const STREAM_MAX_JSON_BODY_CHARS = 1024 * 1024;

function streamLimitError(lang, limit) {
  return new Error(t(lang, "bg_error_streamTooLarge", { limit: String(limit) }));
}

// The model kept thinking past the reasoning limit. Its own message: unlike the
// visible-text limit it must not promise a partial reply (there may be none).
function reasoningLimitError(lang, chars) {
  return new Error(t(lang, "bg_error_reasoningTooLarge", { limit: `${Number(chars).toLocaleString()} characters` }));
}

async function readSse(resp, extractDelta, ctx, extractError = null) {
  const reader = resp.body.getReader();
  const signal = ctx.signal;
  const abortError = () => new DOMException("Aborted", "AbortError");
  // The user's STOP: no further chunk may be processed or emitted.
  const throwIfStopped = () => {
    if (signal?.aborted) throw abortError();
  };
  if (signal?.aborted) {
    reader.cancel().catch(() => {});
    throw abortError();
  }
  const decoder = new TextDecoder();
  const isJsonResponse = /application\/json/i.test(resp.headers?.get?.("content-type") || "");
  let jsonText = isJsonResponse ? "" : null;
  let buffer = "";
  let emitted = false;
  let receivedBytes = 0;
  let contentChars = 0;
  let reasoningChars = 0;
  // Buffers the body of a JSON-labelled response up to maxJsonChars (see
  // STREAM_MAX_JSON_BODY_CHARS); anything beyond is not needed for an error.
  const keepJson = (text) => {
    if (jsonText === null || jsonText.length >= maxJsonChars) return;
    const room = maxJsonChars - jsonText.length;
    jsonText += text.length > room ? text.slice(0, room) : text;
  };
  const maxBytes = Number.isSafeInteger(ctx.streamMaxBytes) && ctx.streamMaxBytes > 0
    ? ctx.streamMaxBytes : STREAM_MAX_BYTES;
  const maxContentChars = Number.isSafeInteger(ctx.streamMaxContentChars) && ctx.streamMaxContentChars > 0
    ? ctx.streamMaxContentChars : STREAM_MAX_CONTENT_CHARS;
  const maxReasoningChars = Number.isSafeInteger(ctx.streamMaxReasoningChars) && ctx.streamMaxReasoningChars > 0
    ? ctx.streamMaxReasoningChars : STREAM_MAX_REASONING_CHARS;
  const maxSseLineChars = Number.isSafeInteger(ctx.streamMaxSseLineChars) && ctx.streamMaxSseLineChars > 0
    ? ctx.streamMaxSseLineChars : STREAM_MAX_SSE_LINE_CHARS;
  const maxJsonChars = Number.isSafeInteger(ctx.streamMaxJsonChars) && ctx.streamMaxJsonChars > 0
    ? ctx.streamMaxJsonChars : STREAM_MAX_JSON_BODY_CHARS;
  // A well-formed OpenAI-compatible stream always ends with an explicit
  // terminal event: the "data: [DONE]" marker and/or a chunk carrying
  // finish_reason. A network failure mid-stream (connection reset, offline)
  // can surface to the reader as a CLEAN EOF instead of a read() rejection -
  // without this flag such a cut stream was completed as if the model had
  // finished, silently presenting a truncated answer as complete (caught by
  // a real-browser E2E: offline mid-stream left no error at all).
  let sawTerminal = false;
  const idleMs = Number.isFinite(ctx.streamIdleTimeoutMs) && ctx.streamIdleTimeoutMs > 0
    ? ctx.streamIdleTimeoutMs
    : STREAM_IDLE_TIMEOUT_MS;
  const totalMs = Number.isFinite(ctx.streamTotalTimeoutMs) && ctx.streamTotalTimeoutMs > 0
    ? ctx.streamTotalTimeoutMs
    : STREAM_TOTAL_TIMEOUT_MS;
  let timedOut = false;
  let idleTimer = null;
  let totalTimer = null;
  const timeoutError = () => new Error(t(ctx.lang, "bg_error_streamTimeout"));
  const abortForTimeout = () => {
    if (timedOut) return;
    timedOut = true;
    // Cancel the reader first: a custom stream may not react to ctx.signal.
    try { reader.cancel().catch(() => {}); } catch {}
    try { ctx.abort?.(); } catch {}
  };
  const armIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(abortForTimeout, idleMs);
  };
  totalTimer = setTimeout(abortForTimeout, totalMs);
  armIdleTimer();

  // Handles one complete SSE line; throws on a provider-reported error.
  const handleLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return;
    const data = trimmed.slice(5).trim();
    if (!data) return;
    if (data === "[DONE]") {
      sawTerminal = true;
      return;
    }
    let json;
    try {
      json = JSON.parse(data);
    } catch {
      return;
    }
    const streamError = extractError?.(json);
    if (streamError) {
      throw new Error(isModelUnavailableError(streamError) ? t(ctx.lang, "bg_error_modelUnavailable") : streamError);
    }
    // finish_reason "length" = the reply hit the output-token limit and was cut
    // off by the server. Without this the answer just stops mid-sentence.
    if (json?.choices?.[0]?.finish_reason === "length") ctx.truncatedByLength = true;
    // Any finish_reason (stop/length/content_filter/…) is itself an explicit
    // termination by the provider, even if the trailing [DONE] marker were
    // missing.
    if (json?.choices?.[0]?.finish_reason) sawTerminal = true;
    const delta = extractDelta(json);
    const rawContent = typeof delta === "string" ? delta : (delta?.content ?? "");
    // OpenAI-compatible providers normally return a string. Some return a
    // content-part array; flatten it rather than passing an array to the panel
    // (which would stringify it).
    const content = Array.isArray(rawContent)
      ? rawContent.map((part) => (typeof part === "string" ? part : part?.text || "")).join("")
      : (typeof rawContent === "string" ? rawContent : "");
    // Only the final result is ever displayed: the model's reasoning stream is
    // dropped for EVERY request (translations since v1.10.118, everything else
    // since v1.10.126) - the conversation box shows no "Thought process" block.
    // A stream that produced reasoning but no content therefore counts as an
    // empty completion and fails below, exactly like the translation behavior.
    if (content) {
      const remaining = maxContentChars - contentChars;
      if (content.length > remaining) {
        // Preserve the allowed prefix, but do not accept text beyond the cap.
        let prefix = remaining > 0 ? content.slice(0, remaining) : "";
        if (prefix.length && /[\uD800-\uDBFF]$/.test(prefix)) prefix = prefix.slice(0, -1);
        if (prefix) {
          emitted = true;
          contentChars += prefix.length;
          if (ctx.lineTranslator) ctx.lineTranslator.push(prefix);
          else ctx.sendChunk(prefix);
        }
        throw streamLimitError(ctx.lang, `${Number(maxContentChars).toLocaleString()} characters`);
      }
      contentChars += content.length;
      emitted = true;
      if (ctx.lineTranslator) ctx.lineTranslator.push(content);
      else ctx.sendChunk(content);
    }
    // The reasoning text is dropped, but a model that never stops thinking
    // must still end: count it against its own limit (after the content of the
    // same event, so no visible text is lost to it).
    const reasoning = delta && typeof delta === "object" ? delta.reasoning : "";
    if (typeof reasoning === "string" && reasoning) {
      reasoningChars += reasoning.length;
      if (reasoningChars > maxReasoningChars) throw reasoningLimitError(ctx.lang, maxReasoningChars);
    }
  };

  // STOP: cancel the stream right away so the connection to the provider is
  // released instead of being drained to the end. The checks below turn the
  // resulting `done` (or a rejected read) into an AbortError.
  const onAbort = () => {
    try { reader.cancel(signal.reason).catch(() => {}); } catch {}
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  // A provider-reported error thrown by handleLine below (or a transport
  // failure in read()) must release the response body: the reader keeps the
  // connection to the provider open until the service worker is recycled
  // otherwise. After an abort or a failed read() the stream is already
  // cancelled/errored, which makes this cancel() a harmless no-op.
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (timedOut) throw timeoutError();
      throwIfStopped();
      if (done) break;
      armIdleTimer();
      receivedBytes += value?.byteLength || 0;
      if (receivedBytes > maxBytes) throw streamLimitError(ctx.lang, `${(maxBytes / (1024 * 1024)).toFixed(1)} MiB`);
      const decoded = decoder.decode(value, { stream: true });
      keepJson(decoded);
      const lines = (buffer + decoded).split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) {
        throwIfStopped();
        if (line.length > maxSseLineChars) throw streamLimitError(ctx.lang, `${Number(maxSseLineChars).toLocaleString()} characters per SSE line`);
        handleLine(line);
        // Stop inside the line loop: a single network chunk may contain
        // additional SSE events after [DONE] or finish_reason. They are not
        // part of this response and must never reach the translator/UI.
        if (sawTerminal) break;
      }
      if (buffer.length > maxSseLineChars) throw streamLimitError(ctx.lang, `${Number(maxSseLineChars).toLocaleString()} characters per SSE line`);
      // The terminal event ([DONE] or a finish_reason) ends the reply by
      // definition. Stop reading even if the connection stays open (SSE
      // keep-alive comments, proxy buffering): previously the idle timeout
      // then fired on a provably complete answer and reported it as a
      // failure after 90 s (round-17 review #2).
      if (sawTerminal) {
        reader.cancel().catch(() => {});
        break;
      }
    }
    if (timedOut) throw timeoutError();
    throwIfStopped();
    // Flush whatever is left: a final "data:" line that is not newline-terminated
    // used to be dropped, silently truncating the end of the answer. Skipped
    // after a terminal event: the reply is complete and trailing bytes carry
    // no content - they must not fail the answer.
    if (!sawTerminal) {
      const tail = decoder.decode();
      keepJson(tail);
      buffer += tail;
      if (buffer.length > maxSseLineChars) throw streamLimitError(ctx.lang, `${Number(maxSseLineChars).toLocaleString()} characters per SSE line`);
      if (buffer.trim()) handleLine(buffer);
    }
  } catch (err) {
    reader.cancel().catch(() => {});
    if (timedOut) throw timeoutError();
    throw err;
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    if (totalTimer) clearTimeout(totalTimer);
    signal?.removeEventListener("abort", onAbort);
  }

  // A provider can return HTTP 200 with a JSON error body instead of an SSE
  // stream (gateway/maintenance responses). Without this it looked like an
  // empty completion and hid the real error.
  if (jsonText !== null && !emitted) {
    let parsed = null;
    try { parsed = JSON.parse(jsonText); } catch {}
    const jsonError = parsed ? (extractError?.(parsed) || "") : "";
    if (jsonError) {
      throw new Error(isModelUnavailableError(jsonError) ? t(ctx.lang, "bg_error_modelUnavailable") : jsonError);
    }
  }

  // A stream that ended without a single visible character (empty completion,
  // or reasoning that consumed the whole budget) is a failure, not an answer:
  // saving an empty assistant turn breaks later requests, because providers
  // reject empty assistant messages in the history.
  if (!emitted) {
    throw new Error(t(ctx.lang, ctx.truncatedByLength ? "bg_error_emptyResponseTruncated" : "bg_error_emptyResponse"));
  }
  // EOF without [DONE] and without any finish_reason: the connection was cut
  // mid-stream, not ended by the provider. Throwing routes the request through
  // the ERROR path, which keeps the partial reply and shows the user that the
  // answer is incomplete - instead of presenting it as a complete answer.
  if (!sawTerminal) throw new Error(t(ctx.lang, "bg_error_streamCut"));
}

// An OpenAI-compatible provider can report a failure in the middle of an
// HTTP 200 stream as {"error": {...}}; without this check such a request just
// ended with an empty answer and no explanation.
function openAICompatibleStreamError(json) {
  const error = json?.error;
  if (!error) return "";
  if (typeof error === "string") return error;
  return String(error.message || JSON.stringify(error));
}

export { providerHttpError, streamDeepSeek, streamGroq, streamNvidia, streamZai, readSse, openAICompatibleStreamError };
