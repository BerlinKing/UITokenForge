import { test } from "node:test";
import assert from "node:assert/strict";
import { compareAxis, reviewConsumers } from "../lib/component-review.mjs";
test("pair by state, theme, scale and remaining props; avoid missing-state equivalence", () => {
  const sample = (key, state, extra = {}) => ({
    key,
    group: "variant",
    theme: "dark",
    scale: 16,
    state,
    props: { variant: key, size: "md" },
    styles: { color: "red" },
    image: "a",
    ...extra,
  });
  const data = [
    sample("a", "hover"),
    sample("b", "default"),
    sample("a", "default", { image: "b" }),
    sample("a", "active"),
    sample("b", "active", { image: undefined, styles: { color: "blue" } }),
  ];
  const result = compareAxis(data, "variant", "a", "b", "both");
  assert.equal(result.compared, 2);
  assert.equal(result.pixelPairs, 1);
  assert.equal(result.differences.length, 2);
  assert.equal(result.missing.length, 1);
  assert.throws(() => compareAxis([...data, data[0]], "variant", "a", "b", "both"));
});
test("count global focus separately from local overrides and preserve all consumers", () => {
  const focus = { file: "a.css", line: 1, selector: "[data-suppress-focus-appearance] button:focus" };
  const sites = [[focus], [focus, {}], [{ selector: ".team button" }], [{}], []].map((bindings, id) => ({
    id,
    bindings,
    target: "t",
    dynamic: id === 3 ? ["spread"] : [],
  }));
  const r = reviewConsumers({ selected: { id: "t" }, sites, decisions: [] });
  assert.deepEqual(
    r.overrides.map((x) => x.group),
    ["focus", "local", "css", "dynamic"],
  );
  assert.deepEqual(r.selectors[0].sites, [0, 1]);
});
