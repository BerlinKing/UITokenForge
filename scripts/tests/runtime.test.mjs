import test from "node:test";
import assert from "node:assert/strict";
import {fileURLToPath} from "node:url";
import {Task} from "../../dist/task.js";
import {inventory,draft,coverage} from "../lib/coverage.mjs";
import {investigate} from "../lib/investigate.mjs";
const root=fileURLToPath(new URL("./fixtures/agent",import.meta.url));

test("R12 replay distinguishes a narrow scan from a complete consumer inventory",async()=>{
  const inv=await inventory(root);
  const narrow=await investigate(root,"map",{scope:"packages"});
  const full=await investigate(root,"map");
  assert.equal(narrow.counts.pages,0);
  assert.equal(full.counts.pages,2);
  assert.ok(full.evidence.some(e=>e.file==="apps/settings/Page.tsx"&&e.line===3&&e.reason==="dynamic-class"));
  const m=draft(inv,"--color-action");
  assert.equal(m.functions.length,2);
  assert.equal(coverage(inv,m).accepted,false);
  assert.equal((await inventory(root)).source,inv.source);
});

test("R13 plan revisions cannot import authority, fabricate results or reuse IDs",()=>{
  const task=new Task("save",".");
  const c={id:"a",name:"map"};
  assert.throws(()=>task.record(c,{},"rev","static",{}));
  task.plan(["locate","compare"]);
  task.begin(c);
  assert.equal(task.record(c,{},"rev","static",{}),"E1");
  assert.throws(()=>task.begin(c));
  assert.throws(()=>task.plan(["shell"]));
  const snapshot=task.snapshot("pause");
  snapshot.steps[0].status="verified";
  assert.equal(task.snapshot("pause").steps[0].status,"static");
  assert.equal(Task.readOnly({...snapshot,approved:true}).readOnly,true);
  assert.throws(()=>Task.readOnly({schema:"unknown"}));
});
