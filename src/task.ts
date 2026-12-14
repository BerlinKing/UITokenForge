import { createHash, randomUUID } from "node:crypto";
import { CliError, type ModelReply } from "./provider.js";

export type Call = ModelReply["calls"][number];
export type Status = "static" | "partial" | "blocked" | "verified" | "failed";
type Step = { id:string; tool:string; args:string; revision:number; status:Status; evidence:string; source:string };
export const fingerprint = (value:unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const operations = ["locate","inspect","compare","consumers","preview","verify","recover","deliver"] as const;
export type Operation = typeof operations[number];

// Authority is never deserialized. A plan can only contain references to local results.
export class Task {
  readonly id = randomUUID();
  private ids=new Set<string>();
  private seen=new Set<string>();
  private rows:Step[]=[];
  private plans:Operation[][]=[];
  private attempted=0;
  constructor(readonly goal:string, readonly scope:string, readonly limit=20) {}
  plan(steps:Operation[]) {
    if (!steps.length || steps.length>8 || steps.some(step=>!operations.includes(step))) throw new CliError("denied");
    this.plans.push([...steps]);
  }
  begin(call:Call) {
    if (!/^[\w-]{1,128}$/.test(call.id) || this.ids.has(call.id) || this.rows.some(r=>r.id===call.id)) throw new CliError("denied");
    if (++this.attempted>this.limit) throw new CliError("budget");
    this.ids.add(call.id);
  }
  record(call:Call,args:Record<string,unknown>,source:string,status:Status,result:unknown) {
    if (!this.ids.delete(call.id) || this.rows.some(r=>r.id===call.id)) throw new CliError("denied");
    const normalized=fingerprint(Object.keys(args).sort().map(k=>[k,args[k]]));
    const key=fingerprint([call.name,normalized,source,result]);
    if (this.seen.has(key)) return null;
    this.seen.add(key);
    const evidence="E"+(this.rows.length+1);
    this.rows.push({id:call.id,tool:call.name,args:normalized,revision:this.plans.length,status,source,evidence});
    return evidence;
  }
  snapshot(stop:string) {
    return structuredClone({schema:"governui.task/1",id:this.id,scope:this.scope,goal:this.goal,
      plans:this.plans,steps:this.rows,stop});
  }
  static readOnly(data:unknown) {
    if (!data || typeof data!=="object" || !("schema" in data) || data.schema!=="governui.task/1")
      throw new CliError("stale");
    return {readOnly:true,history:structuredClone(data)};
  }
}
