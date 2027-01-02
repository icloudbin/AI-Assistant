#!/usr/bin/env node
// Unit tests for models.js catalog, vision flags, aliases and lookups.
// Run:  node scripts/test-models.mjs
import assert from "node:assert/strict";
import {
  MODELS,
  MAX_PAGE_CONTEXT_CHARS,
  DEFAULT_MAX_PAGE_CHARS,
  modelSupportsVision,
  modelMaxImages,
  findModelById,
  findKnownModel,
  resolveModelId,
  findModelIdByLabel,
  cutAtCodePointBoundary,
  truncatePageContextText,
  splitPageContextFormFields,
  stripFormFieldsSection,
  isTranslationSectionMarker,
  translationSectionMarker,
  translationSectionMarkerLabel,
} from "../models.js";
import { SUPPORTED_PROVIDERS } from "../provider-router.js";

// ---------- 1. Catalog integrity & constants ----------
// Five models: DeepSeek, three Groq models and one NVIDIA NIM model.
assert.ok(Array.isArray(MODELS) && MODELS.length === 5, "MODELS has exactly five supported models");
assert.deepEqual(SUPPORTED_PROVIDERS, ["deepseek", "groq", "nvidia"], "the router's provider allowlist is explicit and contains no retired Z.AI provider");
assert.ok(MODELS.every((m) => SUPPORTED_PROVIDERS.includes(m.provider)), "every catalog model uses a provider accepted by the background router");
assert.equal(MAX_PAGE_CONTEXT_CHARS, 120000, "MAX_PAGE_CONTEXT_CHARS is 120,000");
assert.equal(DEFAULT_MAX_PAGE_CHARS, MAX_PAGE_CONTEXT_CHARS, "DEFAULT_MAX_PAGE_CHARS matches MAX_PAGE_CONTEXT_CHARS");

for (const m of MODELS) {
  assert.ok(typeof m.id === "string" && m.id, `model ${m.id} has id`);
  assert.ok(typeof m.label === "string" && m.label, `model ${m.id} has label`);
  assert.ok(typeof m.provider === "string" && m.provider, `model ${m.id} has provider`);
  assert.ok(typeof m.apiModel === "string" && m.apiModel, `model ${m.id} has apiModel`);
  assert.ok(typeof m.maxPageChars === "number" && m.maxPageChars > 0, `model ${m.id} has maxPageChars`);
  if (m.maxImages !== undefined) assert.ok(Number.isSafeInteger(m.maxImages) && m.maxImages > 0, `model ${m.id} declares a positive integer maxImages`);
}

// ---------- 2. Vision capability flags (#7 regression guard) ----------
// Text-only models MUST have vision: false to avoid HTTP 400 from providers
assert.equal(modelSupportsVision(findKnownModel("groq-gpt-oss-120b")), false, "groq-gpt-oss-120b is text-only");
// Qwen 3.8 27B is natively multimodal (verified live 2026-11-07: a data-URL
// image_url part got HTTP 200 and was read correctly) and must NOT carry
// vision: false - that flag silently blocks attaching images to it.
assert.equal(modelSupportsVision(findKnownModel("groq-qwen3.8-27b")), true, "groq-qwen3.8-27b accepts images (live-verified)");
assert.equal(modelSupportsVision(findKnownModel("groq-gpt-oss-20b")), false, "groq-gpt-oss-20b is text-only");

assert.equal(modelSupportsVision(findKnownModel("deepseek-flash")), true, "deepseek-flash accepts vision");
assert.equal(modelSupportsVision(findKnownModel("nvidia-nemotron-3.5-super-vl-120b")), true, "Nemotron Super VL accepts image input");
assert.equal(findKnownModel("nvidia-nemotron-3.5-super-vl-120b").apiModel, "nvidia/nemotron-3.5-super-vl-120b-a12b");
assert.equal(findKnownModel("nvidia-nemotron-3.5-super-vl-120b").maxPageChars, 24000, "NVIDIA NIM requests use a conservative page-context budget");
assert.equal(findKnownModel("nvidia-nemotron-3.5-super-vl-120b").maxOutputTokens, 131072, "NVIDIA API reference hosted completion cap for Nemotron Super VL");
assert.ok(MODELS.every((m) => !/^z-ai\//.test(m.apiModel)), "no Z.AI model remains in the catalog");
assert.equal(modelSupportsVision(null), true, "null model defaults to vision true");

// ---------- 2b. Groq output caps (live-probed 2026-11-07) ----------
// Without an explicit max_completion_tokens Groq cut replies at small per-model
// defaults (3072/2048/2048, finish_reason "length" mid-essay). The two GPT-OSS
// models declare their accepted maximum (65536); qwen3.8-27b must declare
// NOTHING - its free tier rejects any declared cap above 1000 with HTTP 429.
assert.equal(findKnownModel("groq-gpt-oss-120b").maxOutputTokens, 65536, "groq-gpt-oss-120b sends max_completion_tokens 65536");
assert.equal(findKnownModel("groq-gpt-oss-20b").maxOutputTokens, 65536, "groq-gpt-oss-20b sends max_completion_tokens 65536");
assert.equal(findKnownModel("groq-qwen3.8-27b").maxOutputTokens, undefined, "groq-qwen3.8-27b must NOT declare max_completion_tokens (free-tier OTPM 1000)");
assert.equal(findKnownModel("deepseek-flash").maxOutputTokens, undefined, "deepseek-flash uses the provider default (64K in thinking mode)");

// ---------- 2c. Preview flag (Groq retires preview models at short notice) ----------
assert.equal(findKnownModel("groq-qwen3.8-27b").preview, true, "groq-qwen3.8-27b is flagged preview (dropdown label + retirement error mapping)");
assert.equal(findKnownModel("groq-gpt-oss-120b").preview, undefined, "production models carry no preview flag");
assert.equal(findKnownModel("groq-gpt-oss-20b").preview, undefined, "production models carry no preview flag");
assert.equal(findKnownModel("deepseek-flash").preview, undefined, "the default model is not preview");

// ---------- 2d. Per-request image limit (live-probed 2027-01-02) ----------
// Groq's Qwen 3.8 27B takes at most 3 image parts in the WHOLE request: 3 in
// one message -> HTTP 200; 4, 5, and 2 + 2 spread over two messages -> HTTP 400
// "Too many images provided.  This model supports up to 3 images". The quick
// actions used to send up to 4 page images plus the screenshot and fail.
assert.equal(findKnownModel("groq-qwen3.8-27b").maxImages, 3, "groq-qwen3.8-27b accepts at most 3 images per request");
assert.equal(modelMaxImages(findKnownModel("groq-qwen3.8-27b")), 3, "modelMaxImages returns the declared limit");
// DeepSeek accepted 5 images in the same probe and declares nothing; NVIDIA's
// image input answered HTTP 503 that day, so no limit is known for it.
assert.equal(modelMaxImages(findKnownModel("deepseek-flash")), Infinity, "deepseek-flash declares no image limit");
assert.equal(modelMaxImages(findKnownModel("nvidia-nemotron-3.5-super-vl-120b")), Infinity, "Nemotron Super VL declares no image limit");
assert.equal(modelMaxImages(findKnownModel("groq-gpt-oss-120b")), Infinity, "a text-only model declares no image limit (vision: false stops its images earlier)");
assert.equal(modelMaxImages(null), Infinity, "no model means no limit");
assert.equal(modelMaxImages({ maxImages: 0 }), Infinity, "zero is not a limit");
assert.equal(modelMaxImages({ maxImages: 2.5 }), Infinity, "a fractional value is not a limit");

// ---------- 3. Resolving aliases ----------
assert.equal(resolveModelId("deepseek-flash"), "deepseek-flash");
assert.equal(resolveModelId("deepseek-v4.1-flash"), "deepseek-flash", "legacy alias resolved");
assert.equal(resolveModelId("deepseek-v4-flash"), "deepseek-flash", "legacy alias resolved");
// OpenRouter was removed as a provider (v1.10.190). Its ids are not aliased:
// every one of them resolves to the default model like any other unknown id,
// so a saved OpenRouter conversation is not silently sent to a retired vendor.
for (const legacy of ["openrouter-free", "openrouter-free-auto", "openrouter-deepseek-v4.1-flash-1017-free"]) {
  assert.equal(resolveModelId(legacy), MODELS[0].id, `removed OpenRouter id ${legacy} falls back to the default model`);
  assert.equal(findKnownModel(legacy), undefined, `removed OpenRouter id ${legacy} is not a known model`);
}
// Two NVIDIA NIM models were removed (2027-01-01): GLM-5.3-Flash and Nemotron
// 3.5 Lightning 30B. Neither id is aliased, so an installation that had one of
// them selected falls back to the default model.
for (const [legacy, label] of [["nvidia-glm-5.3-flash", "NVIDIA NIM: GLM-5.3-Flash"], ["nvidia-nemotron-3.5-lightning-30b", "NVIDIA: Nemotron 3.5 Lightning 30B"]]) {
  assert.equal(resolveModelId(legacy), MODELS[0].id, `removed id ${legacy} falls back to the default model`);
  assert.equal(findKnownModel(legacy), undefined, `removed id ${legacy} is not a known model`);
  assert.equal(findModelById(legacy).id, MODELS[0].id, `tolerant lookup falls back for the removed id ${legacy}`);
  assert.equal(findModelIdByLabel(label), null, `removed label ${label} is not matched`);
}
assert.equal(resolveModelId("unknown-model-xyz"), MODELS[0].id, "unknown falls back to default model");
assert.equal(resolveModelId(""), MODELS[0].id, "empty id falls back to default model");

// ---------- 4. Lookups ----------
assert.equal(findModelById("openrouter-free-auto").id, MODELS[0].id, "tolerant lookup falls back for a removed provider id");
assert.equal(findModelById("non-existent").id, MODELS[0].id, "tolerant lookup fallback");

assert.equal(findKnownModel("deepseek-v4-flash")?.id, "deepseek-flash", "strict lookup resolves alias");
assert.equal(findKnownModel("non-existent"), undefined, "strict lookup returns undefined for unknown");
assert.equal(findKnownModel(""), undefined, "strict lookup returns undefined for empty");

assert.equal(findModelIdByLabel(MODELS[0].label), MODELS[0].id, "find by exact label");
assert.equal(findModelIdByLabel("Non Existent Label"), null, "unknown label returns null");
assert.equal(findModelIdByLabel(""), null, "empty label returns null");

// ---------- 5. Surrogate-safe truncation ----------
assert.equal(cutAtCodePointBoundary("abc", 10), "abc", "short text unchanged");
assert.equal(cutAtCodePointBoundary("a😀b", 2), "a", "a high surrogate at the boundary is backed off");
assert.equal(cutAtCodePointBoundary("a😀b", 3), "a😀", "a complete surrogate pair is kept");
assert.equal(cutAtCodePointBoundary("a😀b", 0), "", "zero limit returns empty string");

// ---------- 6. Page-context truncation preserves trailing form fields ------
{
  const body = "Article sentence.\n".repeat(2000);
  const form = "VISIBLE FORM FIELDS:\n- Account reference: FORMVALUE_MARK\n- Status: Submitted";
  const combined = `${body.trimEnd()}\n\n${form}`;
  const cut = truncatePageContextText(combined, 24000);
  assert.ok(cut.length <= 24000, `truncated text fits within 24000 chars (${cut.length})`);
  assert.ok(cut.includes("VISIBLE FORM FIELDS:\n- Account reference: FORMVALUE_MARK"), "form fields survive page truncation");
  assert.ok(cut.includes("Article sentence."), "leading article body survives alongside form fields");

  const hugeForm = "VISIBLE FORM FIELDS:\n" + Array.from({ length: 400 }, (_, i) => `- Field ${i}: ${"x".repeat(60)}`).join("\n");
  const cutHuge = truncatePageContextText(`${body.trimEnd()}\n\n${hugeForm}`, 24000);
  assert.ok(cutHuge.length <= 24000, "huge form + body fits within cap");
  assert.ok(cutHuge.includes("Article sentence.") && cutHuge.includes("VISIBLE FORM FIELDS:\n"), "both body and bounded form fields kept");

  const formOnly = truncatePageContextText(hugeForm, 2000);
  assert.ok(formOnly.length <= 2000 && formOnly.startsWith("VISIBLE FORM FIELDS:\n"), "form-only text fits within cap");

  // A small side donates its unused share: a short article next to a long form
  // block must not leave half the budget unused (the old rule halved the form
  // block whenever any body existed - 12,102 of 24,000 characters used).
  const bigForm = "VISIBLE FORM FIELDS:\n" + Array.from({ length: 400 }, (_, i) => `- Field ${i}: ${"x".repeat(60)}`).join("\n");
  const shortBodyCut = truncatePageContextText(`Short body.\n\n${bigForm}`, 24000);
  assert.ok(shortBodyCut.length > 23000 && shortBodyCut.length <= 24000, `a short body leaves (almost) the whole budget to the form block (${shortBodyCut.length})`);
  assert.ok(shortBodyCut.startsWith("Short body.\n\nVISIBLE FORM FIELDS:\n"), "the short body survives ahead of the form block");

  // Two large sides split the budget evenly, and neither can crowd the other out.
  const evenCut = truncatePageContextText(`${body.trimEnd()}\n\n${bigForm}`, 24000);
  const evenParts = evenCut.split("\n\nVISIBLE FORM FIELDS:\n");
  assert.equal(evenParts.length, 2, "both sides are kept");
  assert.ok(evenParts[0].length >= 11900 && evenParts[1].length >= 11900, `each large side keeps about half (${evenParts[0].length} / ${evenParts[1].length})`);
  assert.ok(evenCut.length <= 24000, "the even split fits within cap");

  // A large body next to a small form block keeps the whole block.
  const tinyFormCut = truncatePageContextText(`${body.trimEnd()}\n\nVISIBLE FORM FIELDS:\n- Status: Submitted`, 24000);
  assert.ok(tinyFormCut.endsWith("VISIBLE FORM FIELDS:\n- Status: Submitted") && tinyFormCut.length <= 24000, "a tiny form block is never cut");
}

// ---------- 7. Form-fields block splitting / stripping ----------------------
{
  const form = "VISIBLE FORM FIELDS:\n- Account reference: FORMVALUE_MARK";
  assert.equal(stripFormFieldsSection(`Article text.\n\n${form}`), "Article text.", "the form-fields block is removed, the article stays");
  assert.equal(stripFormFieldsSection(form), "", "a form-only page has no article left");
  assert.equal(stripFormFieldsSection("Plain page text without form fields."), "Plain page text without form fields.", "text without the block is returned unchanged");
  assert.equal(stripFormFieldsSection(""), "", "empty text stays empty");
  // A page that merely QUOTES the header without a field line is page content.
  const quoted = "The extractor prints VISIBLE FORM FIELDS:\nwhen a form is present.";
  assert.equal(stripFormFieldsSection(quoted), quoted, "a quoted header without a field line is not a form block");
  assert.deepEqual(splitPageContextFormFields(`Body.\n\n${form}`), { body: "Body.", formBlock: form }, "split returns both parts");
  assert.deepEqual(splitPageContextFormFields("Body only."), { body: "Body only.", formBlock: "" }, "no block means an empty formBlock");
}

// ---------- 8. Translation source section markers ---------------------------
{
  assert.ok(isTranslationSectionMarker("===== CURRENT PAGE ====="), "page marker recognised");
  assert.ok(isTranslationSectionMarker("===== SELECTED TEXT ====="), "selection marker recognised");
  assert.ok(isTranslationSectionMarker("===== ATTACHMENT: notes.txt ====="), "attachment marker recognised");
  assert.ok(isTranslationSectionMarker("===== ZIP CONTENT: a.zip / b.txt ====="), "ZIP entry marker recognised");
  assert.equal(translationSectionMarkerLabel("===== ATTACHMENT: notes.txt ====="), "ATTACHMENT: notes.txt", "the label is the text between the decorations");
  assert.ok(!isTranslationSectionMarker("===== CURRENT PAGE ===== extra"), "trailing text disqualifies a marker");
  assert.ok(!isTranslationSectionMarker("text ===== ATTACHMENT: notes.txt ====="), "leading text disqualifies a marker");
  assert.ok(!isTranslationSectionMarker("===== ATTACHMENT: two\nlines ====="), "a label can never span lines");
  assert.ok(!isTranslationSectionMarker("===== SOMETHING ELSE ====="), "an unknown section kind is ordinary text");
  assert.equal(translationSectionMarker("ATTACHMENT: a.txt"), "===== ATTACHMENT: a.txt =====", "the builder produces the recognised shape");
  assert.equal(isTranslationSectionMarker(translationSectionMarker("ZIP CONTENT: a.zip / b.txt")), true, "builder and recogniser agree");
}

console.log("OK: models.js — catalog integrity, vision capability flags, aliases, strict & tolerant lookups, surrogate-safe cuts.");
process.exit(0);
