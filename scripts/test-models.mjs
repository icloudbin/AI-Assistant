#!/usr/bin/env node
// Unit tests for models.js catalog, vision flags, aliases and lookups.
// Run:  node scripts/test-models.mjs
import assert from "node:assert/strict";
import {
  MODELS,
  MAX_PAGE_CONTEXT_CHARS,
  DEFAULT_MAX_PAGE_CHARS,
  modelSupportsVision,
  findModelById,
  findKnownModel,
  resolveModelId,
  findModelIdByLabel,
  cutAtCodePointBoundary,
  truncatePageContextText,
} from "../models.js";

// ---------- 1. Catalog integrity & constants ----------
// Four models: the DeepSeek default and three Groq entries. OpenRouter was
// removed as a provider, so it is no longer one of them.
assert.ok(Array.isArray(MODELS) && MODELS.length === 4, "MODELS has exactly the four supported models");
assert.deepEqual(MODELS.map((m) => m.provider).filter((p) => p !== "deepseek" && p !== "groq"), [], "no provider other than DeepSeek or Groq remains in the catalog");
assert.equal(MAX_PAGE_CONTEXT_CHARS, 120000, "MAX_PAGE_CONTEXT_CHARS is 120,000");
assert.equal(DEFAULT_MAX_PAGE_CHARS, MAX_PAGE_CONTEXT_CHARS, "DEFAULT_MAX_PAGE_CHARS matches MAX_PAGE_CONTEXT_CHARS");

for (const m of MODELS) {
  assert.ok(typeof m.id === "string" && m.id, `model ${m.id} has id`);
  assert.ok(typeof m.label === "string" && m.label, `model ${m.id} has label`);
  assert.ok(typeof m.provider === "string" && m.provider, `model ${m.id} has provider`);
  assert.ok(typeof m.apiModel === "string" && m.apiModel, `model ${m.id} has apiModel`);
  assert.ok(typeof m.maxPageChars === "number" && m.maxPageChars > 0, `model ${m.id} has maxPageChars`);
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

// ---------- 3. Resolving aliases ----------
assert.equal(resolveModelId("deepseek-flash"), "deepseek-flash");
assert.equal(resolveModelId("deepseek-v4.1-flash"), "deepseek-flash", "legacy alias resolved");
assert.equal(resolveModelId("deepseek-v4-flash"), "deepseek-flash", "legacy alias resolved");
// OpenRouter was removed as a provider (v1.10.190). Its ids are not aliased:
// every one of them resolves to the default model like any other unknown id,
// so a saved OpenRouter conversation is not silently sent to a retired vendor.
for (const legacy of ["openrouter-free", "openrouter-free-auto", "openrouter-deepseek-v4.1-flash-1017-free", "openrouter-gemma-4-31b-free"]) {
  assert.equal(resolveModelId(legacy), MODELS[0].id, `removed OpenRouter id ${legacy} falls back to the default model`);
  assert.equal(findKnownModel(legacy), undefined, `removed OpenRouter id ${legacy} is not a known model`);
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
}

console.log("OK: models.js — catalog integrity, vision capability flags, aliases, strict & tolerant lookups, surrogate-safe cuts.");
process.exit(0);
