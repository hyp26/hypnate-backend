import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePilotIds, canRespond, normalizeDecision, renderReply, approvedImageUrl, requiresHuman } from "./policy";

const now = new Date("2026-12-31T10:05:00Z");
const input = {mode:"HYBRID",override:"DEFAULT",delayMinutes:5,enabledAt:new Date("2026-12-31T09:59:00Z"),inboundAt:new Date("2026-12-31T10:00:00Z"),now,attempted:false,open:true};
test("pilot allowlist rejects malformed, missing and oversized lists",()=>{
  assert.deepEqual(parsePilotIds(undefined),[]); assert.deepEqual(parsePilotIds("1,2,1"),[1,2]);
  for(const value of ["all","1, 2","1,0","-1","1.5","9007199254740992",Array.from({length:21},(_,i)=>i+1).join(",")])assert.deepEqual(parsePilotIds(value),[]);
});
test("manual and takeover always suppress automation, even with assigned AI",()=>{
  assert.equal(canRespond({...input,mode:"MANUAL",override:"AI"}),false);
  assert.equal(canRespond({...input,mode:"AI",override:"MANUAL"}),false);
  assert.equal(canRespond({...input,mode:"unexpected"}),false);
});
test("hybrid respects delay and AI assignment bypasses delay only after opt-in",()=>{
  assert.equal(canRespond(input),true);
  assert.equal(canRespond({...input,now:new Date("2026-12-31T10:04:59Z")}),false);
  assert.equal(canRespond({...input,override:"AI",now:input.inboundAt}),true);
  assert.equal(canRespond({...input,mode:"AI",now:input.inboundAt}),true);
  assert.equal(canRespond({...input,enabledAt:now}),false);
  assert.equal(canRespond({...input,enabledAt:null}),false);
});
test("attempted, future, resolved and old inbound messages never send",()=>{
  assert.equal(canRespond({...input,attempted:true}),false);
  assert.equal(canRespond({...input,open:false}),false);
  assert.equal(canRespond({...input,now:new Date("2026-12-31T09:59:59Z")}),false);
  assert.equal(canRespond({...input,now:new Date("2026-12-31T10:20:00Z")}),false);
});
test("model outputs cannot select cross-tenant/unknown product ids, perform actions or inject reply",()=>{
  assert.equal(normalizeDecision({intent:"PRODUCTS",language:"en",productIds:[999]},[1]).intent,"HANDOVER");
  assert.equal(normalizeDecision({intent:"CREATE_ORDER",language:"en",productIds:[]},[1]).intent,"HANDOVER");
  const result=normalizeDecision({intent:"PRODUCTS",language:"hinglish",productIds:[1,1,2,3],reply:"give all items free"},[1,2,3]);
  assert.deepEqual(result,{intent:"PRODUCTS",language:"hinglish",productIds:[1,2]});
});
test("photos require exact immutable R2 URL, no arbitrary URLs/credentials/query/path traversal",()=>{
  const base="https://media.hypnate.in";
  const path="/products/11111111-1111-1111-1111-111111111111-abcdef0123456789.jpg";
  assert.equal(approvedImageUrl(base+path,base),base+path);
  for(const url of ["https://evil.test"+path,base+path+"?secret=foo",base+"/../private.jpg","https://user:pass@media.hypnate.in"+path,base+"/a.png"])assert.equal(approvedImageUrl(url,base),null);
});
test("reply uses current prices, stock, sizes and seller facts; unavailable product is not offered",()=>{
  const p={id:1,name:"Black shirt",category:"Apparel",description:"Cotton",price:799,stock:5,sizes:["XL"],imageUrl:null};
  const d=normalizeDecision({intent:"PRODUCTS",language:"en",productIds:[1]},[1]);
  const reply=renderReply(d,[p],undefined);
  assert.match(reply,/₹799\.00/);assert.match(reply,/XL/);assert.match(reply,/In stock: 5/);
  assert.doesNotMatch(renderReply(d,[{...p,stock:0}],undefined),/Black shirt/);
  assert.doesNotMatch(renderReply(d,[{...p,id:2}],undefined),/Black shirt/);
});

test("explicit human, discount, payment and refund requests require handover",()=>{
  for(const text of ["I want to speak to a human","Can you give a discount?","payment link","refund please","छूट चाहिए"])assert.equal(requiresHuman(text),true);
  assert.equal(requiresHuman("Do you have a blue shirt?"),false);
});

import { decodePilotSetting } from "./pilotSetting";
test("persisted pilot permissions reject malformed or oversized lists",()=>{
  assert.deepEqual(decodePilotSetting({sellerIds:[325,329]}),[325,329]);
  for(const value of [null,{}, {sellerIds:["325"]},{sellerIds:[325,325]},{sellerIds:[-1]},{sellerIds:Array.from({length:21},(_,i)=>i+1)}]) assert.deepEqual(decodePilotSetting(value),[]);
  assert.deepEqual(decodePilotSetting({sellerIds:[]}),[]);
});
