// trozos.js · arma los GLB partidos en trozos (la página solo sirve archivos de hasta 32 MiB)
(() => {
  const fetch0 = window.fetch.bind(window), mapas = {};
  const partes = (dir) => mapas[dir] ??= fetch0(dir + 'partes.json').then((r) => (r.ok ? r.json() : {})).catch(() => ({}));
  window.fetch = async (u, o) => {
    const s = typeof u === 'string' ? u : u instanceof URL ? u.href : u.url;
    const url = new URL(s, location.href), m = url.pathname.match(/^(.*\/)([^/]+\.glb)$/);
    if (!m) return fetch0(u, o);
    const dir = url.origin + m[1], p = (await partes(dir))[decodeURIComponent(m[2])];
    if (!p) return fetch0(u, o);
    const t = await Promise.all(Array.from({ length: p[0] }, (_, i) => fetch0(dir + m[2] + '.' + i + '.json').then((r) => r.json())));
    const z = new Blob(t.map((b) => Uint8Array.from(atob(b[0]), (c) => c.charCodeAt(0))));
    return new Response(z.stream().pipeThrough(new DecompressionStream('gzip')), { headers: { 'Content-Type': 'model/gltf-binary', 'Content-Length': String(p[1]) } });
  };
})();
