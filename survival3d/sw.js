/* 荒原幸存者3D 离线缓存 Service Worker
 * 策略：HTML/导航 network-first（保证更新及时，离线再用缓存）；同源静态资源 stale-while-revalidate（缓存优先、后台更新）。
 * 发布新版本时 bump CACHE 版本号，activate 阶段自动清理旧缓存。
 */
const CACHE = 's3d-v1.34';
const CORE = [
  './index.html',
  './lib/three.min.js',
  './lib/GLTFLoader.js',
  './models3d.js'
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE)
      .then((c) => c.addAll(CORE))
      .then(() => self.skipWaiting())
      .catch(() => {})
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

async function networkFirst(req) {
  const cache = await caches.open(CACHE);
  try {
    const res = await fetch(req, { cache: 'no-store' });
    if (res && res.ok) cache.put(req, res.clone());
    return res;
  } catch (err) {
    const hit = await caches.match(req);
    return hit || caches.match('./index.html');
  }
}

async function staleWhileRevalidate(req) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(req);
  const upd = fetch(req)
    .then((res) => { if (res && res.ok) cache.put(req, res.clone()); return res; })
    .catch(() => hit);
  return hit || upd;
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // 外部 CDN（three.js 回退源）不拦截，交给浏览器原生加载
  if (url.origin !== self.location.origin) return;
  // HTML / 页面导航：网络优先，保证版本更新及时
  if (req.mode === 'navigate') {
    e.respondWith(networkFirst(req));
    return;
  }
  // 同源 JS / 音频 / GLB / 图片：缓存优先并在后台更新
  e.respondWith(staleWhileRevalidate(req));
});
