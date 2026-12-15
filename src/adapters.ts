import { reportedUsage, CliError, type ModelRequest, type ModelReply, type Provider } from "./provider.js";

export function alternative(kind: "anthropic" | "compatible", endpoint: string, key: string, send = fetch, timeoutMs = 30000): Provider {
  const claude = kind === "anthropic";
  return {
    async generate(req: ModelRequest, signal) {
      const messages: unknown[] = [];
      const system: string[] = [];
      // Preserve the provider's original group and pair every result by ID.
      for (let index=0;index<req.messages.length;){
        const m=req.messages[index++];
        if (m.role==="reasoning") continue;
        if (m.role==="system" && claude) system.push(m.content);
        else if (m.role==="call"){
          const calls=[m];
          while(req.messages[index]?.role==="call") calls.push(req.messages[index++] as typeof m);
          messages.push(claude ?
            {role:"assistant",content:calls.map(c=>({type:"tool_use",id:c.id,name:c.name,input:JSON.parse(c.arguments)}))} :
            {role:"assistant",content:null,tool_calls:calls.map(c=>({id:c.id,type:"function",function:{name:c.name,arguments:c.arguments}}))});
        }else if(m.role==="result"){
          if(!claude) messages.push({role:"tool",tool_call_id:m.id,content:m.output});
          else {
            const results=[m];
            while(req.messages[index]?.role==="result") results.push(req.messages[index++] as typeof m);
            messages.push({role:"user",content:results.map(r=>({type:"tool_result",tool_use_id:r.id,content:r.output}))});
          }
        }else messages.push(m);
      }
      // Flash tool turns use the non-thinking protocol tested with the public fixture.
      const flash = kind === "compatible" && endpoint === "https://api.deepseek.com/chat/completions"
        && req.model === "deepseek-flash";
      const request = {
        ...(flash ? { thinking: { type: "disabled" } } : {}),
        model: req.model, messages, max_tokens: Math.min(1024,req.maxOutputTokens ?? 1024), system: system.length ? system.join("\n") : undefined,
        tools:req.tools.length ? req.tools.map(t => claude ? {name:t.name, description:t.description, input_schema:t.parameters} : {type:"function",function:t}) : undefined,
        tool_choice: !req.tools.length ? undefined : claude ? {type:req.forceTool ? "tool" : "auto", name:req.forceTool, disable_parallel_tool_use:!req.parallel} :
          req.forceTool ? {type:"function",function:{name:req.forceTool}} : "auto",
      };
      const controller = new AbortController();
      const stop = () => controller.abort();
      signal?.addEventListener("abort",stop,{once:true});
      const timer = setTimeout(stop,timeoutMs);
      let usage:ModelReply["usage"];
      try {
        signal?.throwIfAborted();
        const headers = new Headers({"content-type":"application/json"});
        if (claude) {
          headers.set("anthropic-version","2023-06-01");
          headers.set("x-api-key",key);
        } else headers.set("Authorization","Bearer "+key);
        const response = await send(endpoint,{headers,method:"POST",signal:controller.signal,redirect:"error",body:JSON.stringify(request)});
        const data = await response.json().catch(()=>null) as Record<string,any> | null;
        usage=reportedUsage(data,kind);
        if ([401,403].includes(response.status)) throw new CliError("auth");
        if (response.status===429) throw new CliError("limit");
        if (response.status===408 || response.status===504) throw new CliError("timeout");
        if (response.status>=500) throw new CliError("service");
        if (!response.ok) throw new CliError("invalid");
        if (!data) throw new CliError("response");
        const reply:ModelReply = {text:"",calls:[]};
        const message = data.choices?.[0]?.message;
        const blocks = claude ? data.content : message?.tool_calls ?? [];
        if (!Array.isArray(blocks) || (!claude && !message)) throw new CliError("response");
        if (!claude && typeof message.content==="string") reply.text = message.content;
        for (const item of blocks) {
          if (!item || typeof item !== "object") throw new CliError("response");
          if (claude && item.type === "text") {
            if (typeof item.text !== "string") throw new CliError("response");
            reply.text += item.text;
            continue;
          }
          if (item.type !== (claude ? "tool_use" : "function")) throw new CliError("tools");
          const name = claude ? item.name : item.function?.name;
          const args = claude ? JSON.stringify(item.input) : item.function?.arguments;
          if (![name,args,item.id].every(v=>typeof v==="string" && v)) throw new CliError("response");
          reply.calls.push({role:"call",id:item.id,name,arguments:args});
        }
        if(usage)reply.usage=usage;
        return reply;
      } catch (e) {
        if (signal?.aborted) throw new CliError("cancelled");
        if (controller.signal.aborted) throw new CliError("timeout");
        if (e instanceof CliError) {e.usage=usage;throw e;}
        throw new CliError("network");
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort",stop);
      }
    },
  };
}
