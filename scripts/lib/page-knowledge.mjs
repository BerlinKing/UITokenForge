import { sha } from "./utils.mjs";
import path from "node:path";
import { checklist } from "./coverage.mjs";

// Keep every required row. A source match can only establish a candidate.
// Runtime evidence and justified exemptions belong to the coverage validator.
const stateFor = { context: "context-menu", permission: "role" };
export function stateChecklist(signals) {
  const hits = new Map();
  for (const hit of signals) {
    const state =
      hit.kind === "dialog" && /drawer$/i.test(hit.tag) ? "drawer" : (stateFor[hit.kind] ?? hit.kind);
    if (!hits.has(state)) hits.set(state, []);
    hits.get(state).push(hit);
  }
  return Object.entries(checklist).flatMap(([group, states]) =>
    states.map((state) => {
      const samples = hits.get(state) ?? [];
      return {
        group,
        state,
        status: samples.length ? "yellow" : "red",
        count: samples.length,
        samples: samples.slice(0, 3),
      };
    }),
  );
}

// Resolve each instance with its own parent bindings. Never fuse two different
// callbacks just because the same child component is reused.
function expandHandler(handler, file, props, lookup, allowed) {
  const calls = [],
    digests = [],
    seen = new Set();
  function visit(h, source, bindings, depth) {
    if (!h || depth > 8 || seen.size >= 16 || seen.has(h) || !allowed(source)) return;
    seen.add(h);
    digests.push([source, h.digest]);
    for (const c of h.calls) {
      if (calls.length >= 48) return;
      calls.push({ ...c, file: source, depth: c.depth + depth });
      if (c.prop) {
        const parent = bindings?.get(c.prop);
        if (parent) visit(parent.handler, parent.file, parent.props, depth + c.depth + 1);
      } else if (c.ref) {
        const target = c.ref.target;
        if (allowed(target))
          visit(lookup.get(target)?.procedures?.get(c.ref.symbol), target, undefined, depth + c.depth + 1);
      }
    }
  }
  visit(handler, file, props, 0);
  return { ...handler, calls, digest: sha(JSON.stringify(digests), 64) };
}

export function pageKnowledge(page, lookup, modules, routes, expanded, allowed) {
  const file = page.implementation?.file ?? page.file;
  const components = [],
    signals = [],
    features = [],
    tokens = [],
    gaps = [];
  const key = (file, component) => JSON.stringify([file, component]);
  const queue = new Map([
    [key(file, page.component), { source: file, component: page.component, chain: [] }],
  ]);
  const files = new Set(),
    ordinals = new Map();
  let truncated = false;
  // Follow JSX calls, not all imported modules. A shared barrel can export
  // hundreds of unrelated controls. Retain the shortest observed call path.
  for (const { source, component, chain, props } of queue.values()) {
    const node = lookup.get(source);
    if (!node || !allowed(source)) {
      gaps.push({ file: source, reason: "unavailable-component" });
      continue;
    }
    const module = modules.find((m) => source.startsWith(m + "/")) ?? path.posix.dirname(source);
    const belongs = (item) => !component || item.owner === component;
    for (const hit of node.interactions.filter(belongs)) signals.push({ ...hit, file: source });
    if (!files.has(source)) {
      files.add(source);
      for (const ref of node.references) tokens.push({ ...ref, file: source });
      for (const gap of node.gaps) gaps.push({ ...gap, file: source });
    }
    for (const feature of node.features.filter(belongs)) {
      const { owner, tag, label, actions, states, styles, digest } = feature;
      const resolve = (h) => expandHandler(h, source, props, lookup, allowed);
      const handlers = feature.handlers.map(resolve);
      const dialogs = feature.dialogs.map((d) => ({ ...d, confirm: resolve(d.confirm) }));
      const anchor = JSON.stringify([page.file, source, owner, tag, label || actions]);
      const index = ordinals.get(anchor) ?? 0;
      ordinals.set(anchor, index + 1);
      const id = sha(JSON.stringify(["action", anchor, index]), 16);
      const parts = [
        [digest, actions],
        states,
        [handlers.map((h) => h.digest), dialogs.map((d) => [d.digest, d.confirm.digest])],
        styles.map(({ value, when }) => [value, when]),
        chain.map(({ tag, file, target }) => [tag, file, target]),
      ].map((part) => sha(JSON.stringify(part), 64));
      const revision = sha(JSON.stringify(parts), 64);
      // A sibling style branch can change without invalidating this branch.
      const conditions = new Set([
        ...states,
        ...styles.filter((s) => s.when.length).map((s) => s.when.join(" && ")),
      ]);
      const variants = [...conditions].map((condition) => {
        const values = styles
          .filter((s) => !s.when.length || s.when.join(" && ") === condition)
          .map((s) => s.value);
        const fields = [...parts];
        fields[0] = sha(JSON.stringify(actions), 64);
        fields[3] = sha(JSON.stringify(values), 64);
        return {
          condition,
          id: sha(JSON.stringify(["state", id, condition]), 16),
          parts: fields,
          revision: sha(JSON.stringify(fields), 64),
        };
      });
      features.push({
        ...feature,
        handlers,
        dialogs,
        file: source,
        module,
        chain,
        id,
        revision,
        parts,
        variants,
      });
    }
    for (const call of [...node.calls, ...node.localCalls].filter(belongs)) {
      const target = call.implementation ?? call.target;
      const bindings = new Map(
        (call.props ?? []).map((handler) => [handler.event, { handler, file: source, props }]),
      );
      const signature = [...bindings.values()].map(
        (b) => expandHandler(b.handler, source, props, lookup, allowed).digest,
      );
      const next = key(target, call.component) + (signature.length ? JSON.stringify(signature) : "");
      if (queue.has(next) || (!component && target === source)) continue;
      if (queue.size >= 512 || chain.length >= 12) {
        truncated = true;
        continue;
      }
      const edge = { tag: call.tag, file: source, line: call.line, target };
      components.push(edge);
      queue.set(next, {
        source: target,
        component: call.component,
        props: bindings,
        chain: [...chain, edge],
      });
    }
  }
  return {
    entry: page.file,
    file,
    expanded,
    revision: page.revision,
    routes,
    components,
    signals,
    features,
    module: modules.find((m) => file.startsWith(m + "/")) ?? path.posix.dirname(file),
    tokens,
    gaps,
    truncated,
    checklist: stateChecklist(signals),
  };
}
