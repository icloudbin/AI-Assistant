// options/settings-import.js
//
// S-06: what importing a settings file would change, and which of those changes
// need the user's explicit say-so. DOM-free, so it can be unit-tested in Node
// (scripts/test-settings-import.mjs); options.js shows the confirmation dialog.
//
// A settings file can come from anywhere. Imported blindly it can switch the
// privacy filter off, turn on page reading / screenshots / automatic web
// research, replace an API key, or change the custom user-preference
// instructions sent with a request. So every difference is listed, and the
// ones that weaken protection or change the model's instructions are applied
// only when the user ticks them.

import {
  AUTO_WEB_RESEARCH_KEY,
  INCLUDE_CONTEXT_STORAGE_KEY,
  PAGE_VISUALS_STORAGE_KEY,
  PII_FILTER_STORAGE_KEY,
} from "../storage-keys.js";
import { MAX_CUSTOM_PROMPT_CHARS } from "../models.js";

export const SECRET_KEYS = ["apiKey", "groqApiKey", "nvidiaApiKey", "tavilyApiKey"];
export const PROVIDER_NAMES = { apiKey: "DeepSeek", groqApiKey: "Groq", nvidiaApiKey: "NVIDIA NIM", tavilyApiKey: "Tavily" };

// key -> how the CURRENT stored value reads when it is absent, and whether
// "on" is the safe direction. A stored `false` / `true` is explicit; the
// defaults are the ones the rest of the extension uses (the privacy filter
// defaults to ON, screenshots to OFF, and automatic web research to ON).
const PROTECTION_SWITCHES = {
  [PII_FILTER_STORAGE_KEY]: { isOn: (v) => v !== false, onIsProtective: true },
  [PAGE_VISUALS_STORAGE_KEY]: { isOn: (v) => v === true, onIsProtective: false },
  // Automatic web research is checked by default, so a stored false is the
  // explicit opt-out and ABSENT reads as on.
  [AUTO_WEB_RESEARCH_KEY]: { isOn: (v) => v !== false, onIsProtective: false },
};

// Over-long custom prompts are not imported (cutting a user preference in
// the middle would silently change its meaning). Returns the keys that were dropped.
export function dropOverlongPrompt(restored) {
  if (typeof restored.customPrompt === "string" && restored.customPrompt.length > MAX_CUSTOM_PROMPT_CHARS) {
    delete restored.customPrompt;
    return ["customPrompt"];
  }
  return [];
}

// restored: the validated values from the file. current: chrome.storage.local
// values for the same keys. Returns the list of differences, in a stable order.
//   kind "protection": one of the on/off switches (`weakens` = it moves toward less protection)
//   kind "prompt":     the custom prompt
//   kind "secret":     an API key (never shown); needsConfirm only when it REPLACES a different stored key
//   kind "plain":      language, theme, model, ... (applied without asking)
export function planSettingsImport(restored, current) {
  const items = [];
  for (const [key, value] of Object.entries(restored)) {
    const now = current[key];
    const sw = PROTECTION_SWITCHES[key];
    if (key === INCLUDE_CONTEXT_STORAGE_KEY) {
      // "Read current page" is a checkbox now (checked by default); a legacy
      // "ask" value reads as checked. Re-CHECKING it when the user had
      // explicitly UNCHECKED it weakens protection (pages start going out
      // again) and needs a tick; unchecking is more protective and applies
      // without one.
      const to = value === "ask" ? true : value !== false;
      const from = now === "ask" ? true : now !== false;
      if (from === to) continue;
      const weakens = to === true && from === false;
      items.push({ key, kind: "protection", from, to, weakens, needsConfirm: weakens });
    } else if (sw) {
      const from = sw.isOn(now);
      const to = value === true;
      if (from === to) continue;
      const weakens = to !== sw.onIsProtective;
      items.push({ key, kind: "protection", from, to, weakens, needsConfirm: weakens });
    } else if (key === "customPrompt") {
      const from = typeof now === "string" ? now : "";
      if (from === value) continue;
      items.push({ key, kind: "prompt", from, to: String(value), needsConfirm: true });
    } else if (SECRET_KEYS.includes(key)) {
      const had = typeof now === "string" && now !== "";
      if (had && now === value) continue;
      items.push({ key, kind: "secret", replaces: had, needsConfirm: had });
    } else {
      if (now === value) continue;
      items.push({ key, kind: "plain", needsConfirm: false });
    }
  }
  return items;
}

// The part of `restored` to write: every change that needs no confirmation,
// plus the confirmed ones. Keys that equal the stored value are left out.
export function approvedSettings(restored, items, approvedKeys) {
  const out = {};
  for (const item of items) {
    if (!item.needsConfirm || approvedKeys.has(item.key)) out[item.key] = restored[item.key];
  }
  return out;
}


// The same storage-write boundary used by the Settings UI, extracted so that
// replacement approval and preservation of declined secrets can be tested.
export async function writeApprovedSettingsImport(restored, items, approvedKeys, storage) {
  const values = approvedSettings(restored, items, approvedKeys);
  if (Object.keys(values).length) await storage.set(values);
  return values;
}
