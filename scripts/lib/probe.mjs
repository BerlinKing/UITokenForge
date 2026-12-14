import { pathToFileURL } from "node:url";
import path from "node:path";
import { digest } from "./coverage.mjs";

export function validateProbe(r) {
  const url = new URL(r.url);
  if (
    url.protocol !== "http:" ||
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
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
    r.steps.some((s) => !["click", "hover", "focus", "rightClick"].includes(s.action) || !s.selector)
  )
    throw Error("Invalid browser state");
  return url;
}

export async function observe(inv, rows, after = false) {
  const runtime = process.env.GOVERNUI_PLAYWRIGHT || "playwright";
  const { chromium } = await import(path.isAbsolute(runtime) ? pathToFileURL(runtime).href : runtime);
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.GOVERNUI_CHROME ? { executablePath: process.env.GOVERNUI_CHROME } : {}),
  });
  const observations = new Map();
  try {
    for (const r of rows) {
      if (r.status !== "yellow") continue;
      let context;
      try {
        const url = validateProbe(r);
        context = await browser.newContext({
          viewport: r.viewport,
          colorScheme: r.theme,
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
        for (const s of r.steps) {
          const el = page.locator(s.selector);
          if (s.action === "rightClick") await el.click({ button: "right" });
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
        const png = await el.screenshot({ animations: "disabled", timeout: 5000 });
        if (png.length < 80 || png.readUInt32BE(16) < 2 || png.readUInt32BE(20) < 2) continue;
        const token = after && r.target ? r.target : r.token;
        if (!/^--[\w-]+$/.test(token)) continue;
        // Perturb the custom property in this disposable context to detect overrides.
        const result = await el.evaluate(
          (node, { property, token }) => {
            const value = () => getComputedStyle(node).getPropertyValue(property).trim();
            const computed = value(),
              binding = getComputedStyle(node).getPropertyValue(token).trim();
            const probe = computed === "rgb(1, 2, 3)" ? "rgb(4, 5, 6)" : "rgb(1, 2, 3)";
            node.style.setProperty("transition", "none", "important");
            node.style.setProperty(token, probe, "important");
            return { computed, linked: value() === probe && !!binding };
          },
          { property: r.property, token },
        );
        const { key, status, evidence, ...record } = r;
        observations.set(r.id, {
          binding: digest([inv.source, key, record]),
          image: digest(png.toString("base64")),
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
    await browser.close();
  }
  return observations;
}
