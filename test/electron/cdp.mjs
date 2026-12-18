/* cdp.mjs - a tiny Chrome DevTools Protocol client over Node's built-in
 * WebSocket, so tests can drive the real app with no dependencies (no puppeteer,
 * no playwright).
 *
 * gryce is an Electron app, and Electron speaks the same protocol chromium does,
 * so this attaches to a running app (started by runner.mjs with a debug port)
 * and drives it exactly as a person would: real keys, real pointer events, and
 * reads of the live state the renderer publishes.
 */
export async function launch({ port = 9333 } = {}) {
  const base = `http://127.0.0.1:${port}`;
  const pages = await retry(() => fetch(`${base}/json/list`).then((r) => r.json()));
  const page = pages.find((t) => t.type === "page");

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });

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
  // Pointer/wheel handlers forward to Neovim asynchronously; wait for their
  // queued round-trip before a caller reads state (same intent as key()).
  const settleIdle = () =>
    send("Runtime.evaluate", {
      expression: `(async () => {
        await new Promise((r) => setTimeout(r, 0));
        try { await Promise.resolve(globalThis.gryceIdle); } catch {}
        await new Promise((r) => setTimeout(r, 0));
        try { await Promise.resolve(globalThis.gryceIdle); } catch {}
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });

  // The test window is never the focused/foreground window, so Chromium
  // throttles requestAnimationFrame to ~1 frame/second and defers the compositor
  // ack for an Input event until it next presents -- a wheel can hang for
  // seconds. The runner's --disable-backgrounding-* flags do not cover focus;
  // Emulation.setFocusEmulationEnabled makes the page report focus, which
  // restores a live frame loop (measured 2 frames/1.5s -> 91, wheel 17.8s ->
  // 47ms). Idempotent, safe to call on every attach.
  await send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});

  const cdp = {
    on,
    send,
    async goto(url) {
      await send("Page.enable");
      const loaded = new Promise((r) => on("Page.loadEventFired", r));
      await send("Page.navigate", { url });
      await loaded;
    },
    // Wait until the app has booted far enough that it will accept input: the
    // renderer publishes gryceState and installs its keydown listener in run().
    // Sampling gryceState alone can still beat the listener, so also require the
    // synchronous key generation counter to exist -- gryce sets it at startup.
    async ready() {
      for (let i = 0; i < 400; i++) {
        const r = await send("Runtime.evaluate", {
          expression: "typeof gryceState !== 'undefined' && typeof globalThis.gryceGen !== 'undefined'",
          returnByValue: true,
        });
        if (r.result?.result?.value === true) return;
        await new Promise((r2) => setTimeout(r2, 5));
      }
      throw new Error("app never became ready");
    },
    async eval(expression) {
      const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.text);
      return r.result?.result?.value;
    },
    async setViewport(width, height, dpr = 1) {
      await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: dpr, mobile: false });
    },
    // a key press as the app would see it: a real keydown on window. Named keys
    // need their virtual key codes or chromium drops the event.
    async key(key, { ctrl = false, shift = false, alt = false } = {}) {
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
        // Tab is a real key with a virtual code: without it chromium delivers a
        // keydown the app cannot match, and a tab can never be typed in a test
        // (it is how a buffer gets a literal `\t`, which is the caret case).
        Tab: { code: "Tab", vk: 9 },
      };
      const named = NAMED[key];
      const code = named ? named.code : key === " " ? "Space" : key;
      const vk = named ? named.vk : key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0;
      const text = key.length === 1 && !ctrl ? key : undefined;
      // Sample the app's synchronous key counter BEFORE dispatching, so the wait
      // below can tell "this key" apart from an already-resolved previous one.
      const g0r = await send("Runtime.evaluate", { expression: "globalThis.gryceGen || 0", returnByValue: true });
      const g0 = g0r.result?.result?.value || 0;
      await send("Input.dispatchKeyEvent", {
        type: text ? "keyDown" : "rawKeyDown",
        key,
        code,
        windowsVirtualKeyCode: vk,
        nativeVirtualKeyCode: vk,
        text,
        unmodifiedText: text,
        modifiers: (alt ? 1 : 0) | (ctrl ? 2 : 0) | (shift ? 8 : 0),
      });
      // Keys now go out to Neovim and the state comes back asynchronously, so
      // wait for the app's in-flight round-trip before the caller reads state.
      // CDP's dispatch resolves before the page's keydown listener has run, so
      // first wait for the handler to fire (a synchronous generation counter it
      // bumps in the listener), THEN await the round-trip. Without the counter we
      // could await an already-resolved *previous* round-trip and read stale
      // state. No-op when the app has no bridge (the fallback keymap).
      // Wait until the app has handled THIS key (its handler bumps gryceGen
      // synchronously) and finished the resulting Neovim round-trip. The handler
      // normally runs during the dispatch, so the counter has already moved; the
      // loop is the safety net for the case where it has not.
      await send("Runtime.evaluate", {
        expression: `(async () => {
          for (let i = 0; i < 250 && (globalThis.gryceGen || 0) === ${g0}; i++) {
            await new Promise((r) => setTimeout(r, 1));
          }
          await Promise.resolve(globalThis.gryceIdle);
        })()`,
        awaitPromise: true,
        returnByValue: true,
      });
    },
    // A bracketed paste, as the browser delivers it: dispatch a real `paste`
    // event carrying the text. gryce forwards it to Neovim's nvim_paste, so the
    // engine owns multiline/CRLF/mode handling (phedit does the same).
    async paste(text) {
      await send("Runtime.evaluate", {
        expression: `(() => {
          const data = new DataTransfer();
          data.setData("text/plain", ${JSON.stringify(String(text))});
          window.dispatchEvent(new ClipboardEvent("paste", {
            clipboardData: data, bubbles: true, cancelable: true,
          }));
          return true;
        })()`,
        returnByValue: true,
      });
      // wait out the round-trip the paste event kicks off, like key()
      await send("Runtime.evaluate", {
        expression: "Promise.resolve(globalThis.gryceIdle)",
        awaitPromise: true,
        returnByValue: true,
      });
    },
    async type(s, opts) {
      for (const ch of s) await this.key(ch, opts);
    },
    // A gryce command: press the prefix, then the command key. Reads at the
    // command level ("next block") rather than the old chord, so the suite
    // follows the map in docs/keymap-proposal.md.
    async gryce(cmd) {
      await this.key("b", { ctrl: true });
      if (cmd.length === 1) await this.key(cmd);
      else await this.key(cmd); // named keys (e.g. ArrowLeft) go through too
    },
    // modifiers: 1 alt, 2 ctrl, 4 meta, 8 shift (Electron's bitmask)
    async wheel(deltaY, { ctrl = false, shift = false, alt = false, x, y } = {}) {
      if (x === undefined || y === undefined) {
        const c = await this.eval("({ x: innerWidth / 2, y: innerHeight / 2 })");
        x = c.x;
        y = c.y;
      }
      await send("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x,
        y,
        deltaX: 0,
        deltaY,
        modifiers: (ctrl ? 2 : 0) | (shift ? 8 : 0) | (alt ? 1 : 0),
      });
      await settleIdle();
    },
    async drag(x0, y0, x1, y1, steps = 5, { ctrl = false, shift = false, alt = false } = {}) {
      // modifiers: 1 alt, 2 ctrl, 4 meta, 8 shift (Electron's bitmask) -- shift
      // is what hands the drag to Neovim (keymap-proposal §4), so a test must be
      // able to hold it, exactly as click()/dblclick() already allow.
      const modifiers = (ctrl ? 2 : 0) | (shift ? 8 : 0) | (alt ? 1 : 0);
      await send("Input.dispatchMouseEvent", { type: "mousePressed", x: x0, y: y0, button: "left", clickCount: 1, modifiers });
      for (let i = 1; i <= steps; i++) {
        await send("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: x0 + ((x1 - x0) * i) / steps,
          y: y0 + ((y1 - y0) * i) / steps,
          button: "left",
          modifiers,
        });
      }
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: x1, y: y1, button: "left", clickCount: 1, modifiers });
      await settleIdle();
    },
    async click(x, y, { ctrl = false, shift = false, alt = false } = {}) {
      const modifiers = (ctrl ? 2 : 0) | (shift ? 8 : 0) | (alt ? 1 : 0);
      await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1, modifiers });
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1, modifiers });
      await settleIdle();
    },
    // a double click, as the browser would synthesise it: two press/release
    // pairs with a rising clickCount, which is what fires the dblclick event
    async dblclick(x, y, { ctrl = false, shift = false, alt = false } = {}) {
      const modifiers = (ctrl ? 2 : 0) | (shift ? 8 : 0) | (alt ? 1 : 0);
      for (const n of [1, 2]) {
        await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: n, modifiers });
        await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: n, modifiers });
      }
      await settleIdle();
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
    // A user journey: run a sequence of named steps, timing each one with
    // wall-clock milliseconds, and print a table. The point (per the request) is
    // to SIMULATE what a person does, key by key and click by click, and to show
    // how long each step takes -- so a regression that makes the app sluggish,
    // or a step that stops working, is visible at a glance.
    async journey(name, steps) {
      const started = Date.now();
      const rows = [];
      for (const [label, fn] of steps) {
        const t0 = Date.now();
        try {
          await fn();
        } catch (e) {
          rows.push({ label, ms: Date.now() - t0, err: String(e.message || e) });
          this.__report(name, rows, Date.now() - started);
          throw e;
        }
        rows.push({ label, ms: Date.now() - t0 });
      }
      this.__report(name, rows, Date.now() - started);
      return rows;
    },
    __report(name, rows, total) {
      const pad = (s, n) => String(s).padEnd(n);
      const lines = [`\n  ┌─ journey: ${name}`];
      for (const r of rows) lines.push(`  │ ${pad(r.label, 46)} ${String(r.ms).padStart(6)} ms${r.err ? "  ✖ " + r.err : ""}`);
      lines.push(`  └─ ${pad("total", 46)} ${String(total).padStart(6)} ms`);
      console.log(lines.join("\n"));
    },
    async close() {
      try {
        ws.close();
      } catch {}
      // the app is the caller's to stop; we only drop our connection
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
      await new Promise((r) => setTimeout(r, 5)); // bounded startup poll
    }
  }
  throw last;
}
