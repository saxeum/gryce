/* cdp.mjs - a tiny Chrome DevTools Protocol client over Node's built-in
 * WebSocket, so tests can drive the real app in a real browser with no
 * dependencies (no puppeteer, no playwright).
 */
import { spawn } from "node:child_process";

export async function launch({ port = 9333 + Math.floor(Math.random() * 1000), chromium = "chromium", attach = false } = {}) {
  // attach: connect to a browser already listening on `port` (an Electron app
  // launched by the caller) instead of spawning one. The same client drives both;
  // only the "page" below differs -- a headless chromium is about:blank, the
  // Electron app is app://green/green.html.
  let proc = null;
  if (!attach) {
    proc = spawn(
      chromium,
      [
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu",
        "--enable-unsafe-swiftshader",
        "--hide-scrollbars",
        "--mute-audio",
        `--remote-debugging-port=${port}`,
        "--remote-allow-origins=*",
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
  }

  const base = `http://127.0.0.1:${port}`;
  const version = await retry(() => fetch(`${base}/json/version`).then((r) => r.json()));
  const pages = await retry(() => fetch(`${base}/json/list`).then((r) => r.json()));
  const page = pages.find((t) => t.type === "page");

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });

  // Some commands (Browser.grantPermissions and friends) only answer on the
  // browser-level socket, not the page target's. Keep a second connection for
  // those, opened lazily.
  let browserWs = null;
  let browserSend = null;
  async function connectBrowser() {
    if (browserSend) return browserSend;
    const bws = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      bws.onopen = res;
      bws.onerror = rej;
    });
    let bid = 0;
    const bpending = new Map();
    bws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id && bpending.has(m.id)) {
        bpending.get(m.id)(m);
        bpending.delete(m.id);
      }
    };
    browserSend = (method, params) =>
      new Promise((res, rej) => {
        const i = ++bid;
        bpending.set(i, (m) => (m.error ? rej(new Error(m.error.message)) : res(m.result)));
        bws.send(JSON.stringify({ id: i, method, params }));
      });
    browserWs = bws;
    return browserSend;
  }

  let id = 0;
  const pending = new Map();
  const events = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    } else if (m.method && events.has(m.method)) {
      events.get(m.method)(m.params);
    }
  };
  const send = (method, params = {}) =>
    new Promise((res) => {
      const i = ++id;
      pending.set(i, res);
      ws.send(JSON.stringify({ id: i, method, params }));
    });
  const on = (method, fn) => events.set(method, fn);

  const cdp = {
    proc,
    on,
    send,
    async goto(url) {
      await send("Page.enable");
      const loaded = new Promise((r) => on("Page.loadEventFired", r));
      await send("Page.navigate", { url });
      await loaded;
    },
    async eval(expression) {
      const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.text);
      return r.result?.result?.value;
    },
    // Ask the browser to grant the page clipboard access, as a user would.
    // Grant on the browser-level socket and emulate focus. (Headless chromium
    // still refuses the real clipboard API -- a known limitation -- so the
    // tests install a controllable stand-in with stubClipboard(); this call is
    // here so a real, non-headless run needs no special casing.)
    async grantClipboard(origin) {
      const bs = await connectBrowser();
      await bs("Browser.grantPermissions", {
        origin,
        permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
      });
      await send("Emulation.setFocusEmulationEnabled", { enabled: true });
    },
    // Replace navigator.clipboard with a controllable in-page store, so the
    // copy/paste code paths can be driven in headless chromium. The app calls
    // the same API either way; only the backing store differs.
    async stubClipboard(initial = "") {
      await send("Runtime.evaluate", {
        expression: `(() => {
          const store = { value: ${JSON.stringify(initial)} };
          Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: {
              writeText: (t) => { store.value = String(t); return Promise.resolve(); },
              readText: () => Promise.resolve(store.value),
            },
          });
          window.__clipboard = store;
        })()`,
      });
    },
    // what the stubbed clipboard currently holds
    clipboardText() {
      return this.eval("window.__clipboard ? window.__clipboard.value : null");
    },
    async setViewport(width, height, dpr = 1) {
      await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: dpr, mobile: false });
    },
    // a key press as the app would see it: a real keydown on window. Named keys
    // need their virtual key codes or chromium drops the event.
    async key(key, { ctrl = false, shift = false } = {}) {
      const NAMED = {
        Backspace: { code: "Backspace", vk: 8 },
        Delete: { code: "Delete", vk: 46 },
        Enter: { code: "Enter", vk: 13 },
        ArrowLeft: { code: "ArrowLeft", vk: 37 },
        ArrowUp: { code: "ArrowUp", vk: 38 },
        ArrowRight: { code: "ArrowRight", vk: 39 },
        ArrowDown: { code: "ArrowDown", vk: 40 },
        Home: { code: "Home", vk: 36 },
        End: { code: "End", vk: 35 },
      };
      const named = NAMED[key];
      const code = named ? named.code : key === " " ? "Space" : key;
      const vk = named ? named.vk : key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0;
      const text = key.length === 1 && !ctrl ? key : undefined;
      await send("Input.dispatchKeyEvent", {
        type: text ? "keyDown" : "rawKeyDown",
        key,
        code,
        windowsVirtualKeyCode: vk,
        nativeVirtualKeyCode: vk,
        text,
        unmodifiedText: text,
        modifiers: (ctrl ? 2 : 0) | (shift ? 8 : 0),
      });
    },
    async type(s, opts) {
      for (const ch of s) await this.key(ch, opts);
    },
    async wheel(deltaY, { ctrl = false } = {}) {
      await send("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: 10,
        y: 10,
        deltaX: 0,
        deltaY,
        modifiers: ctrl ? 2 : 0,
      });
    },
    async drag(x0, y0, x1, y1, steps = 5) {
      await send("Input.dispatchMouseEvent", { type: "mousePressed", x: x0, y: y0, button: "left", clickCount: 1 });
      for (let i = 1; i <= steps; i++) {
        await send("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: x0 + ((x1 - x0) * i) / steps,
          y: y0 + ((y1 - y0) * i) / steps,
          button: "left",
        });
      }
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: x1, y: y1, button: "left", clickCount: 1 });
    },
    async click(x, y, { ctrl = false } = {}) {
      const modifiers = ctrl ? 2 : 0;
      await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1, modifiers });
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1, modifiers });
    },
    // a double click, as the browser would synthesise it: two press/release
    // pairs with a rising clickCount, which is what fires the dblclick event
    async dblclick(x, y, { ctrl = false } = {}) {
      const modifiers = ctrl ? 2 : 0;
      for (const n of [1, 2]) {
        await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: n, modifiers });
        await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: n, modifiers });
      }
    },
    // a PNG screenshot, base64-decoded
    async screenshot() {
      const r = await send("Page.captureScreenshot", { format: "png" });
      return Buffer.from(r.result.data, "base64");
    },
    // the pixels as composited on screen, {w,h,data:Array RGBA}. A screenshot
    // is taken (the WebGL drawing buffer is cleared after present, so
    // gl.readPixels outside a frame is blank) and decoded in-page with an
    // <img>, so the test needs no PNG decoder of its own.
    async pixels() {
      const png = (await this.screenshot()).toString("base64");
      return this.eval(`(async () => {
        const img = new Image();
        img.src = "data:image/png;base64,${png}";
        await img.decode();
        const c = document.createElement("canvas");
        c.width = img.width; c.height = img.height;
        const ctx = c.getContext("2d");
        ctx.drawImage(img, 0, 0);
        const px = ctx.getImageData(0, 0, c.width, c.height).data;
        return { w: c.width, h: c.height, data: Array.from(px) };
      })()`);
    },
    async close() {
      try {
        ws.close();
        browserWs?.close();
      } catch {}
      proc?.kill(); // nothing to kill when we attached to the caller's app
    },
  };
  return cdp;
}

async function retry(fn, tries = 60) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw last;
}
