// AI model catalog for AI Assistant.

// Hard ceiling, in characters, on the page text carried by one request
// (120,000 characters is roughly 30,000 English tokens). This is the single
// definition used by background.js and sidepanel.js; do not redeclare it.
// content.js is injected as a classic script and cannot import this module, so
// it keeps its own copy (PAGE_CONTEXT_CHAR_LIMIT); scripts/check-package.mjs
// fails if the two values differ.
export const MAX_PAGE_CONTEXT_CHARS = 120000;
// The custom prompt is sent with each request as a bounded USER preference,
// subordinate to the extension's security/privacy rules - never as a system
// instruction; settings import refuses a longer one and the request builder
// never sends more.
export const MAX_CUSTOM_PROMPT_CHARS = 8000;

// UTF-16 slice() can cut an emoji / astral character in half. Every text cap
// goes through this helper so the result never ends with a lone surrogate.
export function cutAtCodePointBoundary(text, max) {
  const value = String(text ?? "");
  const limit = Math.max(0, Math.floor(Number(max) || 0));
  if (value.length <= limit) return value;
  let end = limit;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return value.slice(0, end);
}

const VISIBLE_FORM_FIELDS_HEAD = "VISIBLE FORM FIELDS:\n";

/**
 * Splits extracted page context into the article body and the trailing
 * "VISIBLE FORM FIELDS" block that content.js appends (extractVisibleFormFields).
 * formBlock is "" when the text has none. The block is recognised only by the
 * exact header followed by a field line, so a page that merely quotes the
 * words "VISIBLE FORM FIELDS:" is left alone.
 */
export function splitPageContextFormFields(text) {
  const raw = String(text ?? "");
  if (raw.startsWith(`${VISIBLE_FORM_FIELDS_HEAD}- `)) return { body: "", formBlock: raw };
  const marker = `\n\n${VISIBLE_FORM_FIELDS_HEAD}`;
  const idx = raw.lastIndexOf(marker);
  if (idx >= 0 && raw.slice(idx + 2).startsWith(`${VISIBLE_FORM_FIELDS_HEAD}- `)) {
    return { body: raw.slice(0, idx), formBlock: raw.slice(idx + 2) };
  }
  return { body: raw, formBlock: "" };
}

/**
 * The page text without its form-fields block. Those values are what the USER
 * typed into the page, not content the page published: a request type that
 * must not carry them (a Fact Check skips the privacy filter and turns page
 * sentences into search queries) removes them here, whatever the extractor sent.
 */
export function stripFormFieldsSection(text) {
  const { body, formBlock } = splitPageContextFormFields(text);
  return formBlock ? body : String(text ?? "");
}

/**
 * Truncates extracted page context text to a model's character budget while
 * preserving the trailing VISIBLE FORM FIELDS section when present.
 *
 * The two sides share the budget fairly: each gets what it needs, and a side
 * that needs less than half leaves its unused share to the other. Only when
 * both exceed half does each get half - so neither can crowd the other out,
 * and a short article next to a long form block no longer throws away half
 * the budget (form-heavy pages are exactly what the form block exists for).
 */
export function truncatePageContextText(text, maxChars) {
  const raw = String(text ?? "");
  const limit = Math.max(0, Math.floor(Number(maxChars) || 0));
  if (raw.length <= limit) return raw;
  const trimToLine = (value, cap) => {
    let cut = cutAtCodePointBoundary(value, cap);
    const nl = cut.lastIndexOf("\n");
    if (nl > cap * 0.8) cut = cut.slice(0, nl);
    return cut;
  };
  const { body, formBlock } = splitPageContextFormFields(raw);
  if (!formBlock) return trimToLine(raw, limit);
  const separator = "\n\n";
  const available = Math.max(0, limit - separator.length);
  const half = Math.floor(available / 2);
  let bodyCap;
  let formCap;
  if (formBlock.length <= half) {
    formCap = formBlock.length;
    bodyCap = available - formBlock.length;
  } else if (body.length <= half) {
    bodyCap = body.length;
    formCap = available - body.length;
  } else {
    bodyCap = half;
    formCap = available - half;
  }
  const cutForm = trimToLine(formBlock, formCap);
  const cutBody = bodyCap > 0 ? trimToLine(body, bodyCap) : "";
  return [cutBody, cutForm].filter(Boolean).join(separator);
}

// Section separators inside a translation source. The side panel joins several
// sources (current page, attached files, ZIP entries) into ONE numbered-lines
// translation; each section opens with a marker line of exactly this shape.
// The markers are layout, not text to translate: translate-lines.js keeps them
// as static lines (never numbered, never sent to the model, written back
// verbatim as dividers in the translation), and background.js turns them into
// the section list of the UNTRUSTED TRANSLATION SOURCE block.
export const TRANSLATION_SECTION_MARKER_RE = /^===== (SELECTED TEXT|CURRENT PAGE|ATTACHMENT: .+|ZIP CONTENT: .+) =====$/;
export function isTranslationSectionMarker(line) {
  return typeof line === "string" && TRANSLATION_SECTION_MARKER_RE.test(line);
}
// A label never spans lines, so a multi-line name cannot forge a second marker.
export function translationSectionMarker(label) {
  return `===== ${String(label ?? "").replace(/[\r\n]+/g, " ")} =====`;
}
export function translationSectionMarkerLabel(line) {
  return (typeof line === "string" && TRANSLATION_SECTION_MARKER_RE.exec(line))?.[1] || "";
}

// maxPageChars: cap on the current-page text sent with a request (about 4
// characters per token). Groq's free tier rejects or rate-limits large
// requests, so it gets a much smaller budget than DeepSeek.
//
// maxOutputTokens: sent to Groq as max_completion_tokens (streamGroq). Without
// it Groq caps a reply at a small per-model default and cuts it off mid-answer:
// probed live 2026-11-07, a "write 2000 words" request stopped with
// finish_reason "length" at 3072 completion tokens (gpt-oss-120b) and 2048
// (qwen3.8-27b, gpt-oss-20b). 65536 is the accepted maximum for both GPT-OSS
// models (named by Groq's own 400 for a larger value, then confirmed accepted
// by a real request). Qwen 3.8 27B deliberately declares NO cap: this key's
// free tier enforces an output-tokens-per-minute admission limit of 1000 for
// that preview model and REJECTS (HTTP 429 OTPM) requests whose declared or
// estimated expected output exceeds 1000 (e.g. Requested 1916 when uncapped).
// Leaving it unset avoids artificially capping Dev Tier keys, while streamGroq
// dynamically clamps max_completion_tokens to the advertised OTPM Limit when
// an admission 429 occurs.
//
// maxImages: the most image parts ONE request to the model may carry, counted
// over the whole request - the user's attached images, the page images and the
// screenshot together. Only a model whose provider refuses more declares it.
// Groq's Qwen 3.8 27B answers HTTP 400 "Too many images provided. This model
// supports up to 3 images" (probed live 2027-01-02: 3 images in one message
// HTTP 200; 4 and 5 HTTP 400; 2 + 2 spread over two messages HTTP 400 as well).
// A quick action on a visual page carries up to 4 page images plus the
// screenshot (page-images.js and sidepanel.js), so it failed on that model
// every time. DeepSeek accepted 5 images in the same probe and declares
// nothing; NVIDIA's image input answered HTTP 503 that day, so no limit is
// known for it.
//
// The count is not the only limit. Groq's free tier (`on_demand`) also admits
// only 7,000 input tokens a minute for Qwen 3.8 27B, and its admission check
// charges every image a flat ~2,050 of them whatever its size. With the
// extension's instructions and a short page (1,404 tokens) two images pass and
// three are refused: HTTP 413 "Request too large ... (ITPM): Limit 7000,
// Requested 7554" (measured 2027-01-02 with the real endpoint). `maxImages`
// is the model's own count limit, valid on every tier; the token limit of a
// tier is not modelled here - when a provider refuses a request as too large
// with the page visuals, background.js sends it once more without them.
export const DEFAULT_MAX_PAGE_CHARS = MAX_PAGE_CONTEXT_CHARS;
export const MODELS = [
  { id: "deepseek-flash", label: "DeepSeek V4.1 Flash", provider: "deepseek", apiModel: "deepseek-flash", thinking: "enabled", maxPageChars: MAX_PAGE_CONTEXT_CHARS },
  { id: "groq-gpt-oss-120b", label: "Groq: GPT-OSS 120B", provider: "groq", apiModel: "openai/gpt-oss-120b", vision: false, maxOutputTokens: 65536, maxPageChars: 24000 },
  // Preview model (Groq docs: evaluation only, can be changed or removed at
  // short notice). `preview: true` labels it in the dropdown, and a retirement
  // (404 model_not_found / model_decommissioned) maps to an actionable
  // localized error instead of the raw HTTP excerpt - see
  // isModelUnavailableError() in providers/openai-compatible.js. The default
  // model is production, so an unknown ID never silently lands here.
  { id: "groq-qwen3.8-27b", label: "Groq: Qwen 3.8 27B", provider: "groq", apiModel: "qwen/qwen3.8-27b", preview: true, maxPageChars: 24000, maxImages: 3 },
  { id: "groq-gpt-oss-20b", label: "Groq: GPT-OSS 20B", provider: "groq", apiModel: "openai/gpt-oss-20b", vision: false, maxOutputTokens: 65536, maxPageChars: 24000 },
  // NVIDIA API Catalog currently marks the model as available on a free hosted endpoint.
  // Keep a conservative page budget until the user's own free-tier limits are measured.
  { id: "nvidia-nemotron-3.5-super-vl-120b", label: "NVIDIA: Nemotron 3.5 Super VL 120B", provider: "nvidia", apiModel: "nvidia/nemotron-3.5-super-vl-120b-a12b", preview: true, maxOutputTokens: 131072, maxPageChars: 24000 },
  // Two NVIDIA NIM models were removed on 2027-01-01. z-ai/glm-5.3-flash: on
  // the hosted endpoint it took 43-100 s to return the first byte of even a
  // one-line reply, past the 60 s first-byte timeout, whatever the request size
  // or settings. nvidia/nemotron-3.5-lightning-30b-a3b: it thinks by default and
  // its reasoning is not shown, so 3.4-19.4 s passed before the first visible
  // word of a one-line reply (13 s on a 3.8k-character page).
];

// UI helper: tolerant lookup. Resolves legacy IDs and falls back to the default
// model so the side panel's dropdown always has something to show.
export function findModelById(id) {
  return MODELS.find((m) => m.id === resolveModelId(id)) || MODELS[0];
}

// Strict lookup used by the background worker before sending anything to a
// provider: legacy IDs are resolved, but an unknown ID returns undefined
// instead of silently routing the request (and the user's data) to the
// default provider.
export function findKnownModel(id) {
  if (!id) return undefined;
  const resolved = MODEL_ALIASES[id] || id;
  return MODELS.find((m) => m.id === resolved);
}

// Whether the model accepts image input. Models are assumed to support it
// unless the catalog says `vision: false` (both GPT-OSS models are text-only -
// they reject multipart content with HTTP 400 "messages[0].content must be a
// string"). Qwen 3.8 27B is natively multimodal: verified live 2026-11-07, a
// data-URL image_url part came back HTTP 200 and was read correctly, so it has
// no vision flag.
export function modelSupportsVision(model) {
  return model?.vision !== false;
}

// The most image parts one request to this model may carry; Infinity when the
// catalog declares no limit (see maxImages above). Shared by the side panel,
// which sizes what it sends, and the background worker, which enforces it
// right before the provider request is built.
export function modelMaxImages(model) {
  const limit = Number(model?.maxImages);
  return Number.isSafeInteger(limit) && limit > 0 ? limit : Infinity;
}

// Keep compatibility with sidepanel.js and restored conversations from older builds.
const MODEL_ALIASES = {
  "deepseek-v4.1-flash": "deepseek-flash",
  "deepseek-v4-flash": "deepseek-flash",
};
export function resolveModelId(id) {
  if (!id) return MODELS[0].id;
  const resolved = MODEL_ALIASES[id] || id;
  return MODELS.some((m) => m.id === resolved) ? resolved : MODELS[0].id;
}
export function findModelIdByLabel(label) {
  if (!label) return null;
  const model = MODELS.find((m) => m.label === label);
  return model ? model.id : null;
}
