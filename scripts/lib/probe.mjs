import { pathToFileURL } from "node:url";
import path from "node:path";
import { imageHash, pixelLimit } from "./visual.mjs";
import { digest } from "./coverage.mjs";

export function validateProbe(r, pageChecks = false) {
  const url = new URL(r.url);
  if (
    url.protocol !== "http:" ||
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.port === "8899" ||
    (r.roleSelector !== undefined &&
      (typeof r.roleSelector !== "string" || !r.roleSelector.trim() || !r.role)) ||
    (r.dataSelector !== undefined && (typeof r.dataSelector !== "string" || !r.dataSelector.trim())) ||
    (r.motion !== undefined && !["reduce", "no-preference"].includes(r.motion)) ||
    (r.masks !== undefined &&
      (!Array.isArray(r.masks) ||
        r.masks.length > 16 ||
        r.masks.some(
          (m) =>
            typeof m?.selector !== "string" ||
            !m.selector.trim() ||
            typeof m.reason !== "string" ||
            !m.reason.trim(),
        ))) ||
    url.search ||
    url.hash ||
    !["light", "dark"].includes(r.theme) ||
    (["light", "dark"].includes(r.state) && r.state !== r.theme) ||
    !r.selector ||
    !r.data ||
    !r.locale ||
    !r.variant ||
    !r.design ||
    !r.expected ||
    !["color", "background-color", "border-top-color", "fill"].includes(r.property) ||
    ![r.viewport?.width, r.viewport?.height].every((n) => Number.isInteger(n) && n >= 100 && n <= 4096) ||
    !Array.isArray(r.steps) ||
    r.steps.some(
      (s) =>
        (!(pageChecks && s.action === "drag" && s.to) &&
          !["click", "hover", "focus", "rightClick"].includes(s.action)) ||
        !s.selector,
    )
  )
    throw Error("Invalid browser state");
  return url;
}

export async function observe(inv, rows, after = false, { pageChecks = false, signal, captures } = {}) {
  const runtime = process.env.GOVERNUI_PLAYWRIGHT || "playwright";
  const { chromium } = await import(path.isAbsolute(runtime) ? pathToFileURL(runtime).href : runtime);
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.GOVERNUI_CHROME ? { executablePath: process.env.GOVERNUI_CHROME } : {}),
  });
  const observations = new Map();
  let captured = 0;
  const abort = () => {
    void browser.close().catch(() => {});
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    for (const r of rows) {
      signal?.throwIfAborted();
      if (r.status !== "yellow") continue;
      let context;
      try {
        const url = validateProbe(r, pageChecks);
        context = await browser.newContext({
          viewport: r.viewport,
          colorScheme: r.theme,
          reducedMotion: r.motion ?? "no-preference",
          deviceScaleFactor: 1,
          timezoneId: "UTC",
          locale: r.locale,
          serviceWorkers: "block",
          acceptDownloads: false,
        });
        const requests = new Set();
        await context.route("**/*", (route) => {
          const req = route.request(),
            target = new URL(req.url());
          if (target.origin !== url.origin || !["GET", "HEAD"].includes(req.method())) return route.abort();
          requests.add(target.pathname);
          return route.continue();
        });
        await context.routeWebSocket("**/*", (socket) => socket.close());
        const page = await context.newPage();
        page.setDefaultTimeout(5000);
        const response = await page.goto(url.href);
        if (!response?.ok() || page.url() !== url.href) continue;
        // A pre-existing role or success banner is not evidence of a transition.
        let previous;
        if (pageChecks && ["role", "success", "failure"].includes(r.state)) {
          const isRole = r.state === "role";
          const label = page.locator(isRole ? r.roleSelector : r.assertVisible);
          if (isRole) await label.waitFor({ state: "visible" });
          if (await label.isVisible()) {
            previous = (await label.innerText()).trim();
            if (previous === (isRole ? r.role : r.result)) continue;
          }
        }
        for (const s of r.steps) {
          const el = page.locator(s.selector);
          if (s.action === "rightClick") await el.click({ button: "right" });
          else if (pageChecks && s.action === "drag") await el.dragTo(page.locator(s.to));
          else await el[s.action]();
        }
        const el = page.locator(r.selector);
        await el.waitFor({ state: "visible" });
        if (r.assertVisible) await page.locator(r.assertVisible).waitFor({ state: "visible" });
        if (page.url() !== url.href || (r.themeSelector && !(await page.locator(r.themeSelector).count())))
          continue;
        if (r.state === "active" && r.press === true) {
          await el.hover();
          await page.mouse.down();
        }
        // In quirks mode bare :hover and :active only match links.
        if (
          (r.state === "hover" || (r.state === "active" && r.press === true)) &&
          !(await el.evaluate(
            (node, state) => node.matches(CSS.escape(node.localName) + ":" + state),
            r.state,
          ))
        )
          continue;
        if (r.state === "focus" && !(await el.evaluate((node) => node.matches(":focus")))) continue;
        if (r.state === "disabled" && !(await el.isDisabled())) continue;
        if (
          !["hover", "focus", "disabled", "dark", "light", "locale", "responsive"].includes(r.state) &&
          !(r.state === "active" && r.press === true) &&
          !r.assertVisible
        )
          continue;
        if (pageChecks) {
          const expected = [
            [r.roleSelector, r.role],
            [r.dataSelector, r.data],
            [r.assertVisible, r.result],
          ];
          for (const [selector, value] of expected) {
            const label = page.locator(selector);
            await label.waitFor({ state: "visible" });
            // Wait for post-action React updates even when the label was already visible.
            await label.filter({ hasText: value }).waitFor({ state: "visible" });
          }
        }
        if (!pageChecks) {
          if (r.roleSelector && (await page.locator(r.roleSelector).innerText()).trim() !== r.role) continue;
          if (r.dataSelector && (await page.locator(r.dataSelector).innerText()).trim() !== r.data) continue;
          if (
            r.result &&
            (!r.assertVisible || (await page.locator(r.assertVisible).innerText()).trim() !== r.result)
          )
            continue;
        }
        const privateSelector =
          'input,textarea,select,[contenteditable]:not([contenteditable="false"]),[data-govern-private],iframe,video,canvas';
        if (await el.evaluate((node, selector) => !!node.closest(selector), privateSelector)) continue;
        const mask = [page.locator(privateSelector)];
        for (const m of r.masks ?? []) {
          const excluded = page.locator(m.selector);
          if (
            !(await excluded.count()) ||
            (await el.evaluate((node, selector) => !!node.closest(selector), m.selector))
          )
            throw Error("Invalid mask");
          mask.push(excluded);
        }
        await page.waitForFunction(() => document.fonts.status === "loaded");
        if (
          !(await el.evaluate((node) => {
            const rect = node.getBoundingClientRect();
            const style = getComputedStyle(node);
            return (
              !!rect.width &&
              !!rect.height &&
              style.visibility === "visible" &&
              node.checkVisibility({ opacityProperty: true, visibilityProperty: true })
            );
          }))
        )
          continue;
        const bounds = await el.boundingBox();
        if (
          !bounds ||
          bounds.width > 4096 ||
          bounds.height > 4096 ||
          bounds.width * bounds.height > pixelLimit
        )
          continue;
        const png = await el.screenshot({
          animations: "disabled",
          timeout: 5000,
          mask,
          maskColor: "#161616",
          scale: "css",
        });
        if (page.url() !== url.href) continue;
        const box = await el.boundingBox();
        if (!box || box.width !== bounds.width || box.height !== bounds.height) continue;
        const environment = {
          browser: browser.version(),
          ...(await page.evaluate(() => ({
            viewport: { width: innerWidth, height: innerHeight },
            scale: devicePixelRatio,
            locale: navigator.language,
            scheme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
            motion: matchMedia("(prefers-reduced-motion: reduce)").matches ? "reduce" : "no-preference",
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          }))),
        };
        if (
          environment.scheme !== r.theme ||
          environment.motion !== (r.motion ?? "no-preference") ||
          environment.viewport.width !== r.viewport.width ||
          environment.viewport.height !== r.viewport.height ||
          environment.scale !== 1 ||
          environment.locale.toLowerCase() !== r.locale.toLowerCase()
        )
          continue;
        if (png.length < 80 || png.readUInt32BE(16) < 2 || png.readUInt32BE(20) < 2) continue;
        if (pageChecks) {
          const text = async (selector) => (await page.locator(selector).innerText()).trim();
          const computed = await el.evaluate(
            (node, key) => getComputedStyle(node).getPropertyValue(key).trim(),
            r.property,
          );
          if (
            (await text(r.roleSelector)) !== r.role ||
            (await text(r.dataSelector)) !== r.data ||
            (await text(r.assertVisible)) !== r.result ||
            computed !== r.expected ||
            page.url() !== url.href
          )
            continue;
          let linked;
          if (r.tokenProbe) {
            // These checks run after the screenshot, inside a disposable context.
            // Match the authored declaration before testing two distinct values.
            linked = await el.evaluate(
              (node, { probe, property }) => {
                if (probe.domId && node.id !== probe.domId) return null;
                if (/^[a-z]/.test(probe.tag) && node.localName !== probe.tag) return null;
                const declared = (style) =>
                  style?.getPropertyValue(property).replace(/\s/g, "") === "var(" + probe.name + ")";
                function matches(rules) {
                  for (const rule of rules) {
                    if (rule instanceof CSSMediaRule && !matchMedia(rule.conditionText).matches) continue;
                    if (rule instanceof CSSSupportsRule && !CSS.supports(rule.conditionText)) continue;
                    if (
                      rule instanceof CSSStyleRule &&
                      rule.selectorText === probe.selector &&
                      node.matches(rule.selectorText) &&
                      declared(rule.style)
                    )
                      return true;
                    if (rule.cssRules && matches(rule.cssRules)) return true;
                  }
                  return false;
                }
                if (
                  probe.inline
                    ? !declared(node.style)
                    : ![...document.styleSheets].some((sheet) => !sheet.disabled && matches(sheet.cssRules))
                )
                  return null;
                const read = () => getComputedStyle(node).getPropertyValue(property).trim();
                const before = read();
                if (!getComputedStyle(node).getPropertyValue(probe.name).trim()) return null;
                node.style.setProperty("transition", "none", "important");
                const colors = ["rgb(1, 2, 3)", "rgb(4, 5, 6)"];
                const values = colors.map((color) => {
                  node.style.setProperty(probe.name, color, "important");
                  if (getComputedStyle(node).getPropertyValue(probe.name).trim() !== color) return null;
                  return read();
                });
                if (values.every((v, i) => v === colors[i])) return true;
                if (values.every((v) => v === before)) return false;
                return null;
              },
              { probe: r.tokenProbe, property: r.property },
            );
            if (linked === null) continue;
          }
          const image = imageHash(png);
          observations.set(r.id, {
            binding: digest([inv.source, r, image, computed, linked]),
            linked,
            box,
            environment,
            image,
            computed,
            previous,
          });
          continue;
        }
        const token = after && r.target ? r.target : r.token;
        if (!/^--[\w-]+$/.test(token)) continue;
        // Perturb the custom property in this disposable context to detect overrides.
        const result = await el.evaluate(
          (node, { property, token }) => {
            const value = () => getComputedStyle(node).getPropertyValue(property).trim();
            const computed = value(),
              binding = getComputedStyle(node).getPropertyValue(token).trim();
            const probes = ["rgb(1, 2, 3)", "rgb(4, 5, 6)"];
            node.style.setProperty("transition", "none", "important");
            const linked =
              !!binding &&
              probes.every((probe) => {
                node.style.setProperty(token, probe, "important");
                return value() === probe;
              });
            return { computed, linked };
          },
          { property: r.property, token },
        );
        const image = imageHash(png);
        if (captures && !captures.has(image)) {
          if (captured + png.length > 32 * 1024 * 1024 || png.length > 16 * 1024 * 1024) continue;
          captures.set(image, png);
          captured += png.length;
        }
        const { key, status, evidence, ...record } = r;
        observations.set(r.id, {
          binding: digest([inv.source, key, record]),
          image,
          box,
          environment,
          ...result,
          requests: [...requests].map((p) => digest(p)),
          pass: result.linked && result.computed === r.expected,
        });
      } catch {
        /* Missing evidence must keep this path yellow. */
      } finally {
        await context?.close();
      }
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    await browser.close();
  }
  signal?.throwIfAborted();
  return observations;
}
