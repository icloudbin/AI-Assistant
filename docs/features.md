# Features

How some of the extension's features work. These notes describe standing behaviour, not individual releases; for what changed in each version see [CHANGELOG.md](../CHANGELOG.md).

## File Uploads (v1.0.6)

The side panel now has an Upload button below the question box. It accepts images, common text/code files, HTML, and ZIP/WinZip archives. Text and HTML files are read locally and included in the selected provider's chat request. ZIP files are parsed locally and supported text/HTML entries are extracted and included.

Image attachments are encoded locally as data URLs and sent with the current request. DeepSeek image requests are handled natively by `deepseek-flash`; Groq receives multimodal image content when the selected model supports vision. The catalog marks the two Groq GPT-OSS models `vision: false`, so automatic page screenshots/images are not attached for them and image attachments are rejected with the explanatory error. Qwen 3.8 27B on Groq is natively multimodal (verified against the live API) and accepts image attachments.

Groq's Qwen 3.8 27B is a preview model (evaluation only, can be retired at short notice): the model dropdown labels it, and if a provider retires a model or the free route has no active providers, requests fail with an actionable "model unavailable" error instead of the raw HTTP status.


Version 1.0.9 adds a Settings > Backup History button that exports all locally saved conversations as a standard ZIP file. API keys and custom prompts are not included.

## Voice input (v1.5.0)

A microphone button sits between Upload and the history dropdown. Click it to start dictating into the question box; click it again to stop. It listens continuously (through normal pauses) until you click it off. A small language badge on the button (EN / 中) sets which language it expects — English or Mandarin — since the browser's speech engine needs to be told the language rather than detecting it automatically; it remembers your last choice. Recognized text is appended after anything already typed.

This uses the browser's built-in Web Speech API, so it needs an internet connection and, the first time, a microphone permission grant (a small tab opens for that grant — Chromium side panels have a known bug where the in-panel permission prompt can fail to appear, so a normal tab is used instead and closes itself once you allow access).

**Known Brave limitation:** Brave's speech-recognition backend is unreliable — the classic cloud engine returns a "network" error because Brave doesn't have access to Google's private recognition service, and Brave's newer on-device engine has an open bug where the required language model never finishes installing. Voice input reliably works in Chrome; in Brave it depends on your version, and the extension shows an on-screen error rather than failing silently if it's blocked. If Brave fixes this, no code changes should be needed.

## Rich conversation rendering

Assistant responses are stored as their original Markdown/plain text, but rendered in the side panel as sanitized HTML. Supported formatting includes headings, paragraphs, bold/italic text, links, lists, blockquotes, tables, horizontal rules, inline code, and fenced code blocks. Raw HTML from the model is escaped rather than executed. Normal browser selection/copy operates on the rendered DOM, so copying selected content copies readable text/rich text rather than HTML tags.

## Web-grounded Fact Check (v1.10.33)

Fact Check can optionally use Tavily Search to retrieve current web evidence before the selected AI model evaluates the claims. The workflow is intentionally bounded to reduce search cost: up to five candidate factual claims are selected from the current page or highlighted text, each claim gets a basic Tavily general-web search with up to four results, duplicate URLs are removed, and the resulting evidence is supplied to the AI model with strict instructions not to invent sources. Fact Check deliberately skips the privacy filter entirely: the real values ARE the claim, and placeholders such as `[NAME#1]` or `[ADDRESS]` can be neither searched for nor judged, so the question, any highlighted text, any page text included in the request, and the web evidence go to Tavily and the selected AI provider as written. Page text and highlighted text are included only when "Read current page" is checked.

Configure the Tavily Search API key in Settings; Fact Check then uses it automatically (there is no separate Fact Check toggle). Tavily currently provides a free monthly API-credit allowance; advanced search consumes more credits than basic search, so this implementation uses basic search for the bounded Fact Check workflow.

## Page context includes visible form fields (v1.10.194)

When "Read current page" is checked, the extracted page text ends with a `VISIBLE FORM FIELDS` block: the values currently entered in the page's visible form controls (text inputs, text areas, selected options, checked boxes, editable rich-text boxes), each with its label. It exists so that a question about a form the user is filling in can be answered.

Never captured: password, hidden, file and button controls; one-time codes and PINs, card security codes, captcha and security answers (recognised by control type, by an autocomplete token on the control or on its form, by what the field is called - name, id, label, placeholder - and by a password manager's "ignore" marker); and search boxes. A numeric field of at most six characters is taken for a PIN or one-time code. The block is bounded (100 lines, 20,000 characters) and shares the page budget with the article text: `truncatePageContextText` in `models.js` gives each side what it needs and splits the rest evenly when both are large.

Form fields are never part of a Fact Check: a Fact Check skips the privacy filter and turns page sentences into Tavily queries, and these values are what the user typed, not what the page published. The content script leaves the block out of a Fact Check capture, `background.js` strips it again before any claim is mined (`stripFormFieldsSection`), and the Explain search query is built from the page text without it. For every other request the block is ordinary page text for the privacy filter. With the checkbox unchecked nothing from the page is read, form fields included; a quick action then works on the question box and attachments only, and says so when there is nothing to work on.

## Translation sources and the untrusted boundary

Translate sends its source as numbered lines and rebuilds the layout in code (`translate-lines.js`). When text files or ZIP entries are attached, the current page (or the selected text) and every attached text are translated as one document: each source opens with a marker line such as `===== ATTACHMENT: notes.txt =====`. The markers are layout - `prepareLineTranslation` keeps them as static lines, so they are never numbered, never sent to the model and never translated; they come back verbatim as dividers between the translated sections, and the conversation title is taken from the first source's text.

The numbered lines of a selection translation (highlighted text, text typed in the question box, or the merged page-and-attachments source) are third-party content. They travel in the request's `UNTRUSTED TRANSLATION SOURCE` block - the same random per-request boundary id as the page data and attachment blocks, with the boundary rules and a translation-source instruction - never appended to the user's own words. A header inside the block lists the sections with their `[n]` line ranges (`[1]-[12] CURRENT PAGE; [13]-[20] ATTACHMENT: notes.txt`), so the model still knows where a file begins. An attached image cannot take part in a text-sourced translation: it is not sent, and the panel says so. Images are the source only when no text source exists.

## Privacy filter: credential coverage and known gaps

The privacy filter (`privacy/pii-filter.js`) is pattern based: it is a safety net, not a guarantee. For credentials it recognises two kinds of shape.

**Tokens with a fixed prefix** are replaced with `[API_KEY]` wherever they appear: AWS access key IDs (`AKIA` / `ASIA`), Google API keys (`AIza`), GitHub (`ghp_` and siblings, `github_pat_`), GitLab (`glpat-`), Slack (`xox*-`), Stripe (`sk_live_` and siblings), OpenAI / Anthropic (`sk-`), Groq (`gsk_`), Tavily (`tvly-`), HuggingFace (`hf_`), npm (`npm_`), Replicate (`r8_`), Google OAuth access tokens (`ya29.`, including the service-account form `ya29.c.`), PyPI (`pypi-`), xAI (`xai-`), Perplexity (`pplx-`), DigitalOcean (`dop_v1_`), Mailgun (`key-` plus 32 hex characters), SendGrid, Telegram bot tokens, Slack / Discord webhook URLs, JWTs and PEM private keys.

**Secrets recognised by where they sit**: `Bearer` / `Basic` credentials, `Cookie` headers and session cookies, `name = value` pairs whose name contains `secret`, `token`, `password` or `api key`, `user:pass@host` URLs, and URL query parameters whose name ends in `api_key`, `token`, `sig`, `signature`, `secret`, `password`, `pwd` or `credential` (so `X-Amz-Signature`, `X-Amz-Security-Token`, `X-Amz-Credential`, `X-Goog-Signature` and `x-api-key` in a presigned URL are covered), plus the bare names `key` and `auth`.

**Known gap: a bare AWS secret access key.** The 40-character secret that pairs with an `AKIA…` key ID has no prefix and no fixed structure (it is 40 characters of base64 alphabet), so on its own it cannot be told apart from a hash, a commit id or any other long random string. A rule loose enough to catch it would also redact every 40-character identifier on a page, so the filter deliberately does not try. It is still redacted when it follows a recognisable label (`AWS_SECRET_ACCESS_KEY=…`, `aws_secret_access_key: …`, `"secretAccessKey": "…"`), which is how it normally appears in configuration files, shell history and error messages. If you paste one without any label, redact it yourself before sending.

**Full-width forms.** A value typed in full-width form (`０９０－１２３４－５６７８`, a card number grouped with ideographic spaces, a resident ID ending in `Ｘ`, `ｊａｎｅ＠ｅｘａｍｐｌｅ．ｃｏｍ`) is recognised like its ASCII spelling. The rules run on an ASCII-folded copy of the text and the placeholder is put into the original, so the text around the value is left exactly as typed and the reply shows the value back as you typed it. The fold covers digits, Latin letters, `－ ． ＋ ＠` and the ideographic space. It deliberately leaves the full-width colon and slash, and CJK punctuation, alone: several rules refuse a match right after an ASCII colon, and a Chinese or Japanese label is usually followed by exactly that colon, so folding it would stop redacting values such as `MAC地址：00:1A:2B:3C:4D:5E`. As a result, full-width parentheses and other hyphen-like characters (`ー`, `−`) inside a number are still not recognised.
