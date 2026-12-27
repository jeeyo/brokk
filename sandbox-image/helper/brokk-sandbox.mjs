// brokk-sandbox: the helper brokk-core runs inside a bot's sandbox through
// OpenSandbox's command call (Phase 7 addendum, "The sandbox image").
//
//   brokk-sandbox ready                 exit 0 when the browser's DevTools
//                                       port answers and the screen port
//                                       (6080) listens; exit 1 otherwise
//   brokk-sandbox fetch --input <b64>   loads a page in a new tab of the
//                                       visible browser and prints
//                                       { url, status, title, text, links }
//   brokk-sandbox shell --input <b64>   runs a command as `desktop` and
//                                       prints { exitCode, stdout, stderr, timedOut }
//   brokk-sandbox put --input <b64>     writes a piece of an attached file
//                                       into files/uploads/ (as `desktop`)
//                                       and prints { size }: { name, data
//                                       (base64), gzip?, append?, dir? }
//                                       (dir: skills/<name>/..., a skill's
//                                       files; default uploads)
//
// In the plain pod image (BROKK_SANDBOX_KIND=pod: no screen) the browser is
// Lightpanda, a sidecar container in the same pod with its DevTools port on
// 127.0.0.1:9222. `ready` waits for the split proxy and for Lightpanda;
// `fetch` loads each page in a context of its own and closes it, so nothing
// about a page is kept.
//
// <b64> is the base64 of a JSON object, so no argument is parsed by a
// shell. fetch: { url, maxChars, navTimeoutSeconds }. shell: { command,
// timeoutSeconds, maxChars }. Every answer is one JSON line on stdout. An
// error prints { "error": "<code>" } with a code from the tool error list
// (bad_url, navigation_failed, timeout, sandbox_error), never a message.
// Nothing is written to stderr or to any log: no address, command, page text
// or output.

import { spawn } from "node:child_process";
import { appendFile, chown, mkdir, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { gunzipSync } from "node:zlib";

const CDP_URL = "http://127.0.0.1:9222";
const SCREEN_PORT = 6080;
// BROKK_FILES_DIR: tests only.
const FILES_DIR = process.env.BROKK_FILES_DIR ?? "/home/desktop/data/files";
const DESKTOP_UID = 1000;
const DESKTOP_GID = 1000;
const PROXY = "http://127.0.0.1:3128";
const PROXY_PORT = 3128;
/** One put's piece: under the 128 KiB a single argument may be. */
const PUT_PIECE_MAX = 96 * 1024;
/** A gzipped piece unpacks to at most this (brokk-core gzips 512 KiB chunks). */
const PUT_UNPACKED_MAX = 1024 * 1024;
const POD = process.env.BROKK_SANDBOX_KIND === "pod";
/** Skill packages, on the bot's volume. */
const DEPS_DIR = "/home/desktop/data/.deps";
const QUIET_MS = 5000;
const LINKS_MAX = 50;
const LINK_TEXT_MAX = 200;
const LINK_HREF_MAX = 2000;
const TITLE_MAX = 300;
const CUT = "[cut]";

/**
 * Prints the answer and exits once all of it is written: exiting sooner cut
 * long answers off.
 */
export async function answer(value) {
  await new Promise((resolve) => process.stdout.write(JSON.stringify(value) + "\n", resolve));
  process.exit(0);
}

function fail(code) {
  return answer({ error: code });
}

export function cut(text, max) {
  if (typeof text !== "string") return "";
  return text.length > max ? text.slice(0, max) + CUT : text;
}

export function decodeInput(argv) {
  const i = argv.indexOf("--input");
  if (i === -1 || !argv[i + 1]) return null;
  try {
    const value = JSON.parse(Buffer.from(argv[i + 1], "base64").toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function positive(value, fallback, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.floor(n), max);
}

// ---------------------------------------------------------------- ready

function portListens(port, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const s = net.connect(port, "127.0.0.1");
    const done = (ok) => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(timeoutMs, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

async function devtoolsAnswer() {
  try {
    const res = await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(1500) });
    await res.body?.cancel();
    return res.ok;
  } catch {
    return false;
  }
}

async function ready() {
  const devtools = await devtoolsAnswer();
  if (POD) process.exit(devtools && (await portListens(PROXY_PORT)) ? 0 : 1);
  const screen = await portListens(SCREEN_PORT);
  process.exit(devtools && screen ? 0 : 1);
}

// ---------------------------------------------------------------- fetch

/** Loopback reaches the browser's DevTools port and the split proxy: never loaded. */
export function isLoopback(hostname) {
  const h = hostname.toLowerCase().replace(/\.$/, "");
  return (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h === "[::1]" ||
    h === "[::]" ||
    h === "0.0.0.0" ||
    /^127\.\d+\.\d+\.\d+$/.test(h) ||
    /^\[::ffff:(127\.|7f)/.test(h)
  );
}

export function checkUrl(raw) {
  if (typeof raw !== "string" || raw.length < 1 || raw.length > 2000) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return isLoopback(u.hostname) ? null : u.href;
  } catch {
    return null;
  }
}

/** Runs in the page: its title, text and first links, already cut to size. */
function readPage({ linksMax, textMax }) {
  const text = document.body ? document.body.innerText : "";
  const links = [];
  for (const a of Array.from(document.querySelectorAll("a[href]"))) {
    if (links.length >= linksMax) break;
    const t = (a.innerText || "").trim();
    if (!t) continue;
    links.push({ text: t, href: a.href });
  }
  // One more than the limit, so cut() still marks what was cut.
  return { title: document.title || "", text: text.slice(0, textMax + 1), links };
}

/** The pod's browser: a fresh context per page, over plain DevTools. */
async function loadInPod(url, navMs, args) {
  const { loadPage } = await import("./devtools.mjs");
  const page = await loadPage({
    cdpUrl: CDP_URL,
    url,
    navMs,
    quietMs: QUIET_MS,
    expression: `(${readPage})(${JSON.stringify(args)})`,
  });
  return { url: page.url, status: page.status, read: page.value };
}

/**
 * The desktop's browser, through Playwright: the default context is the
 * profile on the bot's volume, so the logins the owner made in remote view
 * apply.
 */
async function loadOnDesktop(url, navMs, args) {
  const started = Date.now();
  const { chromium } = await import("playwright-core");
  const browser = await chromium.connectOverCDP(CDP_URL, { timeout: 10_000 });
  const page = await browser.contexts()[0].newPage();
  try {
    let response;
    try {
      response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: navMs });
    } catch (e) {
      throw Object.assign(new Error(), { code: e?.name === "TimeoutError" ? "timeout" : "navigation_failed" });
    }
    // Up to five more seconds for the network to go quiet, within the limit.
    const left = navMs - (Date.now() - started);
    if (left > 0) {
      await page.waitForLoadState("networkidle", { timeout: Math.min(QUIET_MS, left) }).catch(() => {});
    }
    const read = await page.evaluate(readPage, args).catch(() => null);
    return { url: page.url(), status: response ? response.status() : null, read };
  } finally {
    await page.close().catch(() => {});
  }
}

const PAGE_ERRORS = ["timeout", "navigation_failed"];

async function fetchPage(input) {
  const url = checkUrl(input?.url);
  if (!url) return fail("bad_url");
  const maxChars = positive(input.maxChars, 40000, 1_000_000);
  const navMs = positive(input.navTimeoutSeconds, 30, 300) * 1000;
  let page;
  try {
    page = await (POD ? loadInPod : loadOnDesktop)(url, navMs, { linksMax: LINKS_MAX, textMax: maxChars });
  } catch (e) {
    return fail(PAGE_ERRORS.includes(e?.code) ? e.code : "sandbox_error");
  }
  const read = page.read ?? { title: "", text: "", links: [] };
  // Exiting disconnects without closing the browser (the visible one, or the sidecar).
  return answer({
    url: page.url,
    status: page.status,
    title: cut(read.title, TITLE_MAX),
    text: cut(read.text, maxChars),
    links: read.links.map((l) => ({ text: cut(l.text, LINK_TEXT_MAX), href: cut(l.href, LINK_HREF_MAX) })),
  });
}

// ---------------------------------------------------------------- shell

function collector(max) {
  let text = "";
  let over = false;
  return {
    add(chunk) {
      if (over) return;
      text += chunk.toString("utf8");
      if (text.length > max) {
        text = text.slice(0, max) + CUT;
        over = true;
      }
    },
    get value() {
      return text;
    },
  };
}

async function shell(input) {
  const command = input?.command;
  if (typeof command !== "string" || command.length < 1 || command.length > 4000) return fail("sandbox_error");
  const timeoutSeconds = positive(input.timeoutSeconds, 60, 300);
  const maxChars = positive(input.maxChars, 20000, 1_000_000);
  const asRoot = typeof process.getuid === "function" && process.getuid() === 0;
  const env = {
    ...process.env,
    HOME: "/home/desktop",
    USER: "desktop",
    LOGNAME: "desktop",
    http_proxy: PROXY,
    https_proxy: PROXY,
    HTTP_PROXY: PROXY,
    HTTPS_PROXY: PROXY,
    no_proxy: "localhost,127.0.0.1",
    NO_PROXY: "localhost,127.0.0.1",
    // Skill packages brokk installed on the bot's volume (skill-delivery.ts).
    PYTHONPATH: DEPS_DIR + "/python",
    NODE_PATH: DEPS_DIR + "/node/node_modules",
  };
  // The VNC password is the screen's, not the shell's.
  delete env.BROKK_VNC_PASSWORD;
  const out = collector(maxChars);
  const err = collector(maxChars);
  let child;
  try {
    child = spawn("timeout", ["-k", "5", String(timeoutSeconds), "bash", "-lc", command], {
      cwd: FILES_DIR,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      ...(asRoot ? { uid: DESKTOP_UID, gid: DESKTOP_GID } : {}),
    });
  } catch {
    return fail("sandbox_error");
  }
  child.stdout.on("data", (c) => out.add(c));
  child.stderr.on("data", (c) => err.add(c));
  const result = await new Promise((resolve) => {
    child.once("error", () => resolve(null));
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  if (!result) return fail("sandbox_error");
  const exitCode = typeof result.code === "number" ? result.code : null;
  // timeout(1) exits 124 when it ended the command, 137 when -k had to kill it.
  const timedOut = exitCode === 124 || exitCode === 137;
  return answer({ exitCode, stdout: out.value, stderr: err.value, timedOut });
}

// ---------------------------------------------------------------- put

/** A file name for uploads/: one path segment, no dot-files, at most 200 characters. */
export function uploadName(raw) {
  if (typeof raw !== "string") return null;
  const name = raw.normalize("NFC");
  if (name.length < 1 || name.length > 200) return null;
  if (name.startsWith(".") || name.includes("/") || name.includes("\\") || name.includes("\0"))
    return null;
  return path.basename(name) === name ? name : null;
}

/** A skill's folder (or a folder in it), from files/: skills/<name>[/<sub>...]. */
export function skillDir(raw) {
  if (typeof raw !== "string" || raw.length > 300) return null;
  return /^skills\/[a-z][a-z0-9-]{0,39}(\/[A-Za-z0-9_][A-Za-z0-9._-]{0,99}){0,4}$/.test(raw)
    ? raw
    : null;
}

async function put(input) {
  const name = uploadName(input?.name);
  const dir = input?.dir === undefined ? "uploads" : skillDir(input.dir);
  if (!dir) return fail("sandbox_error");
  const raw = typeof input?.data === "string" ? Buffer.from(input.data, "base64") : null;
  if (!name || !raw || raw.length > PUT_PIECE_MAX) return fail("sandbox_error");
  let data = raw;
  if (input.gzip === true) {
    try {
      data = gunzipSync(raw, { maxOutputLength: PUT_UNPACKED_MAX });
    } catch {
      return fail("sandbox_error");
    }
  }
  const asRoot = typeof process.getuid === "function" && process.getuid() === 0;
  const folder = path.join(FILES_DIR, dir);
  const file = path.join(folder, name);
  try {
    await mkdir(folder, { recursive: true });
    if (input.append === true) await appendFile(file, data);
    else await writeFile(file, data, { mode: 0o644 });
    if (asRoot) {
      await chown(folder, DESKTOP_UID, DESKTOP_GID);
      await chown(file, DESKTOP_UID, DESKTOP_GID);
    }
    return await answer({ size: (await stat(file)).size });
  } catch {
    return fail("sandbox_error");
  }
}

// ---------------------------------------------------------------- main

async function main(argv) {
  const [cmd] = argv;
  if (cmd === "ready") return ready();
  if (cmd === "fetch" || cmd === "shell" || cmd === "put") {
    const input = decodeInput(argv);
    if (!input) return fail(cmd === "fetch" ? "bad_url" : "sandbox_error");
    if (cmd === "put") return put(input);
    return cmd === "fetch" ? fetchPage(input) : shell(input);
  }
  return fail("sandbox_error");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).catch(() => fail("sandbox_error"));
}
