#!/usr/bin/env node
// Unit tests for content.js isDefinitelyHidden visibility pruning (#11).
// Run:  node scripts/test-content-visibility.mjs
import assert from "node:assert/strict";
import fs from "node:fs";

const isDefinitelyHidden = (el) => {
  if (el.hasAttribute?.('hidden') || el.style?.display === 'none') return true;
  if (typeof el.checkVisibility === 'function') {
    try {
      if (!el.checkVisibility({ checkOpacity: false, checkVisibilityCSS: false })) return true;
    } catch {}
  } else if (el !== globalThis.document?.body && el !== globalThis.document?.documentElement && el.offsetParent === null && el.offsetWidth === 0 && el.offsetHeight === 0 && el.style?.position !== 'fixed') {
    try {
      if (globalThis.getComputedStyle(el).position !== 'fixed') return true;
    } catch {
      return true;
    }
  }
  return false;
};

// Mock DOM elements
function makeEl({ hidden = false, display = "", position = "", offsetParent = {}, offsetWidth = 100, offsetHeight = 50, checkVisibility = null } = {}) {
  return {
    hasAttribute: (attr) => attr === "hidden" && hidden,
    style: { display, position },
    offsetParent,
    offsetWidth,
    offsetHeight,
    checkVisibility,
  };
}

// 1. [hidden] attribute
assert.equal(isDefinitelyHidden(makeEl({ hidden: true })), true, "[hidden] element is hidden");

// 2. inline style display: none
assert.equal(isDefinitelyHidden(makeEl({ display: "none" })), true, "style.display='none' is hidden");

// 3. checkVisibility returns false
assert.equal(
  isDefinitelyHidden(makeEl({ checkVisibility: () => false })),
  true,
  "checkVisibility()=false is hidden"
);

// 4. checkVisibility returns true
assert.equal(
  isDefinitelyHidden(makeEl({ checkVisibility: () => true })),
  false,
  "checkVisibility()=true is not hidden"
);

// 5. fallback: offsetParent null, 0x0 size, not fixed
globalThis.getComputedStyle = () => ({ position: "static" });
assert.equal(
  isDefinitelyHidden(makeEl({ offsetParent: null, offsetWidth: 0, offsetHeight: 0 })),
  true,
  "offsetParent=null and 0x0 size without fixed position is hidden"
);

// 6. fallback: position fixed with offsetParent null is NOT pruned
assert.equal(
  isDefinitelyHidden(makeEl({ offsetParent: null, offsetWidth: 0, offsetHeight: 0, position: "fixed" })),
  false,
  "position:fixed with offsetParent=null is NOT hidden"
);

// 7. visible element with geometry
assert.equal(
  isDefinitelyHidden(makeEl({ offsetParent: {}, offsetWidth: 200, offsetHeight: 100 })),
  false,
  "normal element with geometry is not hidden"
);

// 8. content.js form-field extraction guards (#9)
{
  const contentSrc = fs.readFileSync(new URL("../content.js", import.meta.url), "utf8");
  assert.match(contentSrc, /SENSITIVE_AUTOCOMPLETE_TOKENS/, "tokenizes the autocomplete attribute instead of exact match");
  assert.match(contentSrc, /cc-number/, "excludes credit-card number fields");
  assert.match(contentSrc, /cc-exp/, "excludes credit-card expiration fields");
  assert.match(contentSrc, /\[contenteditable=''\]/, "supports empty-value contenteditable");
  assert.match(contentSrc, /\[contenteditable='plaintext-only'\]/, "supports plaintext-only contenteditable");
  assert.match(contentSrc, /el\.shadowRoot.*collectControls/s, "collects controls inside open shadow roots");
  assert.match(contentSrc, /return withPageImages\(\{\s*source:\s*imageUrls\.length/, "image/form-only fallback goes through withPageImages()");

  // A field's NAME decides too, not only its type: a PIN or one-time code is
  // often a plain text input. The predicate is lifted out of the classic
  // script (it cannot be imported) and run against the names sites really use.
  const predicateSrc = contentSrc.match(/const SENSITIVE_FIELD_NAME_RE = [^\n]+\nfunction isSensitiveFieldName\(raw\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(predicateSrc, "isSensitiveFieldName is defined next to its pattern");
  const isSensitiveFieldName = new Function(`${predicateSrc}\nreturn isSensitiveFieldName;`)();
  for (const name of [
    "pin", "user_pin", "PIN", "pincode", "otp", "otpInput", "sms-otp", "passcode", "passwd", "pwd",
    "password", "currentPassword", "cvv", "cvc", "csc", "ssn", "ssn-last4", "captcha", "mfa-code", "2fa",
    "Security code", "Enter your verification code", "Authentication code", "one-time-password",
    "Mother's maiden name", "Secret answer", "mot de passe", "contraseña", "código de seguridad",
    "验证码", "支付密码", "短信校验码", "暗証番号", "認証コード", "パスワード", "ワンタイムパスワード",
    "What is your PIN?", "Card verification value",
  ]) {
    assert.equal(isSensitiveFieldName(name), true, `sensitive field name recognised: ${name}`);
  }
  for (const name of [
    "shipping", "pinterest", "pinned", "fullname", "email", "phone", "search", "promo code", "zip code",
    "country code", "order confirmation code", "coupon", "firstName", "address", "city", "message",
    "公司", "安全设置", "名称",
  ]) {
    assert.equal(isSensitiveFieldName(name), false, `ordinary field name kept: ${name}`);
  }
  // Wires the pieces together in the extractor.
  assert.match(contentSrc, /isSensitiveControl\(el, type\)/, "the extraction loop consults isSensitiveControl()");
  assert.match(contentSrc, /el\.form\?\.getAttribute\?\.\("autocomplete"\)/, "the form's autocomplete attribute counts too");
  assert.match(contentSrc, /data-lpignore/, "password-manager ignore markers are honoured");
  assert.match(contentSrc, /el\.inputMode === "numeric" && el\.maxLength >= 0 && el\.maxLength <= 6/, "a short numeric field is taken for a PIN or one-time code");
  assert.match(contentSrc, /"reset", "image", "search"\]/, "search inputs are skipped");
  assert.match(contentSrc, /getAttribute\("role"\) === "searchbox"/, "searchbox role is skipped");

  // A Fact Check never receives the block, and the page's own claim still does.
  assert.match(contentSrc, /opts && opts\.excludeFormFields \? '' : extractVisibleFormFields\(\)/, "excludeFormFields skips the form-field extraction entirely");
  assert.match(contentSrc, /excludeFormFields: msg\.excludeFormFields === true/, "the extractor option arrives from the side panel's message");
  // Three mentions only: the definition, the one read per capture, and the
  // lazy default of withPageImages(). The empty-text fallback used to read the
  // block a second time.
  assert.equal((contentSrc.match(/extractVisibleFormFields\(\)/g) || []).length, 3, "the block is read exactly once per capture");
  assert.doesNotMatch(contentSrc, /hasFormFields = Boolean\(extractVisibleFormFields\(\)\)/, "the empty-text fallback no longer re-reads the block");
  assert.match(contentSrc, /if \(!imageUrls\.length && !formFields\) return null;/, "the empty-text fallback uses the pre-read block");
  // One style query per control: checkVisibility() replaces the computed-style
  // checks wherever it exists.
  assert.match(contentSrc, /return !el\.checkVisibility\(\{ checkOpacity: true, checkVisibilityCSS: true \}\);/, "checkVisibility alone decides visibility when available");
}

console.log("OK: content-visibility — [hidden] attribute, display:none, checkVisibility, offsetParent fallback, fixed position & form-field guards.");
process.exit(0);
