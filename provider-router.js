import { modelSupportsVision } from "./models.js";
import { streamDeepSeek, streamGroq, streamNvidia } from "./providers/openai-compatible.js";

// The allow-list and dispatch table are one source of truth.
export const PROVIDER_HANDLERS = Object.freeze({ deepseek: streamDeepSeek, groq: streamGroq, nvidia: streamNvidia });
export const SUPPORTED_PROVIDERS = Object.freeze(Object.keys(PROVIDER_HANDLERS));

export function dispatchProvider(model, question, pageContext, history, images, ctx, handlers = PROVIDER_HANDLERS) {
  if (!model || !Object.prototype.hasOwnProperty.call(handlers, model.provider)) {
    throw new Error(`Unsupported provider: ${String(model?.provider || "(missing)")}`);
  }
  if (images?.length && !modelSupportsVision(model)) {
    throw new Error(`Model "${model.id}" does not support image input.`);
  }
  return handlers[model.provider](model, question, pageContext, history, images, ctx);
}
