// brokk's service worker: shows a push notification and opens brokk when it
// is tapped, and (Phase 9, brokk as an installed app) shows a fixed
// "offline" page when opening a page fails for want of a network. It caches
// that one static page (/offline.html) and nothing else: every request,
// including every call to /api, goes to the network; only a failed page
// load is answered from the cache. It stores no data; a notification's
// title and body are only handed to the browser to show.
//
// A push holds JSON { kind, title, body, url, tag } (apps/core/src/push/send.ts).

/* global self, clients, caches */

const FALLBACK_TITLE = "brokk";
const FALLBACK_BODY = "Open brokk.";
const FALLBACK_URL = "/alerts";

/** A path inside brokk ("/alerts?focus=…"), or the fallback. */
function safePath(url) {
  return typeof url === "string" && url.startsWith("/") && !url.startsWith("//")
    ? url
    : FALLBACK_URL;
}

function text(value, fallback, max) {
  return typeof value === "string" && value.trim() !== ""
    ? value.slice(0, max)
    : fallback;
}

/** What a push asks to show; anything missing or unreadable falls back. */
function readPush(data) {
  let message;
  try {
    message = data ? data.json() : undefined;
  } catch {
    message = undefined;
  }
  if (typeof message !== "object" || message === null) message = {};
  return {
    title: text(message.title, FALLBACK_TITLE, 80),
    body: text(message.body, FALLBACK_BODY, 200),
    tag: text(message.tag, undefined, 100),
    url: safePath(message.url),
  };
}

const OFFLINE_CACHE = "brokk-offline-v1";
const OFFLINE_URL = "/offline.html";

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(OFFLINE_CACHE)
      .then((cache) => cache.addAll([OFFLINE_URL, "/icon-192.png"]))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((k) => k !== OFFLINE_CACHE).map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

// Page loads only: the network, or the offline page when it cannot be
// reached. Every other request is left to the browser, untouched.
self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.mode !== "navigate") {
    if (new URL(request.url).pathname === "/icon-192.png")
      event.respondWith(
        fetch(request).catch(() => caches.match("/icon-192.png")),
      );
    return;
  }
  event.respondWith(
    fetch(request).catch(() =>
      caches.match(OFFLINE_URL).then((page) => page || Response.error()),
    ),
  );
});

self.addEventListener("push", (event) => {
  const push = readPush(event.data);
  event.waitUntil(
    self.registration.showNotification(push.title, {
      body: push.body,
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      ...(push.tag ? { tag: push.tag, renotify: true } : {}),
      data: { url: push.url },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = safePath(event.notification.data && event.notification.data.url);
  event.waitUntil(
    (async () => {
      const open = await clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      const here = open.find(
        (c) => new URL(c.url).origin === self.location.origin,
      );
      if (here) {
        await here.focus();
        try {
          await here.navigate(url);
          return;
        } catch {
          // A window this worker does not control cannot be navigated;
          // open a new one instead.
        }
      }
      await clients.openWindow(url);
    })(),
  );
});
