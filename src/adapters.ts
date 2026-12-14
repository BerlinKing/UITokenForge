import { CliError, type ModelRequest, type ModelReply, type Provider } from "./provider.js";

export function alternative(kind: "anthropic" | "compatible", endpoint: string, key: string, send = fetch): Provider {
  const claude = kind === "anthropic";
  return {
    async generate(req: ModelRequest, signal) {
      const messages: unknown[] = [];
      const system: string[] = [];
      for (const m of req.messages) {
        if (m.role === "reasoning") continue;
        if (m.role === "system" && claude) system.push(m.content);
        else if (m.role === "call") messages.push(claude ?
          { role:"assistant", content:[{type:"tool_use", id:m.id, name:m.name, input:JSON.parse(m.arguments)}] } :
          { role:"assistant", content:null, tool_calls:[{id:m.id, type:"function", function:{name:m.name, arguments:m.arguments}}] });
        else if (m.role === "result") messages.push(claude ?
          { role:"user", content:[{type:"tool_result", tool_use_id:m.id, content:m.output}] } :
          { role:"tool", tool_call_id:m.id, content:m.output });
        else messages.push(m);
      }
      // Flash tool turns use the non-thinking protocol tested with the public fixture.
      const flash = kind === "compatible" && endpoint === "https://api.deepseek.com/chat/completions"
        && req.model === "deepseek-flash";
      const request = {
        ...(flash ? { thinking: { type: "disabled" } } : {}),
        model: req.model, messages, max_tokens: 1024, system: system.length ? system.join("\n") : undefined,
        tools:req.tools.map(t => claude ? {name:t.name, description:t.description, input_schema:t.parameters} : {type:"function",function:t}),
        tool_choice: claude ? {type:req.forceTool ? "tool" : "auto", name:req.forceTool, disable_parallel_tool_use:true} :
          req.forceTool ? {type:"function",function:{name:req.forceTool}} : "auto",
      };
      const controller = new AbortController();
      const stop = () => controller.abort();
      signal?.addEventListener("abort",stop,{once:true});
      const timer = setTimeout(stop,30000);
      try {
        signal?.throwIfAborted();
        const headers = new Headers({"content-type":"application/json"});
        if (claude) {
          headers.set("anthropic-version","2023-06-01");
          headers.set("x-api-key",key);
        } else headers.set("Authorization","Bearer "+key);
        const response = await send(endpoint,{headers,method:"POST",signal:controller.signal,redirect:"error",body:JSON.stringify(request)});
        if ([401,403].includes(response.status)) throw new CliError("auth");
        if (response.status===429) throw new CliError("limit");
        if (response.status>=500) throw new CliError("service");
        if (!response.ok) throw new CliError("invalid");
        const data = await response.json() as Record<string, any>;
        const reply:ModelReply = {text:"",calls:[]};
        const message = data.choices?.[0]?.message;
        const blocks = claude ? data.content : message?.tool_calls ?? [];
        if (!Array.isArray(blocks) || (!claude && !message)) throw new CliError("response");
        if (!claude && typeof message.content==="string") reply.text = message.content;
        for (const item of blocks) {
          if (claude && item.type === "text") { reply.text += item.text; continue; }
          if (item.type !== (claude ? "tool_use" : "function")) throw new CliError("tools");
          const name = claude ? item.name : item.function?.name;
          const args = claude ? JSON.stringify(item.input) : item.function?.arguments;
          if (![name,args,item.id].every(v=>typeof v==="string" && v)) throw new CliError("response");
          reply.calls.push({role:"call",id:item.id,name,arguments:args});
        }
        const input = data.usage?.[claude ? "input_tokens" : "prompt_tokens"];
        const output = data.usage?.[claude ? "output_tokens" : "completion_tokens"];
        if (Number.isSafeInteger(input) && Number.isSafeInteger(output)) reply.usage = {input,output};
        return reply;
      } catch (e) {
        if (signal?.aborted) throw new CliError("cancelled");
        if (controller.signal.aborted) throw new CliError("timeout");
        if (e instanceof CliError) throw e;
        throw new CliError("network");
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort",stop);
      }
    },
  };
}
