#!/usr/bin/env node
// Optional live check; intentionally excluded from CI because it consumes API quota.
// Run: NVIDIA_API_KEY=... node scripts/test-nvidia-live.mjs
import assert from "node:assert/strict";
import { MODELS } from "../models.js";
const key=String(process.env.NVIDIA_API_KEY||"").trim();
if(!key){console.log("SKIP: NVIDIA_API_KEY is not set.");process.exit(0);}
for(const model of MODELS.filter(m=>m.provider==="nvidia")){
 const response=await fetch("https://integrate.api.nvidia.com/v1/chat/completions",{method:"POST",headers:{"Content-Type":"application/json",Authorization:`Bearer ${key}`},body:JSON.stringify({model:model.apiModel,messages:[{role:"user",content:"Reply OK."}],stream:true,max_tokens:model.maxOutputTokens||8192})});
 const body=await response.text();
 assert.equal(response.ok,true,`${model.id}: HTTP ${response.status}: ${body.slice(0,1000)}`);
 assert.match(body,/data: \[DONE\]|"finish_reason"\s*:/,`${model.id}: stream has terminal event`);
 assert.doesNotMatch(body,/"error"\s*:/,`${model.id}: no provider error`);
 console.log(`PASS ${model.id}: HTTP ${response.status}, max_tokens=${model.maxOutputTokens||8192}`);
}
