// Loads one page in the pod sandbox's browser sidecar over the DevTools
// protocol, with Node's own WebSocket. The pod's helper runs on a quarter of
// a CPU, where importing Playwright alone took about 15 seconds a page; the
// desktop image, which has the CPU and needs the browser's own profile,
// still uses Playwright.
//
// Every page gets a browser context of its own, disposed of at the end, so
// nothing about it is kept.

/** An error whose code is one of the helper's (timeout, navigation_failed, sandbox_error). */
export class PageError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const CONNECT_MS = 10_000;
/** For the browser's own answers: opening a context, reading a page. */
const ANSWER_MS = 10_000;

/** Settles as `promise`, or rejects with `code` after `ms`. */
function within(promise, ms, code) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new PageError(code)), Math.max(ms, 0));
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** One WebSocket: commands by id, events to `onEvent`. */
async function connect(cdpUrl, onEvent) {
  const res = await fetch(`${cdpUrl}/json/version`);
  const ws = new WebSocket((await res.json()).webSocketDebuggerUrl);
  const waiting = new Map();
  let nextId = 0;
  let closed = false;
  // A lost connection fails every open command, so nothing waits on it.
  const lost = () => {
    closed = true;
    for (const { reject } of waiting.values()) reject(new PageError("sandbox_error"));
    waiting.clear();
  };
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onclose = ws.onerror = () => {
      lost();
      reject(new PageError("sandbox_error"));
    };
  });
  ws.onmessage = (message) => {
    const m = JSON.parse(message.data);
    if (m.id === undefined) return onEvent(m);
    const w = waiting.get(m.id);
    waiting.delete(m.id);
    if (m.error) w?.reject(new PageError("sandbox_error"));
    else w?.resolve(m.result);
  };
  return {
    send(method, params = {}, sessionId = undefined) {
      if (closed) return Promise.reject(new PageError("sandbox_error"));
      return new Promise((resolve, reject) => {
        waiting.set(++nextId, { resolve, reject });
        ws.send(JSON.stringify({ id: nextId, method, params, sessionId }));
      });
    },
    close: () => ws.close(),
  };
}

/**
 * Opens `url`, waits for its document and then up to `quietMs` more for the
 * network to go quiet (all within `navMs`), and evaluates `expression` in
 * it. Gives the first document's status, the final address and the
 * expression's value, null when the page would not run it.
 */
export async function loadPage({ cdpUrl, url, navMs, quietMs, expression }) {
  const started = Date.now();
  const left = () => navMs - (Date.now() - started);
  let session;
  let frameId;
  let status = null;
  let finalUrl = url;
  const seen = new Set();
  let wake = () => {};

  const onEvent = ({ method, params, sessionId }) => {
    if (sessionId !== session) return;
    if (method === "Network.responseReceived") {
      if (params.type === "Document" && params.frameId === frameId) status ??= params.response.status;
    } else if (method === "Page.frameNavigated") {
      if (!params.frame.parentId) finalUrl = params.frame.url;
    } else if (method === "Page.navigatedWithinDocument") {
      if (params.frameId === frameId) finalUrl = params.url;
    } else if (method === "Page.lifecycleEvent") {
      if (params.frameId === frameId) seen.add(`${params.loaderId} ${params.name}`);
      wake();
    } else if (method === "Page.javascriptDialogOpening") {
      // Nobody is there to answer it, and it would hold the page.
      browser.send("Page.handleJavaScriptDialog", { accept: false }, session).catch(() => {});
    }
  };
  const until = (event) =>
    new Promise((resolve) => {
      wake = () => seen.has(event) && resolve();
      wake();
    });

  const browser = await within(connect(cdpUrl, onEvent), CONNECT_MS, "sandbox_error").catch(() => {
    throw new PageError("sandbox_error");
  });
  let browserContextId;
  try {
    const ask = (method, params, sessionId) =>
      within(browser.send(method, params, sessionId), ANSWER_MS, "sandbox_error");
    ({ browserContextId } = await ask("Target.createBrowserContext"));
    const { targetId } = await ask("Target.createTarget", { url: "about:blank", browserContextId });
    ({ sessionId: session } = await ask("Target.attachToTarget", { targetId, flatten: true }));
    await ask("Page.enable", {}, session);
    await ask("Network.enable", {}, session);
    await ask("Page.setLifecycleEventsEnabled", { enabled: true }, session);
    frameId = (await ask("Page.getFrameTree", {}, session)).frameTree.frame.id;

    const nav = await within(browser.send("Page.navigate", { url }, session), left(), "timeout");
    // No loader: the address was a download, not a page.
    if (nav.errorText || !nav.loaderId) throw new PageError("navigation_failed");
    await within(until(`${nav.loaderId} DOMContentLoaded`), left(), "timeout");
    await within(until(`${nav.loaderId} networkIdle`), Math.min(quietMs, left()), "timeout").catch(() => {});

    const read = await within(
      browser.send("Runtime.evaluate", { expression, returnByValue: true }, session),
      ANSWER_MS,
      "timeout",
    );
    return { url: finalUrl, status, value: read.exceptionDetails ? null : (read.result.value ?? null) };
  } finally {
    if (browserContextId) {
      await within(browser.send("Target.disposeBrowserContext", { browserContextId }), 2000, "timeout").catch(() => {});
    }
    browser.close();
  }
}
