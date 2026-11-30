/* Mr. Agent service worker: offline app shell + web push (BUILD-PLAN §6, r14).
 * Plain JS, no build step. Rules:
 * - App shell is precached on install and every page navigation falls back to the cached shell when
 *   the network is down. Assets are cache-first so the shell works on a train with no signal.
 * - A push payload is { chatId, title, body, draftId?, count? }. The notification tag is the chat id,
 *   so a newer push for the same chat replaces the older one (r14: one topic per chat).
 * - Tapping a notification focuses an open window and opens /chat/<id> in it, or opens a new one. */
'use strict';

const CACHE = 'mr-agent-shell-v1';
const SHELL = ['/', '/inbox'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

function chatUrl(chatId, draftId) {
  const id = encodeURIComponent(chatId);
  return draftId ? `/chat/${id}?draft=${encodeURIComponent(draftId)}` : `/chat/${id}`;
}

// Prefer the network so a signed-in page is fresh; fall back to the cached shell for navigations.
function fromNetwork(event, request) {
  return fetch(request).then((res) => {
    if (res && res.ok && request.method === 'GET' && new URL(request.url).origin === self.location.origin) {
      const copy = res.clone();
      caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => {});
    }
    return res;
  });
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return; // the share-target POST and API writes always go to the network
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === 'navigate') {
    event.respondWith(
      fromNetwork(event, request).catch(() =>
        caches.match(request).then((hit) => hit || caches.match('/inbox') || caches.match('/')),
      ),
    );
    return;
  }

  event.respondWith(
    caches.match(request).then((hit) => hit || fromNetwork(event, request)),
  );
});

function parsePush(event) {
  if (!event.data) return {};
  try {
    const data = event.data.json();
    return data && typeof data === 'object' ? data : {};
  } catch {
    return { body: event.data.text() };
  }
}

self.addEventListener('push', (event) => {
  const data = parsePush(event);
  const chatId = typeof data.chatId === 'string' ? data.chatId : '';
  const title = typeof data.title === 'string' && data.title ? data.title : 'Mr. Agent';
  const body = typeof data.body === 'string' ? data.body.slice(0, 120) : '';
  const options = {
    body,
    // tag = chat id: a newer notification for the same chat replaces the older one (r14).
    tag: chatId || undefined,
    renotify: Boolean(chatId),
    data: { chatId, draftId: data.draftId, url: chatId ? chatUrl(chatId, data.draftId) : '/inbox' },
  };
  const jobs = [self.registration.showNotification(title, options)];
  if (typeof data.count === 'number' && self.registration.setAppBadge) {
    jobs.push(self.registration.setAppBadge(data.count));
  }
  event.waitUntil(Promise.all(jobs));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const target = typeof data.url === 'string' && data.url ? data.url : (data.chatId ? chatUrl(data.chatId) : '/inbox');
  const targetUrl = new URL(target, self.location.origin).href;

  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      const here = new URL(client.url);
      if (here.origin !== self.location.origin) continue;
      await client.focus();
      if ('navigate' in client) {
        try { await client.navigate(targetUrl); } catch { /* some engines refuse navigate; a new window opens below */ }
      }
      return;
    }
    if (self.clients.openWindow) await self.clients.openWindow(targetUrl);
  })());
});
