Privacy Policy for AI Assistant

Effective Date: December 26, 2026

AI Assistant ("the Extension") is a browser extension that provides AI assistance for webpages, selected webpage text, and user-provided files. This Privacy Policy explains what information the Extension processes, how it is used, and when it is shared with third-party services.

1. Information Stored by the Extension

The Extension stores certain information locally in the user's browser using Chrome's local storage facilities. This may include:

AI provider API keys entered by the user, including an optional Tavily Search API key for web-grounded Fact Check
User-selected AI model and provider settings
Custom prompts configured by the user
Interface language and translation preferences
Voice input language preference
Locally saved conversation history
Privacy filter, page reading checkbox, page screenshot and automatic web search preferences
Temporary information required to pass a user-initiated context-menu action to the Side Panel

The Extension does not transmit these locally stored settings to the Extension developer's servers.

API keys are stored locally and are used only to authenticate requests to the AI provider selected by the user. API keys are not included in conversation-history backup ZIP files.

2. Webpage Content

When the user requests an operation that requires webpage context, the Extension may access content from the webpage currently being viewed.

Depending on the user's action, this may include:

Webpage text
Webpage title
Webpage URL
Text explicitly selected by the user
Content from the current webpage required for an AI request

Examples include asking questions about the current page, summarizing, translating, explaining, extracting key points, and fact-checking selected text.

The Extension is designed to use the current active webpage and refresh its context when the user changes tabs or navigates to another page.

When the Read current page checkbox is unchecked, ordinary questions are not sent with the current webpage content as context.

"Read current page" is a checkbox in the side panel, checked by default: with it checked, the current page is sent with ordinary questions; unchecking it stops that until it is checked again. The side panel's context bar shows which page (title and site) would be sent with the next question.

The quick actions (Summarize, Translate, Explain, Key Points and Fact Check) follow the "Read current page" checkbox. When it is checked, they may use the current page and, for Fact Check, text selected on that page. When it is unchecked, they use only the question entered in the side panel and files or images the user attached; they do not read the current page or its selection. There are no site lists and no per-send confirmation dialogs; the privacy filter described below applies to text that is sent.

Form fields: when "Read current page" is checked, the page text also includes the values currently entered in the page's visible form fields (text boxes, text areas, drop-down selections and checked boxes) together with their labels, so that a question about a form can be answered. Never included: password fields, one-time codes and PINs, card security codes, captcha and security answers, and search boxes. These values are treated like the rest of the page text: the privacy filter described below applies before they are sent, and when "Read current page" is unchecked they are not read at all. A Fact Check never includes them, and they are never used as a search query.

Page screenshot and images: only if the user turns on "Page screenshot and images" in Settings (off by default) and "Read current page" is checked, the quick actions also capture a screenshot of the visible part of the current tab and up to a few of the page's images and send them to the selected AI provider. When "Read current page" is unchecked, quick actions do not capture or send page screenshots or page images. These images are sent as they appear, including any personal information visible on the page; the privacy filter described below cannot redact images. Images the user attaches themselves are sent as described in section 3.

Automatic web search: when "Automatically search the web when the page cannot answer a question" is on in Settings (ON by default; unchecking it stops automatic lookups) and a Tavily API key has been added, the Extension sends the user's question text to Tavily whenever it judges that the current page and attached text cannot answer it (for example, the question mentions a year that the page does not contain). This can also occur when "Read current page" is unchecked, because no page text is available for comparison. With this setting turned off, a question is sent to Tavily only when the user explicitly asks for a web search (for example "search the web"), uses the Explain quick action, or runs Fact Check. The privacy filter described below is applied to what is sent to Tavily, with one exception described in the next paragraph (Fact Check). An automatic lookup never restores a name: if the question contains a name that the privacy filter has replaced with a placeholder, the automatic lookup is skipped and nothing is sent to Tavily. Only when the user explicitly asks for a web search (for example "search the web") are name placeholders restored in that search query, because a search about a person or a public fact is useless with the name blinded (every other kind of redacted text stays redacted).

Fact Check is exempt from the privacy filter, deliberately and in full. A fact check verifies claims the user selected on a page (or claims mined from the page they asked about): the real values ARE the claim, and a placeholder such as [NAME#1] or [ADDRESS] could be neither searched for nor judged. The Fact Check request therefore skips the filter entirely: the user's question, any page text or highlighted text included in the request, and the web-search evidence are sent to Tavily and to the selected AI provider exactly as they appear, including any personal information they contain. Page text and highlighted text are included only when "Read current page" is on; when it is off, Fact Check is limited to the user's question and attached files or images, and neither the page, its selection nor anything typed into its form fields is read. Values typed into the page's form fields are never part of a Fact Check, whichever state the checkbox is in. No other request type is affected.

Privacy filter: unless the user turns it off in Settings (on by default), the Extension locally replaces recognisable personal and sensitive text (such as emails, phone numbers, card and ID numbers, IP addresses, API keys, tokens, passwords, session cookies, MAC addresses, street addresses, and names that follow a clear label such as "Name:" or "My name is") with numbered placeholders such as [EMAIL#1] before the question, page text, attachment text and conversation history are sent to an AI provider or to Tavily. The custom prompt for the request is also processed by the same filter before it is sent to the selected AI provider. Two deliberate exceptions keep the features that need real values working: a Fact Check request skips the filter entirely (see the paragraph above), and name placeholders are restored in the Tavily query of a web search the user explicitly asked for (automatic lookups never restore names - one that would carry a name is skipped instead). Apart from those, the AI provider and Tavily receive placeholders, never raw values. The filter is pattern based and is a safety net, not a guarantee. The mapping between a placeholder and the original text is kept in the Extension's memory for the duration of that one request, and it is never sent to any AI provider, search service or the Extension developer. An AI reply is stored locally in placeholder form together with the part of the mapping that reply uses, so the panel can put your original text back into what you see later (for example after reopening the side panel, or in a translation); the same mapping is included in locally exported backup ZIP files of the conversation history. It never leaves the browser.

Images in AI replies: remote images that appear in an AI reply are not loaded automatically. They are fetched, through the Extension, only when the user clicks the placeholder, and only from a short list of well-known image hosts. For any other address the placeholder says that the image is not loaded and nothing is requested; the user can still open the address in a browser tab, which sends the whole address to that site.

3. User-Provided Files

The Extension allows users to attach supported files, including images, text, HTML, and ZIP files containing supported text or HTML content.

When a user submits a request involving an attachment, the relevant file content or image data may be sent to the AI provider selected by the user as part of that request.

Files are processed within the Extension and are not uploaded to a server operated by the Extension developer.

4. Conversation History

Conversation history is stored locally in the user's browser.

When a user asks a follow-up question, relevant conversation history may be included in the request sent to the selected AI provider to maintain conversational context.

The Extension does not maintain a separate developer-operated database of conversation history.

Users can delete locally stored conversation history through the Extension's History Management settings.

Users can also export conversation history to a local ZIP backup file and restore it later. Backup and restore operations are performed locally by the Extension.

5. Custom Prompts

Users may configure a custom prompt in the Extension settings.

When a user submits an AI request, the configured custom prompt may be included in the request sent to the selected AI provider. When the privacy filter is enabled, the custom prompt is processed by the same local, request-scoped PII filter as the question, webpage context, attachments and conversation history before it is sent. If the user disables the privacy filter, the custom prompt is sent without this filtering. As described in section 2, pattern-based filtering is not a guarantee that all personal or sensitive information will be detected.

Custom prompts are stored locally in the user's browser and are not sent to the Extension developer's servers.

6. Third-Party AI Services

The Extension does not provide its own AI inference server. Depending on the model selected by the user, requests may be sent directly from the Extension to one of the following third-party services:

DeepSeek — https://api.deepseek.com
Groq — https://api.groq.com
- Tavily — https://api.tavily.com (only when the user has added a Tavily API key; used for online research when the user asks for a web search, uses Explain, or runs Fact Check, and for automatic lookups for questions the current page cannot answer when "Automatically search the web" is on in Settings, which it is by default and can be turned off)

The information sent to the selected provider may include the user's question, relevant conversation history, custom prompt, webpage context, selected webpage text, and attached images or extracted file content.

The selected provider processes that information according to its own privacy policy, terms, retention practices, and applicable laws. Users should review the privacy policy of the AI provider they choose.

The Extension does not send a request to all providers simultaneously. A request is sent only to the provider associated with the model selected by the user.

7. API Keys

Users provide their own API keys for supported AI services.

API keys are stored locally in the browser and are used to authenticate requests sent directly to the corresponding AI provider.

The Extension developer does not receive, store, or operate a central database of user API keys.

Users are responsible for protecting their API keys and complying with the terms and usage policies of the corresponding AI provider.

8. Voice Input

The Extension provides optional English and Mandarin voice input using the browser's Speech Recognition API.

Voice input is used to convert speech into text for the user's question. The resulting transcript is inserted into the question input and may be sent to the selected AI provider when the user submits the request.

The Extension does not intentionally store audio recordings.

Depending on the browser and its speech-recognition implementation, speech processing may involve a browser-provided speech recognition service. Such processing is subject to the applicable browser/provider privacy practices.

9. Context Menu Actions

When a user selects webpage text and explicitly chooses an AI action from the browser context menu, the selected text is passed to the Extension for the requested operation.

Supported actions include:

Translate - the selected text is translated into the Preferred Translation Language chosen in Settings

The selected text is used only for the user-requested operation. The Extension does not automatically process all webpage selections or monitor right-click activity. The selected text and the page URL are held only in the browser's in-memory session storage until the action runs (or for at most two minutes, whichever comes first); they are never written to disk.

10. Data Sharing

The Extension does not sell user data.

The Extension does not share user data with advertisers, data brokers, or analytics providers.

User information may be transmitted to the third-party AI provider explicitly selected by the user, as necessary to fulfill the user's AI request.

The Extension developer does not operate a backend service that receives or stores the user's webpage content, conversations, attached files, or API keys. When online Fact Check is enabled, selected factual claims are sent directly from the extension service worker to Tavily for web search; the returned search evidence is then sent to the selected AI provider for analysis.

11. Browsing History and Tracking

The Extension does not intentionally collect or maintain the user's browsing history.

The Extension may access the currently active tab and webpage when needed for a requested AI operation. It uses this information to ensure that page-related requests are associated with the webpage the user is currently viewing.

The Extension does not use webpage access to create advertising profiles, track browsing behavior, record clicks or keystrokes, or monitor the user's activity across websites.

12. Data Security

The Extension is designed to keep user settings and conversation history in the browser's local storage.

However, when information is sent to a third-party AI provider, that provider's systems and security practices apply to the transmitted information. Users should avoid submitting information they do not want to send to the selected third-party service.

13. User Control

Users can control whether webpage content is included in ordinary AI requests and predefined quick actions (such as Summarize, Translate, Explain, and Key Points) through the Read current page checkbox in the side panel. When the checkbox is off, these operations must not read or transmit the current webpage or its form contents.

Users can also:

Delete local conversation history
Change or remove stored API keys
Change AI providers and models
Change custom prompts
Remove attached files before submitting a request
Export or restore local conversation history
14. Children's Privacy

The Extension is not specifically directed toward children and does not knowingly collect personal information from children.

15. Changes to This Privacy Policy

This Privacy Policy may be updated when the Extension's data practices or functionality change. The updated version will be published at the same policy URL, and the effective date will be updated accordingly.

16. Contact

For questions regarding this Privacy Policy or the Extension's data practices, please leave a message on GitHub.