import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { projectMemory } from "../../dist/memory.js";
import { alternative } from "../../dist/adapters.js";
import { authorize } from "../../dist/connect.js";

test("sessions are project and endpoint isolated, stale after source edits and forgettable",async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),"sessions-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const root=path.join(dir,"one"), other=path.join(dir,"two");
  await mkdir(root); await mkdir(other);
  const first=await projectMemory(root,"a",dir);
  const history=[{role:"user",content:"question"},{role:"assistant",content:"map static"}];
  await first.save(history);
  assert.deepEqual(await first.resume(),history);
  for(const m of [await projectMemory(other,"a",dir),await projectMemory(root,"b",dir)]) assert.equal(await m.show(),null);
  await writeFile(path.join(root,"app.tsx"),"export default 1");
  await assert.rejects(first.resume(),{code:"stale"});
  await first.clear();
  assert.equal(await first.show(),null);
});
test("alternative endpoints never inherit OpenAI credentials or a mismatched binding",async()=>{
  const env={OPENAI_API_KEY:"x",GOVERN_UI_COMPAT_URL:"https://example.invalid/v1"};
  const options={model:"demo",allowNetwork:true,notice(){}};
  for(const service of ["compatible","anthropic"]) await assert.rejects(authorize({...options,service},"probe",{env}),{code:"key"});
  env.GOVERN_UI_COMPAT_KEY="someone";
  await assert.rejects(authorize({...options,service:"compatible"},"probe",{env}),{code:"config"});
});
for(const kind of ["anthropic","compatible"]) test(kind+" round trip, IDs, usage and failures",async()=>{
  const mock=async (_,opts)=>{
    const body=JSON.parse(opts.body);
    const claude=kind==="anthropic";
    assert.equal(opts.redirect,"error");
    assert.equal(claude ? body.messages.at(-1).content[0].tool_use_id : body.messages.at(-1).tool_call_id,"a");
    return Response.json(claude ? {content:[{type:"tool_use",id:"b",name:"map",input:{}}],usage:{input_tokens:7,output_tokens:3}}:
      {choices:[{message:{tool_calls:[{id:"b",type:"function",function:{name:"map",arguments:"{}"}}]}}],usage:{prompt_tokens:7,completion_tokens:3}});
  };
  const request={model:"demo",tools:[],messages:[{role:"call",id:"a",name:"changes",arguments:"{}"},{role:"result",id:"a",output:"ok"}]};
  const provider=alternative(kind,"https://example.invalid/v1","test",mock);
  const result=await provider.generate(request);
  assert.equal(result.calls[0].id,"b");
  assert.deepEqual(result.usage,{input:7,output:3});
  await assert.rejects(provider.generate(request,AbortSignal.abort()),{code:"cancelled"});
  await assert.rejects(alternative(kind,"https://example.invalid/v1","test",async()=>new Response("",{status:429})).generate(request),{code:"limit"});
});

test("provider costs use explicit prices only with complete token counts",async t=>{
  const {budgetProvider}=await import("../../dist/survey.js");
  const keys=["GOVERN_UI_INPUT_USD_PER_MILLION","GOVERN_UI_OUTPUT_USD_PER_MILLION"];
  for(const [i,k] of keys.entries()){
    const old=process.env[k];
    t.after(()=>{if(old===undefined) delete process.env[k];else process.env[k]=old;});
    process.env[k]=String(i+1);
  }
  let count=0;
  const meter=budgetProvider({generate:async()=>({text:"",calls:[],usage:count++?undefined:{input:10,output:20}})});
  await meter.generate({});
  assert.equal(meter.usage.usdEstimate,0.00005);
  await meter.generate({});
  assert.ok(meter.usage.estimated>0);
  assert.equal(meter.usage.usdEstimate,null);
});

test("only official DeepSeek Flash compatible requests disable thinking", async () => {
  const endpoint = "https://api.deepseek.com/chat/completions";
  for (const [url, model, expected] of [
    [endpoint, "deepseek-flash", true],
    [endpoint, "other", false],
    ["https://example.invalid/chat/completions", "deepseek-flash", false],
  ]) {
    let body;
    const client = alternative("compatible", url, "mock", async (_, options) => {
      body = JSON.parse(options.body);
      return Response.json({ choices: [{ message: { content: "DONE" } }] });
    });
    await client.generate({ model, messages: [], tools: [] });
    assert.deepEqual(body.thinking, expected ? { type: "disabled" } : undefined);
  }
});

test("Anthropic keeps a group of tool uses and their matching results in two messages",async()=>{
 let body;
 const provider=alternative("anthropic","https://example.invalid","fake",async(_,opts)=>{
   body=JSON.parse(opts.body);
   return Response.json({content:[{type:"text",text:"DONE"}]});
 });
 const ids=["x","y"];
 await provider.generate({model:"demo",tools:[],messages:[
   ...ids.map(id=>({role:"call",name:"map",id,arguments:"{}"})),
   ...ids.map(id=>({role:"result",output:"{}",id}))
 ]});
 assert.deepEqual(body.messages.map(m=>m.role),["assistant","user"]);
 assert.deepEqual(body.messages[0].content.map(b=>b.id),ids);
 assert.deepEqual(body.messages[1].content.map(b=>b.tool_use_id),ids);
});

test("input reservation blocks an unaffordable request and caps the next output", async t=>{
  const {budgetProvider}=await import("../../dist/survey.js");
  for(const name of ["GOVERN_UI_INPUT_USD_PER_MILLION","GOVERN_UI_OUTPUT_USD_PER_MILLION"]){
    const old=process.env[name];
    t.after(()=>{if(old===undefined)delete process.env[name];else process.env[name]=old});
    process.env[name]="1";
  }
  const requests=[];
  const meter=budgetProvider({generate:async req=>{
    requests.push(req);return {calls:[],text:"",usage:{input:100,output:70}};
  }},16000,false,0.0002);
  const req={model:"test",tools:[],messages:[{role:"user",content:"short"}]};
  await meter.generate(req);
  assert.ok(requests[0].maxOutputTokens>16 && requests[0].maxOutputTokens<200);
  await assert.rejects(meter.generate(req),{code:"budget"});
  assert.equal(requests.length,1);
});

test("compaction retains call pairs, recent results and whole lines from multiple sources",async ()=>{
  const {compactTranscript,compactExcerpts}=await import("../../dist/context.js");
  const rows=[1,2].flatMap(n=>[{role:"call",id:String(n),name:"read",arguments:"{}"},
    {role:"result",id:String(n),output:JSON.stringify({receipt:"E"+n,counts:{lines:10},lines:"x".repeat(14000)})}]);
  const out=compactTranscript(rows,4000);
  assert.deepEqual(out.map(r=>r.id),["1","1","2","2"]);
  assert.equal(JSON.parse(out[1].output).receipt,"E1");
  assert.equal(JSON.parse(out[1].output).compacted,true);
  assert.equal(out[3].output,rows[3].output);
  const excerpts=[1,2].map(n=>({file:n+".tsx",lines:Array.from({length:40},(_,i)=>"[E"+n+":"+(i+1)+"] "+"x".repeat(100))}));
  const result=compactExcerpts(excerpts,1200);
  assert.ok(result.omittedLines>0);
  assert.equal(result.excerpts.length,2);
  for(const [i,item] of result.excerpts.entries()) assert.equal(item.lines[0],excerpts[i].lines[0]);
});
