import { mkdtemp, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
export const contract = {
  schema: "governui.component/1",
  version: 1,
  id: "ui.button",
  source: "lib/Button.tsx",
  name: "Button",
  origin: "design.md",
  layer: "L2",
  parts: ["root"],
  states: ["default", "hover"],
  styles: ["lib/base.css"],
  axes: { variant: ["primary", "alt", "danger"], size: ["sm", "md"] },
  combinations: [{ variant: "primary", size: "md" }],
  claims: [
    {
      part: "root",
      owner: "ui.button",
      owned: ["border-radius", "height", "background", "padding", "color"],
      layout: ["margin"],
    },
  ],
};
export async function sample() {
  const root = await mkdtemp(path.join(os.tmpdir(), "ownership-"));
  const put = async (file, content) => {
    const p = path.join(root, file);
    await mkdir(path.dirname(p), { recursive: true });
    await writeFile(p, content);
  };
  await put("contract.json", JSON.stringify(contract));
  await put("lib/package.json", JSON.stringify({ name: "@samples/controls", main: "./public.ts" }));
  await put("lib/public.ts", 'export {Button as Action} from "./Button"');
  await put(
    "lib/Button.tsx",
    `
 const v=cva("inline-flex",{variants:{
 variant:{primary:"bg-blue hover:bg-teal",alt:"bg-blue hover:bg-teal",danger:"bg-blue hover:bg-red"},
 size:{sm:"h-6",md:"h-9"}},defaultVariants:{variant:"primary",size:"md"},
 compoundVariants:[{size:"sm",variant:"alt",class:"px-2"}]});
 const oldClasses={sm:"h-7",md:"h-10"};
 export function Button(props){return <button {...props} className={cn("standard",v(props),props.old&&oldClasses[props.size],props.className)}/>}`,
  );
  await put(
    "lib/base.css",
    ".standard { border-radius:var(--radius); background:blue } :root { --radius:8px }",
  );
  await put(
    "lib/Forward.tsx",
    'import {Action as A} from "@samples/controls";export const Forward=p=><A {...p}/>;export const Other=p=><A {...p} size="sm"/>',
  );
  await put("other.tsx", 'export function Button(p){return <button {...p} className="independent"/>}');
  await put(
    "pages/Desk.tsx",
    `import {Forward as Main} from "../lib/Forward";
 import {Button as Independent} from "../other";
 import {Action} from "@samples/controls";
 const shared="h-12";
 export function Desk(){return <main>
 <Main id="follows" className="ml-auto"/>
 <Independent id="independent"/>
 <div className="panel"><Action id="conditional" className="hook"/></div>
 <Action id="override" style={{borderRadius:"22px"}} className="hook"/>
 <Action id="unknown" className={runtime()}/>
 <Action className="ml-auto rounded-[var(--radius)]"/>
 <Action className={shared}/>
 <Action className={shared}/>
 <Action className="h-12"/>
 <Action style={{"--radius":"12px"}}/>
 <button type="button" onClick={save} className="h-8 bg-blue"/>
 <button role="tab" type="button" className="h-8 bg-blue"/>
 </main>}`,
  );
  await put(
    "pages/More.tsx",
    `import {Action} from "@samples/controls";
 import {Hidden} from "../../external"; import(location);
 export function More(){return <Action className={cn("test-only",ok && "md:hover:px-3")} />}`,
  );
  await put(
    "app.css",
    ".dark :is(.panel, .dialog) .hook:hover{border-radius:18px} .independent{border-radius:6px} .absent button{height:4px} .hook{background:red} .panel .hook{background:blue!important}",
  );
  return { root, put };
}
