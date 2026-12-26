// 灵犀引擎 Service Worker - PWA 离线支持 (v2.0.38) // v24: 预缓存 /app/ 移动端 + PNG 图标，强刷旧缓存 // v23: 会话流式隔离，强刷 app.js
const CACHE_NAME = 'lingxi-v27-members-createai'; // v26: requestNotificationPermission guarded for Android WebView (Notification undefined) // v22: 前端缓存版本号统一(20261002a) 修复刷新后样式错乱 // v21: 工具层/评测/部署治理(v2.0.22) 强刷旧缓存 // v20: 积分/钱包修复(v2.0.20) // v19: 好友红点修复(v2.1.7) // v18: LAN 推理过程持久化
const STATIC_ASSETS = ['/', '/index.html', '/install.html', '/manifest.json', '/css/style.css', '/css/mobile.css', '/js/app.js', '/js/i18n.js', '/icon.svg', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png', '/app/', '/app/index.html', '/app/app.css', '/app/app.js' /* kept for PWA installs served by platform-server; mobile engine 404s are tolerated by catch */];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((names) =>
      Promise.all(names.filter(n => n !== CACHE_NAME).map(n => caches.delete(n)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  // 只缓存 GET 请求
  if (event.request.method !== 'GET') return;

  // API 请求、WebSocket 升级、跨域 CDN 不走缓存
  const url = new URL(event.request.url);
  if (url.pathname.startsWith('/api/') || url.origin !== self.location.origin) return;

  event.respondWith(
    caches.match(event.request).then((cached) => {
      // 网络优先 + 缓存兜底（保证拿到最新前端资源，离线时回退缓存）
      return fetch(event.request).then((response) => {
        if (response && response.ok && response.type === 'basic') {
          const clone = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(event.request, clone));
        }
        return response;
      }).catch(() => cached || caches.match('/index.html'));
    })
  );
});

// 推送通知
self.addEventListener('push', (event) => {
  let data = { title: '灵犀引擎', body: '新消息' };
  try { data = event.data.json(); } catch {}
  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: '/icon.svg',
      badge: '/icon.svg',
      tag: 'lingxi-message',
      renotify: true,
    })
  );
});

// 点击通知打开应用
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(clients.openWindow('/'));
});