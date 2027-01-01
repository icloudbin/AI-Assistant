#!/usr/bin/env node
import assert from "node:assert/strict";
import { MODELS, findKnownModel } from "../models.js";
import { PROVIDER_HANDLERS, SUPPORTED_PROVIDERS, dispatchProvider } from "../provider-router.js";
assert.deepEqual(SUPPORTED_PROVIDERS, Object.keys(PROVIDER_HANDLERS));
assert.deepEqual([...SUPPORTED_PROVIDERS].sort(), ["deepseek","groq","nvidia"]);
assert.ok(MODELS.every(m => Object.hasOwn(PROVIDER_HANDLERS,m.provider)));
for (const model of MODELS) {
  let routed;
  const handlers = Object.fromEntries(SUPPORTED_PROVIDERS.map(p => [p, async (...args) => { routed={provider:p,args}; }]));
  const canonical=findKnownModel(model.id);
  assert.equal(canonical,model);
  await dispatchProvider(canonical,"question",{text:"page"},[],[],{},handlers);
  assert.equal(routed.provider,model.provider);
  assert.equal(routed.args[0],model);
}
let called=false;
await dispatchProvider(findKnownModel("nvidia-nemotron-3.5-super-vl-120b"),"q",null,[],[{dataUrl:"data:image/png;base64,AA=="}],{}, {nvidia:async()=>{called=true;}});
assert.equal(called,true);
await assert.rejects(() => dispatchProvider(findKnownModel("nvidia-nemotron-3.5-lightning-30b"),"q",null,[],[{dataUrl:"data:image/png;base64,AA=="}],{}, {nvidia:async()=>{throw Error("must not run");}}),/does not support image input/);
await assert.rejects(() => dispatchProvider({provider:"retired"},"q",null,[],[],{},{}),/Unsupported provider/);
console.log("OK: provider registry and production dispatcher route every catalog model and enforce vision capability.");
