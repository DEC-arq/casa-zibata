// =============================================================================
// DEC Arquitectos · Visor WebXR para recorrer casas caminando (Meta Quest 3)
// -----------------------------------------------------------------------------
// - Lee escena.json (o la ruta en ?escena=...) y carga el .glb exportado de Blender.
// - Si el .glb no existe, genera una escena de prueba (cuarto, escalera, vidrio).
// - Locomoción: caminar suave, giro por pasos, teletransporte, seguir el piso,
//   colisión con muros deslizándose. Todo con raycasts acelerados (three-mesh-bvh).
// - Iluminación: tiempo real (hemisférica + sol) o horneada (lightmaps en UV 1).
// =============================================================================

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';   // 29 nov 2026: texturas KTX2 (Basis) — 4–6× menos memoria en el Quest
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { XRControllerModelFactory } from 'three/addons/webxr/XRControllerModelFactory.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { computeBoundsTree, disposeBoundsTree, acceleratedRaycast } from 'three-mesh-bvh';

// three-mesh-bvh: parcheamos los prototipos para que cualquier geometría pueda tener su BVH.
THREE.BufferGeometry.prototype.computeBoundsTree = computeBoundsTree;
THREE.BufferGeometry.prototype.disposeBoundsTree = disposeBoundsTree;
THREE.Mesh.prototype.raycast = acceleratedRaycast;

// ----------------------------------------------------------------------------
// Parámetros de la URL y configuración por defecto
// ----------------------------------------------------------------------------
const PARAMS = new URLSearchParams(location.search);
const DEBUG = PARAMS.get('debug') === '1';
const RUTA_ESCENA = PARAMS.get('escena') || 'escena.json';

const CDN_DRACO = 'https://cdn.jsdelivr.net/npm/three@0.170.0/examples/jsm/libs/draco/gltf/';
const CDN_PERFILES_XR = 'https://cdn.jsdelivr.net/npm/@webxr-input-profiles/assets@1.0.20/dist/profiles';

const CONFIG_BASE = {
  titulo: 'Recorrido',
  glb: 'modelo.glb',
  inicio: { pos: [0, 0, 0], mirar: [0, 1.6, -1] },
  puntos: [],
  iluminacion: {
    modo: 'tiempo_real',          // 'tiempo_real' | 'horneada'
    exposicion: 1.0,
    tonemapping: 'aces',          // 'aces' | 'agx' | 'ninguno'
    intensidad_lightmap: Math.PI, // three divide la irradiancia entre π; π = lightmap tal cual
    lightmap_srgb: true,          // JPG/PNG de 8 bits horneados con vista "Standard" = sRGB
    reflejos_con_lightmap: 0.0,   // reflejos del entorno sobre mallas con lightmap (0 = ninguno)
    // Mallorca 5 dic 2026: el lightmap solo ilumina la parte difusa; un metal puro (metalness 1) sin reflejos sale NEGRO
    // (arbotantes de bronce). Con lightmap, el metal se topa a este valor y recibe reflejos suaves del entorno.
    metal_max_con_lightmap: 0.35,
    reflejos_metal_con_lightmap: 0.6,
    // Relieve: el lightmap es plano; con mapa de normales (galarza, piedra, madera) se sombrea un poco según una luz fija
    // para que se lea la textura. 0 = apagado.
    relieve_lightmap: 1.1,
    // Tinte RGB del lightmap (Mallorca 5 dic 2026: el 360 sale crema cálido y el visor blanco frío; medir_tinte_360.py da el valor).
    tinte_lightmap: null,         // p. ej. [1.31, 0.93, 0.81]
    // Vidrios de ArchiCAD (Vidrio_-_*) llegan opacos al .glb (el exportador pierde la transmisión) y horneados oscuros:
    // se vuelven transparentes y sin lightmap. Satinado queda translúcido.
    vidrios_transparentes: true,
    lightmaps: {}                 // { dia: { nombre: ruta }, noche: { nombre: ruta } }
  },
  colision: {
    vidrios_bloquean: true,       // vidrios (opacity<1 o transmission) bloquean el paso
    ignorar: ['PUERTA_ABIERTA', 'SIN_COLISION'], // si el nombre lo contiene, no bloquea
    ignorar_materiales: ['MADERA_PTA', 'PUERTA'], // hojas de puerta: se atraviesan aunque estén cerradas
    radio: 0.25,                  // radio del cuerpo (m)
    escalon_max: 0.35,            // escalón máximo que se sube caminando (m)
    alturas_rayos: [0.4, 1.2]     // alturas de los rayos de muro sobre el piso (m)
  },
  movimiento: {
    velocidad: 1.3,               // m/s
    giro_grados: 30,
    teletransporte_subida_max: 2.0 // no deja teletransportarse más arriba que esto (m)
  },
  vidrio_simple: true              // convierte "transmission" en transparencia simple (rinde mejor en Quest)
};

const ALTURA_OJOS_ESCRITORIO = 1.6;

// ----------------------------------------------------------------------------
// Utilidades
// ----------------------------------------------------------------------------
function fusionar(base, extra) {
  if (Array.isArray(base) || typeof base !== 'object' || base === null) return extra === undefined ? base : extra;
  const r = { ...base };
  for (const k of Object.keys(extra || {})) {
    const v = extra[k];
    r[k] = (v && typeof v === 'object' && !Array.isArray(v) && typeof base[k] === 'object' && !Array.isArray(base[k]))
      ? fusionar(base[k] || {}, v) : v;
  }
  return r;
}

// Normaliza nombres igual que GLTFLoader (espacios → "_", quita [ ] . : /) y en minúsculas.
// Así "Muro Sala.001" en Blender y "Muro_Sala001" en three se reconocen como el mismo.
function normalizar(nombre) {
  return String(nombre || '').trim().replace(/\s+/g, '_').replace(/[\[\]\.:\/]/g, '').toLowerCase();
}

// Nombres de la malla y de sus padres (en glTF, un objeto con varios materiales
// llega como un Group con el nombre del objeto y una malla hija por material).
function nombresConPadres(obj, raiz) {
  const r = [];
  let o = obj;
  while (o && o !== raiz) { if (o.name) r.push(o.name); o = o.parent; }
  if (raiz && raiz.name) r.push(raiz.name);
  return r;
}

function materialesDe(malla) {
  return Array.isArray(malla.material) ? malla.material : [malla.material];
}

// Mallorca 5 dic 2026: vidrios que el .glb trae opacos (Vidrio_-_Claro, Clean Glass…). Espejos, vidrios negros y opalinos no.
const RE_VIDRIO = /vidrio|glass|cristal/i, RE_NO_VIDRIO = /fuego|flama|espejo|mirror|negro|black|opalin|ambar|ámbar|bronce|texture|label|bottle|botella/i;
function esVidrioOpaco(m) { return !!m && RE_VIDRIO.test(m.name || '') && !RE_NO_VIDRIO.test(m.name || '') && !(m.transparent && m.opacity < 1); }
function esVidrio(mat) {
  if (!mat) return false;
  return (mat.transmission || 0) > 0 || (mat.transparent && mat.opacity < 1);
}

const $ = (id) => document.getElementById(id);
const V = () => new THREE.Vector3();
const EJE_Y = new THREE.Vector3(0, 1, 0);

// ----------------------------------------------------------------------------
// Interfaz HTML
// ----------------------------------------------------------------------------
const UI = {
  estado(texto) { $('estado').textContent = texto; },
  // frac = fracción real de la descarga (0 a 1); null = sin tamaño conocido → animación indeterminada
  progreso(frac) {
    const barra = $('barra');
    if (frac == null) { barra.classList.add('indeterminada'); barra.removeAttribute('aria-valuenow'); return; }
    barra.classList.remove('indeterminada');
    const pct = Math.round(Math.min(1, Math.max(0, frac)) * 100);
    barra.firstElementChild.style.width = `${pct}%`;
    barra.setAttribute('aria-valuenow', String(pct));
  },
  _tAviso: null,
  aviso(texto, ms = 2600) {
    const el = $('aviso');
    el.textContent = texto;
    el.classList.add('visible');
    clearTimeout(this._tAviso);
    this._tAviso = setTimeout(() => el.classList.remove('visible'), ms);
  },
  terminarCarga(titulo) {
    $('tituloProyecto').textContent = CONFIG.portada?.titulo || titulo;
    $('hud').classList.add('visible');
    if (DEBUG) $('debug').classList.add('visible');
    // Esperamos dos cuadros para que la escena ya esté dibujada (y los shaders compilados)
    // antes del fundido de salida; luego se retira del todo para no gastar en animaciones ocultas.
    const carga = $('carga');
    if (carga.classList.contains('portada')) { carga.classList.add('lista'); return; }   // la portada espera a que el cliente entre
    requestAnimationFrame(() => requestAnimationFrame(() => {
      carga.classList.add('oculto');
      setTimeout(() => carga.classList.add('retirado'), 1000);
    }));
  },
  retirarPortada() {
    const carga = $('carga');
    carga.classList.add('oculto');
    setTimeout(() => carga.classList.add('retirado'), 1000);
    // (20 nov 2026: ya no hay auto-ocultar del menú; ver prepararMenu)
  }
};

// Portada premium (escena.json: "portada": {"imagen", "titulo", "subtitulo", "ficha": [..]})
function prepararPortada() {
  const p = CONFIG.portada; if (!p) return;
  const c = $('carga'); c.classList.add('portada');
  if (p.imagen) {
    const im = new Image();
    im.onload = () => { c.style.setProperty('--img-portada', `url("${im.src}")`); c.classList.add('con-imagen'); };
    im.src = new URL(p.imagen, URL_BASE).href;
  }
  $('cejaPortada').hidden = false;
  if (p.ceja) $('cejaPortada').textContent = p.ceja;
  $('tituloCarga').textContent = p.titulo || CONFIG.titulo;
  if (p.subtitulo) { $('subPortada').textContent = p.subtitulo; $('subPortada').hidden = false; }
  if (p.ficha?.length) {
    const f = $('fichaPortada'); f.hidden = false;
    p.ficha.forEach((t) => { const sp = document.createElement('span'); sp.textContent = t; f.appendChild(sp); });
  }
  $('btnEntrarCasa').onclick = (e) => { e.stopPropagation(); UI.retirarPortada(); if (SOLO_360) abrir360(0); else mostrarRotulo(CONFIG.inicio?.nombre || 'Bienvenidos', p.titulo || ''); };
  if (SOLO_360) $('btnEntrarCasa').textContent = 'Ver renders 360';
}
function activarEntradas() {
  if (lista360().length && !SOLO_360) {
    const b = $('btnEntrar360'); b.style.display = '';
    b.onclick = (e) => { e.stopPropagation(); UI.retirarPortada(); abrir360(0); };
  }
}

// Rótulo elegante del espacio (abajo a la izquierda)
let tRotulo = null;
function mostrarRotulo(nombre, nivel = '') {
  $('rotuloNombre').textContent = nombre; $('rotuloNivel').textContent = nivel;
  const r = $('rotulo'); r.classList.add('visible');
  clearTimeout(tRotulo); tRotulo = setTimeout(() => r.classList.remove('visible'), 4500);
}

// Menú a voluntad (David, 20 nov 2026; reemplaza el auto-ocultar a los 4 s): el menú se queda hasta que se pulsa
// «Ocultar menú» y regresa con la pestañita de la orilla. Es una clase del body, así que se conserva al pasar de un
// 360 a otro (y en la misma pestaña, al recargar). El logo DEC de la esquina nunca se esconde.
const ES_IPHONE = /iPhone|iPod/.test(navigator.userAgent);
const ES_QUEST = /OculusBrowser|Quest/i.test(navigator.userAgent);
function fijarMenu(visible) {
  document.body.classList.toggle('menuOculto', !visible);
  try { sessionStorage.setItem('dec_menu', visible ? 'si' : 'no'); } catch { /* nada */ }
}
function prepararMenu() {
  let visible = true; try { visible = sessionStorage.getItem('dec_menu') !== 'no'; } catch { /* nada */ }
  fijarMenu(visible);
  $('btnOcultarMenu').onclick = (e) => { e.stopPropagation(); $('ayuda').classList.remove('visible'); fijarMenu(false); };
  $('pestanaMenu').onclick = (e) => { e.stopPropagation(); fijarMenu(true); };
  // Pantalla completa: Fullscreen API en Android y compu. En iPhone Safari no existe para páginas: el botón esconde
  // el menú y, una sola vez, explica «Agregar a inicio». En el Quest no hace falta (ahí se entra a VR).
  const b = $('btnPantalla'), el = document.documentElement;
  if (ES_QUEST || navigator.standalone) return;
  const puede = !!(el.requestFullscreen || el.webkitRequestFullscreen) && (document.fullscreenEnabled ?? document.webkitFullscreenEnabled ?? false);
  if (!puede && !ES_IPHONE) return;
  b.style.display = '';
  const enPantalla = () => !!(document.fullscreenElement || document.webkitFullscreenElement);
  const texto = () => { b.textContent = enPantalla() ? 'Salir de pantalla completa' : 'Pantalla completa'; };
  b.onclick = (e) => {
    e.stopPropagation();
    if (!puede) {
      fijarMenu(false);
      let visto = false; try { visto = localStorage.getItem('dec_nota_pantalla') === 'si'; localStorage.setItem('dec_nota_pantalla', 'si'); } catch { /* nada */ }
      if (!visto) UI.aviso('Para pantalla completa: Compartir → Agregar a inicio', 5000);
      return;
    }
    if (enPantalla()) (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    else { const r = (el.requestFullscreen || el.webkitRequestFullscreen).call(el, { navigationUI: 'hide' }); r?.catch?.(() => {}); }
  };
  document.addEventListener('fullscreenchange', texto); document.addEventListener('webkitfullscreenchange', texto);
}

// Cierre: Certeza Total DEC (después del último render 360)
function mostrarCierre() {
  $('cierre').classList.add('visible');
  $('btnCierreOtraVez').onclick = (e) => { e.stopPropagation(); $('cierre').classList.remove('visible'); abrir360(0); };
  $('btnCierreCasa').onclick = (e) => { e.stopPropagation(); $('cierre').classList.remove('visible'); if (SOLO_360) abrir360(0); else cerrar360(); };
  if (SOLO_360) $('btnCierreCasa').textContent = 'Volver al inicio';
}

// ----------------------------------------------------------------------------
// Renderer, escena, cámara y "rig"
// ----------------------------------------------------------------------------
const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
// Celular o tableta (pantalla táctil) que NO es un visor de VR: controles táctiles y versión ligera
const ES_VISOR_VR = /OculusBrowser|Quest|Pico|Wolvic/i.test(navigator.userAgent);
const ES_MOVIL = !ES_VISOR_VR && window.matchMedia('(pointer: coarse)').matches;
renderer.setPixelRatio(Math.min(window.devicePixelRatio, ES_MOVIL ? 1.5 : 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.shadowMap.enabled = false;            // sin sombras dinámicas
renderer.xr.enabled = true;
renderer.xr.setReferenceSpaceType('local-floor');
renderer.xr.setFoveation(1);
document.body.appendChild(renderer.domElement);

const escena = new THREE.Scene();
escena.background = new THREE.Color(0xbfd3e6);

const camara = new THREE.PerspectiveCamera(70, window.innerWidth / window.innerHeight, 0.05, 500);
// Orden de lo translúcido (15 dic 2026, foto del Arquitecto DEC: la alberca del fondo se pintaba encima de la cortina del comedor).
// Las piezas horneadas comparten origen, así que se comparan por la distancia de la cámara a su caja, no a su origen: primero lo lejano.
// Agua, cristal y tela (órdenes 0, 2 y 3) compiten entre sí por distancia; sombras (1) van antes y avisos o paneles (> 3) después.
const _ordenCaja = new THREE.Box3(), _ordenCam = new THREE.Vector3(), _ordenDist = new WeakMap();
function distanciaTranslucido(o) {
  const cuadro = renderer.info.render.frame; let d = _ordenDist.get(o);
  if (!d) _ordenDist.set(o, d = { cuadro: -1, v: 0 });
  if (d.cuadro !== cuadro) {
    if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
    d.cuadro = cuadro; d.v = _ordenCaja.copy(o.geometry.boundingBox).applyMatrix4(o.matrixWorld).distanceToPoint(_ordenCam.setFromMatrixPosition(camara.matrixWorld));
  }
  return d.v;
}
const grupoOrden = (r) => (r === 0 || r === 2 || r === 3 ? 2 : r);
renderer.setTransparentSort((a, b) => {
  if (a.groupOrder !== b.groupOrder) return a.groupOrder - b.groupOrder;
  const ra = grupoOrden(a.renderOrder), rb = grupoOrden(b.renderOrder);
  if (ra !== rb) return ra - rb;
  if (ra === 2 && a.object.geometry && b.object.geometry) { const d = distanciaTranslucido(b.object) - distanciaTranslucido(a.object); if (Math.abs(d) > 1e-4) return d; }
  return a.renderOrder - b.renderOrder || b.z - a.z || a.id - b.id;
});
camara.rotation.order = 'YXZ';
camara.position.set(0, ALTURA_OJOS_ESCRITORIO, 0);

// El rig se mueve por la casa; la cámara y los controles van dentro.
// En VR la altura de ojos la da el visor ('local-floor'): rig.y = nivel del piso.
const rig = new THREE.Group();
rig.name = 'rig_usuario';
rig.add(camara);
escena.add(rig);

window.addEventListener('resize', () => {
  if (renderer.xr.isPresenting || REPRO.activo) return;   // REPRO: el video se graba a 1920×1080 fijo
  camara.aspect = window.innerWidth / window.innerHeight;
  camara.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

// Entorno neutro (para reflejos y para mallas sin lightmap en modo horneada)
const pmrem = new THREE.PMREMGenerator(renderer);
const texEntorno = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
pmrem.dispose();

// ----------------------------------------------------------------------------
// Estado global
// ----------------------------------------------------------------------------
let CONFIG = CONFIG_BASE;
let URL_BASE = new URL('.', location.href);
const rangosColision = [];      // [{ base, malla }]: primer vértice de cada malla dentro de geomColision
let geomColision = null;        // geometría única en coordenadas de mundo con BVH
let modelo = null;
let pisoY = 0;                  // altura actual del piso bajo el usuario (suavizada)
let pisoReal = 0;               // piso detectado sin suavizar (base de los rayos de muro)
let indicePunto = -1;
let modoLuz = 'dia';
let hayNoche = false;
const mallasLuz = [];           // registro de mallas para alternar lightmaps
const texturasLM = { dia: new Map(), noche: new Map() };
const luces = {};

// ----------------------------------------------------------------------------
// Raycasts contra la geometría de colisión (BVH)
// ----------------------------------------------------------------------------
const _rayo = new THREE.Ray();
function lanzarRayo(origen, direccion, lejos, cerca = 0) {
  if (!geomColision) return null;
  _rayo.origin.copy(origen);
  _rayo.direction.copy(direccion).normalize();
  const hit = geomColision.boundsTree.raycastFirst(_rayo, THREE.DoubleSide, cerca, lejos);
  return hit || null;
}

const ABAJO = new THREE.Vector3(0, -1, 0);
const ARRIBA = new THREE.Vector3(0, 1, 0);

// Busca el piso bajo (x, z) empezando a `desdeY` hacia abajo.
function pisoDebajo(x, desdeY, z, lejos = 60) {
  const hit = lanzarRayo(new THREE.Vector3(x, desdeY, z), ABAJO, lejos);
  if (!hit) return null;
  return hit.point.y;
}

// ----------------------------------------------------------------------------
// Construcción de la geometría de colisión
// ----------------------------------------------------------------------------
function bloquea(malla, raiz) {
  if (!malla.visible) return false;
  const nombres = nombresConPadres(malla, raiz).map((n) => n.toUpperCase());
  for (const token of CONFIG.colision.ignorar) {
    const t = String(token).toUpperCase();
    if (nombres.some((n) => n.includes(t))) return false;
  }
  // Materiales que no bloquean (p. ej. hojas de puerta de ArchiCAD: así se pasa aunque la puerta esté cerrada)
  const mats = materialesDe(malla).map((m) => (m?.name || '').toUpperCase());
  for (const token of CONFIG.colision.ignorar_materiales || []) {
    const t = String(token).toUpperCase();
    if (mats.some((n) => n.includes(t))) return false;
  }
  if (!CONFIG.colision.vidrios_bloquean && materialesDe(malla).some(esVidrio)) return false;
  return true;
}

// Piezas que se atraviesan caminando (cortinas, hojas de puerta, jaladeras) pero que sí se tocan con las herramientas (14 dic 2026,
// Arquitecto DEC: «no puedo absorber el material de las cortinas»): no están en la geometría de colisión, así que se buscan aparte.
const atravesables = [], _rcAtr = new THREE.Raycaster();
function lanzarRayoPieza(origen, direccion, lejos, cerca = 0) {
  const h = lanzarRayo(origen, direccion, lejos, cerca);
  _rcAtr.set(origen, direccion); _rcAtr.near = cerca; _rcAtr.far = h ? h.distance : lejos;
  const a = _rcAtr.intersectObjects(atravesables.filter((o) => o.visible), false)[0];
  if (a) { a.piezaDEC = true; a.face = { ...a.face, normal: a.face.normal.clone().transformDirection(a.object.matrixWorld) }; return a; }
  return h;
}
function construirColision(raiz) {
  atravesables.length = 0;
  raiz.updateMatrixWorld(true);
  const mallas = [];
  let totalVert = 0, totalIdx = 0;
  raiz.traverse((o) => {
    if (!o.isMesh || o.isPoints || o.isLine || o.isSkinnedMesh) return;
    const pos = o.geometry?.attributes?.position;
    if (!pos) return;
    if (!bloquea(o, raiz)) { atravesables.push(o); if (DEBUG) console.log('[colisión] atravesable:', o.name); return; }
    const n = o.isInstancedMesh ? o.count : 1;
    mallas.push(o);
    totalVert += pos.count * n;
    totalIdx += (o.geometry.index ? o.geometry.index.count : pos.count) * n;
  });

  const posiciones = new Float32Array(totalVert * 3);
  const indices = new Uint32Array(totalIdx);
  const v = new THREE.Vector3();
  const m = new THREE.Matrix4();
  const mi = new THREE.Matrix4();
  let base = 0, pv = 0, pi = 0;
  rangosColision.length = 0;   // herramientas (13 dic 2026): de qué malla es cada vértice → objeto y material de una marca

  for (const o of mallas) {
    rangosColision.push({ base, ibase: pi, malla: o });
    const g = o.geometry;
    const pos = g.attributes.position;
    const n = o.isInstancedMesh ? o.count : 1;
    for (let k = 0; k < n; k++) {
      if (o.isInstancedMesh) { o.getMatrixAt(k, mi); m.multiplyMatrices(o.matrixWorld, mi); } else m.copy(o.matrixWorld);
      for (let i = 0; i < pos.count; i++) {
        v.fromBufferAttribute(pos, i).applyMatrix4(m);
        posiciones[pv++] = v.x; posiciones[pv++] = v.y; posiciones[pv++] = v.z;
      }
      if (g.index) for (let j = 0; j < g.index.count; j++) indices[pi++] = base + g.index.getX(j);
      else for (let j = 0; j < pos.count; j++) indices[pi++] = base + j;
      base += pos.count;
    }
  }

  // Pasos (5 dic 2026, regla DEC: en el VR toda salida al exterior con cancelería se cruza). escena.json:
  // "colision": {"pasos": [{"nombre": "Sala → terraza", "min": [x, y, z], "max": [x, y, z]}]} en coordenadas de Blender (Z arriba).
  // Los triángulos con centro dentro de una caja de paso no entran a la colisión (se camina y se teletransporta a través).
  let indicesFin = indices;
  const pasos = (CONFIG.colision.pasos || []).map((p) => ({ n: p.nombre, a: [p.min[0], p.min[2], -p.max[1]], b: [p.max[0], p.max[2], -p.min[1]], q: 0 }));
  if (pasos.length) {
    const keep = new Uint32Array(indices.length); let k2 = 0;
    for (let j = 0; j < indices.length; j += 3) {
      const i0 = indices[j] * 3, i1 = indices[j + 1] * 3, i2 = indices[j + 2] * 3;
      const cx = (posiciones[i0] + posiciones[i1] + posiciones[i2]) / 3, cy = (posiciones[i0 + 1] + posiciones[i1 + 1] + posiciones[i2 + 1]) / 3, cz = (posiciones[i0 + 2] + posiciones[i1 + 2] + posiciones[i2 + 2]) / 3;
      const p = pasos.find((P) => cx >= P.a[0] && cx <= P.b[0] && cy >= P.a[1] && cy <= P.b[1] && cz >= P.a[2] && cz <= P.b[2]);
      if (p) { p.q++; continue; }
      keep[k2++] = indices[j]; keep[k2++] = indices[j + 1]; keep[k2++] = indices[j + 2];
    }
    indicesFin = keep.slice(0, k2);
    console.info('[colisión] pasos:', pasos.map((p) => `${p.n}: ${p.q} triángulos fuera`).join(' · '));
    window.estadoPasos = () => pasos.map((p) => ({ nombre: p.n, triangulos: p.q }));
  }
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(posiciones, 3));
  geom.setIndex(new THREE.BufferAttribute(indicesFin, 1));
  const t0 = performance.now();
  geom.computeBoundsTree();
  console.log(`[colisión] ${mallas.length} mallas, ${(indicesFin.length / 3).toLocaleString('es-MX')} triángulos, BVH en ${(performance.now() - t0).toFixed(0)} ms`);
  return geom;
}

// ----------------------------------------------------------------------------
// Movimiento con colisión (rayos horizontales + deslizamiento)
// ----------------------------------------------------------------------------
const _perp = new THREE.Vector3();
const _org = new THREE.Vector3();

// Rayos del cuerpo en dirección `dir`: a cada altura, uno al centro y dos a los lados.
function golpeCuerpo(pie, dir, lejos) {
  const R = CONFIG.colision.radio;
  _perp.set(-dir.z, 0, dir.x);
  let mejor = null;
  for (const h of CONFIG.colision.alturas_rayos) {
    for (const lado of [0, 0.7, -0.7]) {
      _org.set(pie.x + _perp.x * R * lado, Math.max(pisoY, pisoReal) + h, pie.z + _perp.z * R * lado);
      const hit = lanzarRayo(_org, dir, lejos);
      if (hit && (!mejor || hit.distance < mejor.distance)) mejor = hit;
    }
  }
  if (!mejor) return null;
  // Normal horizontal mirando hacia el usuario
  const n = mejor.face.normal.clone(); n.y = 0;
  if (n.lengthSq() < 1e-6) n.copy(dir).negate(); // superficie casi horizontal: frena de frente
  n.normalize();
  if (n.dot(dir) > 0) n.negate();
  return { distancia: mejor.distance, normal: n };
}

// Empuja hacia afuera si el cuerpo quedó dentro del radio de un muro.
const DIRS_RADIALES = Array.from({ length: 8 }, (_, i) => {
  const a = (i / 8) * Math.PI * 2;
  return new THREE.Vector3(Math.cos(a), 0, Math.sin(a));
});
function empujarFuera(pie) {
  const R = CONFIG.colision.radio;
  const corr = new THREE.Vector3();
  for (const h of CONFIG.colision.alturas_rayos) {
    _org.set(pie.x, Math.max(pisoY, pisoReal) + h, pie.z);
    for (const d of DIRS_RADIALES) {
      const hit = lanzarRayo(_org, d, R);
      if (hit) corr.addScaledVector(d, -(R - hit.distance));
    }
  }
  if (corr.length() > 0.1) corr.setLength(0.1);
  return corr;
}

// Devuelve el desplazamiento permitido (con deslizamiento sobre muros).
function resolverMovimiento(pieInicial, desplazamiento) {
  const R = CONFIG.colision.radio;
  const pie = pieInicial.clone();
  const restante = desplazamiento.clone(); restante.y = 0;
  const dir = new THREE.Vector3();
  for (let iter = 0; iter < 3 && restante.lengthSq() > 1e-10; iter++) {
    const largo = restante.length();
    dir.copy(restante).divideScalar(largo);
    const g = golpeCuerpo(pie, dir, largo + R);
    if (!g) { pie.add(restante); restante.set(0, 0, 0); break; }
    const avance = Math.min(largo, Math.max(0, g.distancia - R - 0.005));
    pie.addScaledVector(dir, avance);
    restante.copy(dir).multiplyScalar(largo - avance);
    // Deslizar: quitamos la componente que va contra el muro
    const contra = restante.dot(g.normal);
    if (contra < 0) restante.addScaledVector(g.normal, -contra);
  }
  pie.add(empujarFuera(pie));
  return pie.sub(pieInicial);
}

const _cabeza = new THREE.Vector3();
function posCabeza(out = _cabeza) { camara.getWorldPosition(out); return out; }

// Mueve el rig en el plano horizontal respetando muros.
function caminar(desp) {
  if (modo360) return;
  if (!geomColision) { rig.position.add(desp); return; }
  const c = posCabeza();
  const pie = new THREE.Vector3(c.x, pisoY, c.z);
  const real = resolverMovimiento(pie, desp);
  rig.position.x += real.x;
  rig.position.z += real.z;
}

// Sigue el piso bajo la cabeza: sube escalones hasta escalon_max, baja caídas.
function seguirPiso(dt) {
  if (!geomColision) return;
  const c = posCabeza();
  const max = CONFIG.colision.escalon_max;
  const y = pisoDebajo(c.x, pisoY + max + 0.01, c.z);
  if (y == null) return;               // fuera del modelo: no cambia
  pisoReal = y;
  const k = 1 - Math.exp(-dt * (y > pisoY ? 14 : 9));
  pisoY += (y - pisoY) * k;
  if (Math.abs(y - pisoY) < 0.001) pisoY = y;
  rig.position.y = pisoY;
}

// Gira el rig alrededor de la cabeza (giro por pasos).
function girar(angulo) {
  const c = posCabeza().clone();
  rig.position.sub(c).applyAxisAngle(EJE_Y, angulo).add(c);
  rig.rotation.y += angulo;
  rig.updateMatrixWorld(true);
}

// Coloca al usuario con los pies en `pos` (x,z) y piso `y`, mirando hacia `mirar`.
function colocarUsuario(pos, y, mirar) {
  const yawObjetivo = mirar ? Math.atan2(-(mirar.x - pos.x), -(mirar.z - pos.z)) : null;
  rig.updateMatrixWorld(true);
  if (renderer.xr.isPresenting) {
    if (yawObjetivo != null) {
      const e = new THREE.Euler().setFromQuaternion(camara.quaternion, 'YXZ');
      rig.rotation.y = yawObjetivo - e.y;
    }
    rig.updateMatrixWorld(true);
    // Mover para que la cabeza (no el centro del rig) quede sobre el punto
    const c = posCabeza();
    rig.position.x += pos.x - c.x;
    rig.position.z += pos.z - c.z;
  } else {
    rig.rotation.y = 0;
    rig.position.set(pos.x, y, pos.z);
    if (yawObjetivo != null) {
      camara.rotation.y = yawObjetivo;
      const dy = mirar.y - (y + ALTURA_OJOS_ESCRITORIO);
      const dh = Math.hypot(mirar.x - pos.x, mirar.z - pos.z);
      camara.rotation.x = THREE.MathUtils.clamp(Math.atan2(dy, dh), -1.2, 1.2);
    }
  }
  pisoY = pisoReal = y;
  rig.position.y = y;
  rig.updateMatrixWorld(true);
}

// Encuentra el piso para un punto de la configuración.
function pisoParaPunto(p) {
  let y = pisoDebajo(p.x, p.y + 1.0, p.z, 3);
  if (y == null) y = pisoDebajo(p.x, p.y + 60, p.z, 120);
  return y == null ? p.y : y;
}

// ----------------------------------------------------------------------------
// Validación de teletransporte
// ----------------------------------------------------------------------------
function destinoValido(hit) {
  if (!hit) return false;
  if (Math.abs(hit.face.normal.y) < 0.9) return false;            // solo superficies casi horizontales
  const p = hit.point;
  if (p.y - pisoY > CONFIG.movimiento.teletransporte_subida_max) return false;
  // Espacio libre arriba (no debajo de mesas, ni dentro de muros bajo losa)
  if (lanzarRayo(new THREE.Vector3(p.x, p.y + 0.05, p.z), ARRIBA, 1.85)) return false;
  // Holgura del cuerpo a media altura
  const R = CONFIG.colision.radio;
  const o = new THREE.Vector3(p.x, p.y + 1.0, p.z);
  for (const d of DIRS_RADIALES) { const h = lanzarRayo(o, d, R * 0.8); if (h) return false; }
  // Piso alrededor (evita bordes y lomos de muros delgados)
  let apoyos = 0;
  for (let i = 0; i < 8; i += 2) {
    const d = DIRS_RADIALES[i];
    const y = pisoDebajo(p.x + d.x * R * 0.8, p.y + 0.3, p.z + d.z * R * 0.8, 0.7);
    if (y != null && Math.abs(y - p.y) < 0.35) apoyos++;
  }
  return apoyos >= 3;
}

// Orientación horizontal (yaw) hacia donde mira la cabeza: 0 = −Z
function yawCabeza() {
  const d = new THREE.Vector3(); camara.getWorldDirection(d);
  return Math.atan2(-d.x, -d.z);
}
// yawFinal (opcional): hacia dónde quedar mirando al llegar (flecha estilo Twinmotion)
function teletransportar(punto, yawFinal = null) {
  fundido(() => {
    const c = posCabeza();
    rig.position.x += punto.x - c.x;
    rig.position.z += punto.z - c.z;
    pisoY = pisoReal = punto.y;
    rig.position.y = pisoY;
    if (yawFinal != null) {
      rig.updateMatrixWorld(true);
      let delta = yawFinal - yawCabeza();
      delta = Math.atan2(Math.sin(delta), Math.cos(delta));
      girar(delta);
    }
  });
}

// ----------------------------------------------------------------------------
// Elementos visuales: marcador, arco, fundido, letreros
// ----------------------------------------------------------------------------
const COLOR_NARANJA_DEC = 0xbb552f;   // naranja del logotipo DEC
const COLOR_ANILLO = 0xb4b4b4;        // gris
const marcador = new THREE.Group();
{
  // Marca DEC (David, 15 nov 2026): círculo gris, flecha naranja DEC y logotipo DEC adentro (proporción original)
  const anillo = new THREE.Mesh(
    new THREE.RingGeometry(0.22, 0.27, 48).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial({ color: COLOR_ANILLO, transparent: true, opacity: 0.95, depthWrite: false })
  );
  const disco = new THREE.Mesh(
    new THREE.CircleGeometry(0.22, 48).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial({ color: 0x2e2e30, transparent: true, opacity: 0.8, depthWrite: false })
  );
  // Logotipo: 1057 × 225 px → se conserva la proporción (nunca deformar el logo)
  const texLogo = new THREE.TextureLoader().load(new URL('logo_dec.png', location.href).href);
  texLogo.colorSpace = THREE.SRGBColorSpace;
  const anchoLogo = 0.34, altoLogo = anchoLogo * 225 / 1057;
  const logo = new THREE.Mesh(
    new THREE.PlaneGeometry(anchoLogo, altoLogo).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial({ map: texLogo, transparent: true, depthWrite: false, toneMapped: false })
  );
  logo.position.y = 0.003;     // la parte de arriba del logo apunta hacia la flecha: se lee de frente
  disco.add(logo);
  // Flecha: indica hacia dónde quedarás mirando al teletransportarte (apunta a −Z local)
  const forma = new THREE.Shape();
  forma.moveTo(0, 0.62); forma.lineTo(0.17, 0.34); forma.lineTo(0.06, 0.34); forma.lineTo(0.06, 0.29);
  forma.lineTo(-0.06, 0.29); forma.lineTo(-0.06, 0.34); forma.lineTo(-0.17, 0.34); forma.closePath();
  const flecha = new THREE.Mesh(
    new THREE.ShapeGeometry(forma).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial({ color: COLOR_NARANJA_DEC, transparent: true, opacity: 0.98, depthWrite: false, side: THREE.DoubleSide, toneMapped: false })
  );
  flecha.position.y = 0.002;
  marcador.add(anillo, disco, flecha);
  marcador.userData.anillo = anillo;
  marcador.userData.flecha = flecha;
  marcador.visible = false;
  marcador.renderOrder = 10;
  escena.add(marcador);
}
function pintarMarcador(valido) {
  marcador.userData.anillo.material.color.set(valido ? COLOR_ANILLO : 0xd0605a);
  marcador.children[1].visible = valido;
  marcador.userData.flecha.visible = valido && renderer.xr.isPresenting;
}

const N_ARCO = 140;   // tramos del arco (con velocidad 11 m/s el vuelo largo dura ~2.5 s)
const arco = new THREE.Line(
  new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(new Float32Array(N_ARCO * 3), 3)),
  new THREE.LineBasicMaterial({ color: 0xc9b28a, transparent: true, opacity: 0.9 })
);
arco.frustumCulled = false;
arco.visible = false;
escena.add(arco);

// Fundido a negro para teletransporte y saltos (reduce mareo)
const esferaFundido = new THREE.Mesh(
  new THREE.SphereGeometry(0.25, 16, 12),
  new THREE.MeshBasicMaterial({ color: 0x000000, side: THREE.BackSide, transparent: true, opacity: 0, depthTest: false, depthWrite: false })
);
esferaFundido.renderOrder = 1000;
esferaFundido.visible = false;
camara.add(esferaFundido);
let fundidoEstado = null;
// Transiciones (David, 19 nov 2026): el fundido acepta color (blanco cálido al entrar a un 360) y, si alMedio
// regresa una promesa (el 360 aún se está bajando), se queda cubierto hasta que termine (máximo 15 s).
const NEGRO = 0x000000, BLANCO_CALIDO = 0xfff1dc;
function fundido(alMedio, duracion = 0.14, color = NEGRO) {
  if (fundidoEstado || document.hidden) { return alMedio(); }   // pestaña oculta: no hay cuadros que animen el fundido
  const est = fundidoEstado = { t0: performance.now(), fase: 'baja', alMedio, d: duracion };
  esferaFundido.material.color.setHex(color);
  esferaFundido.visible = true;
  // respaldo: si el navegador frena los cuadros (pestaña en segundo plano), el cambio igual ocurre
  setTimeout(() => { if (fundidoEstado === est && est.fase === 'baja') pasarAlMedio(est); }, duracion * 4000 + 200);
}
function pasarAlMedio(f) {
  f.fase = 'espera'; f.t0 = performance.now();
  let r; try { r = f.alMedio(); } catch (e) { console.error(e); }
  const subir = () => { if (fundidoEstado === f && f.fase === 'espera') { f.fase = 'sube'; f.t0 = performance.now(); } };
  if (r && typeof r.then === 'function') { r.then(subir, subir); setTimeout(subir, 15000); } else subir();
}
function actualizarFundido(dt) {
  if (!fundidoEstado) return;
  const f = fundidoEstado;
  // reloj real (19 nov 2026): si un cuadro se atora (p. ej. al subir un 360 de 5120 px), el fundido no se alarga
  const a = Math.min(1, (performance.now() - f.t0) / 1000 / f.d);
  if (f.fase === 'espera') { esferaFundido.material.opacity = 1; return; }
  if (f.fase === 'baja') {
    esferaFundido.material.opacity = a;
    if (a >= 1) pasarAlMedio(f);
  } else {
    esferaFundido.material.opacity = 1 - a;
    if (a >= 1) { esferaFundido.visible = false; fundidoEstado = null; }
  }
}

// Letrero 3D (para VR): se coloca en el mundo frente a la cabeza.
function crearLetrero(ancho, alto, pxAncho, pxAlto) {
  const lienzo = document.createElement('canvas');
  lienzo.width = pxAncho; lienzo.height = pxAlto;
  const tex = new THREE.CanvasTexture(lienzo);
  tex.colorSpace = THREE.SRGBColorSpace;
  const malla = new THREE.Mesh(
    new THREE.PlaneGeometry(ancho, alto),
    new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthTest: false, depthWrite: false, toneMapped: false })
  );
  malla.renderOrder = 1001;   // encima del fundido (aviso «Cargando» mientras el 360 baja)
  malla.userData = { lienzo, ctx: lienzo.getContext('2d'), tex };
  return malla;
}
const letrero = crearLetrero(0.9, 0.18, 1024, 205);
letrero.visible = false;
escena.add(letrero);
let tLetrero = 0;
function mostrarLetrero(texto, segundos = 3) {
  UI.aviso(texto, segundos * 1000);
  if (!renderer.xr.isPresenting) return;
  const { ctx, lienzo, tex } = letrero.userData;
  ctx.clearRect(0, 0, lienzo.width, lienzo.height);
  ctx.fillStyle = 'rgba(17,18,20,0.82)';
  const r = 40, w = lienzo.width, h = lienzo.height;
  ctx.beginPath(); ctx.roundRect(4, 4, w - 8, h - 8, r); ctx.fill();
  ctx.fillStyle = '#ecebe7';
  ctx.font = '500 84px system-ui, sans-serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText(texto, w / 2, h / 2 + 4, w - 80);
  tex.needsUpdate = true;
  const c = posCabeza().clone();
  const dir = new THREE.Vector3(); camara.getWorldDirection(dir); dir.y = 0; dir.normalize();
  letrero.position.copy(c).addScaledVector(dir, 1.6); letrero.position.y = c.y - 0.15;
  letrero.lookAt(c.x, letrero.position.y, c.z);
  letrero.material.opacity = 1;
  letrero.visible = true;
  tLetrero = segundos;
}
function actualizarLetrero(dt) {
  if (!letrero.visible) return;
  tLetrero -= dt;
  if (tLetrero < 0.5) letrero.material.opacity = Math.max(0, tLetrero / 0.5);
  if (tLetrero <= 0) letrero.visible = false;
}

// Logo DEC al entrar a VR: aparece frente a la vista y se desvanece en ~1.6 s.
// Proporción original del logotipo (1057 × 225): nunca se deforma; solo se anima la opacidad.
const logoVR = new THREE.Mesh(
  new THREE.PlaneGeometry(0.56, 0.56 * 225 / 1057),
  new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthTest: false, depthWrite: false, toneMapped: false })
);
logoVR.renderOrder = 950;
logoVR.visible = false;
escena.add(logoVR);
new THREE.TextureLoader().load(new URL('logo_dec.png', location.href).href, (t) => {
  t.colorSpace = THREE.SRGBColorSpace;
  logoVR.material.map = t;
  logoVR.material.needsUpdate = true;
}, undefined, () => console.warn('[logo VR] no se pudo cargar logo_dec.png'));
let logoVREstado = null;        // { cuadros, t } mientras está activo
function mostrarLogoVR() {
  if (!logoVR.material.map) return;   // sin textura no se muestra nada
  logoVREstado = { cuadros: 0, t: 0 };
}
function actualizarLogoVR(dt) {
  if (!logoVREstado) return;
  if (!renderer.xr.isPresenting) { logoVREstado = null; logoVR.visible = false; return; }
  const e = logoVREstado;
  // Se coloca hasta el 3er cuadro de VR, cuando la pose real de la cabeza ya llegó
  if (e.cuadros < 3) {
    if (++e.cuadros === 3) {
      const c = posCabeza().clone();
      const dir = new THREE.Vector3(); camara.getWorldDirection(dir); dir.y = 0;
      if (dir.lengthSq() < 1e-6) dir.set(0, 0, -1);
      dir.normalize();
      logoVR.position.copy(c).addScaledVector(dir, 1.5); logoVR.position.y = c.y + 0.05;
      logoVR.lookAt(c.x, logoVR.position.y, c.z);
      logoVR.visible = true;
    }
    return;
  }
  e.t += dt;
  const ENTRA = 0.25, QUEDA = 0.6, SALE = 0.8;
  let a;
  if (e.t < ENTRA) a = e.t / ENTRA;
  else if (e.t < ENTRA + QUEDA) a = 1;
  else a = Math.max(0, 1 - (e.t - ENTRA - QUEDA) / SALE);
  logoVR.material.opacity = a;
  if (e.t >= ENTRA + QUEDA + SALE) { logoVR.visible = false; logoVREstado = null; }
}

// ----------------------------------------------------------------------------
// Controles de VR
// ----------------------------------------------------------------------------
const controles = [];
const grips = [];
const fabricaModelos = new XRControllerModelFactory();
fabricaModelos.setPath(CDN_PERFILES_XR);
for (let i = 0; i < 2; i++) {
  const c = renderer.xr.getController(i);
  c.addEventListener('connected', (e) => { c.userData.fuente = e.data; c.userData.mano = e.data.handedness; c.userData.previo = []; });
  c.addEventListener('disconnected', () => { c.userData.fuente = null; c.userData.mano = null; });
  rig.add(c);
  const grip = renderer.xr.getControllerGrip(i);
  grip.add(fabricaModelos.createControllerModel(grip));
  rig.add(grip);
  controles.push(c);
  grips.push(grip);
}
function control(mano) { return controles.find((c) => c.userData.mano === mano && c.userData.fuente?.gamepad); }

// ----------------------------------------------------------------------------
// Calibrar piso (Motor DEC, 12 dic 2026). 'local-floor' pone el piso donde el Quest CREE que está el piso de su área de
// juego; si esa calibración está mal (límite estacionario, otro cuarto, entrar sentado), los ojos quedan bajos y un
// plafón de 2.70 se siente de 3.70. Gesto: apoyar un control en el piso y apretar los DOS grips 1.5 s. El visor mide el
// control, mueve el origen del espacio de referencia para que ese punto sea el piso (y = 0) y lo guarda en el aparato.
// ----------------------------------------------------------------------------
const PISO = { base: null, ajuste: 0, t: 0, hecho: false, aviso: false };
const RADIO_CONTROL = 0.03;   // del centro medido al punto del control que toca el piso (± 3 cm)
try { PISO.ajuste = parseFloat(localStorage.getItem('dec_ajuste_piso')) || 0; } catch { /* sin almacenamiento */ }
function aplicarAjustePiso() {
  if (!PISO.base) return;
  renderer.xr.setReferenceSpace(PISO.ajuste
    ? PISO.base.getOffsetReferenceSpace(new XRRigidTransform({ x: 0, y: PISO.ajuste, z: 0 }))
    : null);
}
function iniciarAjustePiso() {
  renderer.xr.setReferenceSpace(null);
  PISO.base = renderer.xr.getReferenceSpace();
  aplicarAjustePiso();
}
function terminarAjustePiso() { PISO.base = null; PISO.t = 0; renderer.xr.setReferenceSpace(null); }
function guardarAjustePiso(v) {
  PISO.ajuste = v;
  try { if (v) localStorage.setItem('dec_ajuste_piso', v.toFixed(3)); else localStorage.removeItem('dec_ajuste_piso'); } catch { /* nada */ }
  rotuloPiso();
}
function textoAjustePiso() {
  const cm = Math.round(PISO.ajuste * 100);
  return cm ? `piso corregido ${cm > 0 ? '+' : ''}${cm} cm` : 'piso del Quest sin corregir';
}
function calibrarPiso() {
  let y = Infinity;
  controles.forEach((c, k) => { if (c.userData.fuente) y = Math.min(y, c.position.y, grips[k].position.y); });   // el control más bajo
  if (!isFinite(y)) return;
  const piso = y - RADIO_CONTROL;                 // dónde está el piso real, en el espacio que se usa ahora
  const nuevo = PISO.ajuste + piso;
  if (Math.abs(nuevo) > 1.5) { avisoCalibracion('No se calibró: baja un control hasta tocar el piso', 4); return; }
  guardarAjustePiso(Math.abs(nuevo) < 0.005 ? 0 : nuevo);
  aplicarAjustePiso();
  const ojos = camara.position.y - piso;
  avisoCalibracion(`Piso calibrado · ${textoAjustePiso()} · tus ojos a ${ojos.toFixed(2)} m`, 6);
}
function revisarCalibrarPiso(dt) {
  const i = control('left'), d = control('right');
  const ambos = i && d && i.userData.fuente.gamepad.buttons[1]?.pressed && d.userData.fuente.gamepad.buttons[1]?.pressed;
  if (!ambos) { PISO.t = 0; PISO.hecho = false; PISO.aviso = false; return; }
  PISO.t += dt;
  if (PISO.t > 0.4 && !PISO.aviso) { PISO.aviso = true; avisoCalibracion('Calibrando piso: apoya un control en el piso y sigue apretando…', 3); }
  if (PISO.t >= 1.5 && !PISO.hecho) { PISO.hecho = true; calibrarPiso(); }
}
// Botón del panel: muestra la corrección guardada en este aparato y la borra si se toca.
function rotuloPiso() { const b = $('btnPiso'); if (b) b.textContent = PISO.ajuste ? `Piso: ${Math.round(PISO.ajuste * 100)} cm (borrar)` : 'Calibrar piso'; const m = $('btnMenu_piso'); if (m) m.textContent = PISO.ajuste ? `Altura: ${Math.round(PISO.ajuste * 100)} cm (borrar)` : 'Calibrar altura'; }
function prepararBotonPiso() {
  const b = $('btnPiso'); if (!b) return;
  b.style.display = ''; rotuloPiso();
  b.onclick = () => {
    if (PISO.ajuste) { guardarAjustePiso(0); aplicarAjustePiso(); UI.aviso('Corrección del piso borrada: se usa el piso del Quest', 4000); return; }
    UI.aviso('En VR: apoya un control en el piso y aprieta los dos grips 1.5 s. El visor empareja su piso con el tuyo.', 7000);
  };
}

// Detecta el flanco de subida de un botón
function pulsado(c, i) {
  const gp = c.userData.fuente.gamepad;
  const ahora = !!gp.buttons[i]?.pressed;
  const antes = !!c.userData.previo[i];
  c.userData.previo[i] = ahora;
  return ahora && !antes;
}
function ejes(gp) {
  const a = gp.axes;
  return a.length >= 4 ? [a[2], a[3]] : [a[0] || 0, a[1] || 0];
}

let giroArmado = true;
let alcanceArco = 0.72;   // REV3: el tiro por defecto era demasiado largo; el joystick lo ajusta entre 0.45 y 1.6
let apuntando = false;
let destino = null;
const _gravedad = new THREE.Vector3(0, -9.8, 0);

function actualizarVR(dt) {
  const izq = control('left');
  const der = control('right');

  // Caminar suave con el joystick izquierdo, relativo a la cabeza
  if (izq) {
    const [x, y] = ejes(izq.userData.fuente.gamepad);
    const mag = Math.hypot(x, y);
    if (mag > 0.15) {
      const f = new THREE.Vector3(); camara.getWorldDirection(f); f.y = 0;
      if (f.lengthSq() > 1e-6) {
        f.normalize();
        const derecha = new THREE.Vector3(-f.z, 0, f.x);
        const escala = Math.min(1, (mag - 0.15) / 0.85) / mag;
        const desp = new THREE.Vector3()
          .addScaledVector(f, -y * escala)
          .addScaledVector(derecha, x * escala)
          .multiplyScalar(CONFIG.movimiento.velocidad * dt);
        caminar(desp);
      }
    }
  }

  if (der) {
    const gp = der.userData.fuente.gamepad;
    const [x, y] = ejes(gp);
    // Herramientas (13 dic 2026): si el rayo apunta a un panel o hay una herramienta activa, el gatillo es de ella (no teletransporta)
    const usoHerr = controlDerechoHerramientas(der, dt);
    const gatillo = !!gp.buttons[0]?.pressed && !usoHerr.gatillo;

    // Giro por pasos con zona muerta e histéresis (no mientras se apunta: ahí el joystick mueve la flecha)
    if (!gatillo && !usoHerr.stick) {
      if (giroArmado && Math.abs(x) > 0.65) {
        girar(-Math.sign(x) * THREE.MathUtils.degToRad(CONFIG.movimiento.giro_grados));
        giroArmado = false;
      } else if (!giroArmado && Math.abs(x) < 0.3) giroArmado = true;
    }

    // Teletransporte con el gatillo derecho + flecha de orientación (como Twinmotion):
    // girar la muñeca o empujar el joystick derecho gira la flecha; al soltar quedas mirando hacia ella.
    if (gatillo) {
      apuntando = true;
      // REV3 de David (16 nov): joystick derecho adelante/atrás alarga o acorta el tiro; la muñeca gira la flecha
      if (Math.abs(y) > 0.25) alcanceArco = THREE.MathUtils.clamp(alcanceArco - y * dt * 0.9, 0.45, 1.6);
      destino = calcularArco(der);
      if (destino) {
        const q = new THREE.Quaternion(); der.getWorldQuaternion(q);
        const adelante = new THREE.Vector3(0, 0, -1).applyQuaternion(q); adelante.y = 0;
        let yaw = adelante.lengthSq() > 1e-6 ? Math.atan2(-adelante.x, -adelante.z) : yawCabeza();
        const giroMuneca = new THREE.Euler().setFromQuaternion(q, 'YXZ').z;   // roll de la muñeca
        yaw += giroMuneca * 1.8;
        if (Math.abs(x) > 0.5) yaw += -Math.sign(x) * Math.PI / 2;           // joystick a los lados: flecha 90°
        destino.yaw = yaw;
        marcador.rotation.y = yaw;
      }
      giroArmado = false;
    } else if (apuntando) {
      apuntando = false;
      if (destino && destino.valido) teletransportar(destino.punto.clone(), destino.yaw ?? null);
      destino = null;
    }
    if (pulsado(der, 4)) { if (discoCercano >= 0) abrir360(discoCercano); else siguientePunto(); }   // A: 360 si estás en un disco
    if (pulsado(der, 5)) alternarLuz();         // B
    if (pulsado(der, 3)) ciclarVistaTecnica();  // clic del joystick derecho: muebles / instalaciones (22 nov)
    if (izq && pulsado(izq, 5)) alternarSonido(); // Y (control izquierdo): silencio general (efectos y música), 19 nov
    if (izq) controlesSonidoVR(izq);              // X, grip, gatillo y clic del joystick izquierdos (sonido y música)
  } else {
    apuntando = false; destino = null;
  }
  arco.visible = apuntando;
  marcador.visible = apuntando && !!destino;
}

// Parábola desde el control derecho hasta la primera superficie
function calcularArco(c) {
  const o = new THREE.Vector3(); c.getWorldPosition(o);
  const q = new THREE.Quaternion(); c.getWorldQuaternion(q);
  // velocidad del arco: 8 m/s no libraba los barandales al subir de nivel (REV2 de David); configurable
  const v = new THREE.Vector3(0, 0, -1).applyQuaternion(q).multiplyScalar((CONFIG.movimiento.velocidad_arco ?? 11) * alcanceArco);
  const pos = arco.geometry.attributes.position;
  const p = o.clone(), sig = new THREE.Vector3(), seg = new THREE.Vector3();
  const paso = 0.03;
  let hit = null, n = 0;
  pos.setXYZ(n++, p.x, p.y, p.z);
  for (let i = 1; i < N_ARCO; i++) {
    sig.copy(p).addScaledVector(v, paso).addScaledVector(_gravedad, 0.5 * paso * paso);
    v.addScaledVector(_gravedad, paso);
    seg.subVectors(sig, p);
    const largo = seg.length();
    const h = lanzarRayo(p, seg, largo);
    if (h) { hit = h; pos.setXYZ(n++, h.point.x, h.point.y, h.point.z); break; }
    p.copy(sig);
    pos.setXYZ(n++, p.x, p.y, p.z);
  }
  for (let i = n; i < N_ARCO; i++) pos.setXYZ(i, p.x, p.y, p.z);
  pos.needsUpdate = true;
  arco.geometry.setDrawRange(0, n);
  if (!hit) return null;
  const valido = destinoValido(hit);
  marcador.position.copy(hit.point).y += 0.01;
  pintarMarcador(valido);
  arco.material.color.set(valido ? 0xc9b28a : 0xd0605a);
  return { punto: hit.point.clone(), valido };
}

// ----------------------------------------------------------------------------
// Controles de escritorio
// ----------------------------------------------------------------------------
const teclas = new Set();
window.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;   // 7 dic: escribir una nota no camina
  const k = e.key.toLowerCase();
  teclas.add(k);
  if (modo360) {
    if (k === 'arrowright') abrir360(indice360 + 1);
    if (k === 'arrowleft') abrir360(indice360 - 1);
    if (k === 'escape' && !SOLO_360) cerrar360();
    if (k.startsWith('arrow')) e.preventDefault();
    return;
  }
  if (teclaHerramientas(k)) return;   // Esc (soltar herramienta), Q / E (girar la pieza), etc.
  if (k === 'n') alternarLuz();
  if (k === 'p') copiarPuntoActual();
  if (/^[1-9]$/.test(k)) irAPunto(parseInt(k, 10) - 1);
  if (k.startsWith('arrow')) e.preventDefault();
});
window.addEventListener('keyup', (e) => teclas.delete(e.key.toLowerCase()));
window.addEventListener('blur', () => teclas.clear());

let arrastre = null;
const lienzo = renderer.domElement;
// Renders 360 como en Panoee (David, 16 nov 2026): la imagen sigue al dedo (arrastrar a la derecha mira a la izquierda),
// pellizcar o la rueda del mouse acercan y alejan (campo de visión de 30° a 90°).
const FOV_BASE = 70, FOV_MIN = 21, FOV_MAX = 117;   // 20 nov 2026 (David): zoom 30 % más amplio (antes 30–90°)
const dedos = new Map(); let pellizco = null;
function fijarFov(f) { camara.fov = THREE.MathUtils.clamp(f, FOV_MIN, FOV_MAX); camara.updateProjectionMatrix(); }
lienzo.addEventListener('pointerdown', (e) => {
  if (punteroHerramientas('down', e)) return;   // Mover: agarrar una pieza (13 dic 2026)
  dedos.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (dedos.size === 2 && modo360) {
    const [a, b] = [...dedos.values()];
    pellizco = { d0: Math.hypot(a.x - b.x, a.y - b.y) || 1, fov0: camara.fov };
    if (arrastre) arrastre.movio = true;
    return;
  }
  arrastre = { x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY, movio: false };
  lienzo.setPointerCapture(e.pointerId);
});
lienzo.addEventListener('pointermove', (e) => {
  if (punteroHerramientas('move', e)) return;
  if (dedos.has(e.pointerId)) dedos.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pellizco && dedos.size >= 2) {
    const [a, b] = [...dedos.values()];
    fijarFov(pellizco.fov0 * pellizco.d0 / (Math.hypot(a.x - b.x, a.y - b.y) || 1));
    return;
  }
  if (!arrastre) return;
  const dx = e.clientX - arrastre.x, dy = e.clientY - arrastre.y;
  arrastre.x = e.clientX; arrastre.y = e.clientY;
  if (Math.hypot(e.clientX - arrastre.x0, e.clientY - arrastre.y0) > (ES_MOVIL ? 12 : 5)) arrastre.movio = true;
  if (giroActivo) { giroGuinada -= dx * 0.005; return; }   // con giroscopio, el dedo solo gira a los lados
  if (modo360) {   // la imagen queda pegada al dedo, más fina con zoom
    const k = THREE.MathUtils.degToRad(camara.fov) / innerHeight;
    camara.rotation.y += dx * k;
    camara.rotation.x = THREE.MathUtils.clamp(camara.rotation.x + dy * k, -1.4, 1.4);
    return;
  }
  camara.rotation.y -= dx * 0.004;
  camara.rotation.x = THREE.MathUtils.clamp(camara.rotation.x - dy * 0.004, -1.4, 1.4);
});
['pointercancel', 'pointerleave'].forEach((ev) => lienzo.addEventListener(ev, (e) => { dedos.delete(e.pointerId); if (dedos.size < 2) pellizco = null; }));
lienzo.addEventListener('wheel', (e) => {
  if (!modo360) return;
  e.preventDefault();
  fijarFov(camara.fov * (1 + Math.sign(e.deltaY) * Math.min(Math.abs(e.deltaY), 120) * 0.0012));
}, { passive: false });
lienzo.addEventListener('pointerup', (e) => {
  if (punteroHerramientas('up', e)) { dedos.delete(e.pointerId); return; }
  if (pellizco) { if (dedos.size < 2) pellizco = null; arrastre = null; return; }
  const a = arrastre; arrastre = null;
  if (!a || a.movio || renderer.xr.isPresenting || modo360) return;
  // Clic sin arrastre: disco 360 o teletransporte al piso
  const ndc = new THREE.Vector2((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
  const rc = new THREE.Raycaster(); rc.setFromCamera(ndc, camara);
  if (clicHerramienta(rc.ray)) return;   // Medir / Marcar con el mouse (13 dic 2026)
  const iDisco = discoBajoRayo(rc.ray);
  if (iDisco >= 0) { abrir360(iDisco); return; }
  const iP = punto360BajoRayo(rc.ray);
  if (iP >= 0) { irAPunto360(iP); return; }
  let hit = lanzarRayo(rc.ray.origin, rc.ray.direction, 200);
  // 14 dic 2026 (Arquitecto DEC: «doble clic a la mesa y me pone encima del candil, no a la altura real»): si el clic cae en una
  // cubierta (mesa, barra, banca: superficie a más de 25 cm sobre el piso que tiene debajo), te deja en ESE punto pero de pie en el
  // piso, con los ojos a la altura real (la cubierta queda abajo de la vista).
  if (hit && Math.abs(hit.face.normal.y) > 0.9) {
    const yp = pisoDebajo(hit.point.x, hit.point.y - 0.03, hit.point.z, 3);
    if (yp != null && hit.point.y - yp > 0.25 && hit.point.y - yp < 1.6) {   // cubierta: mismo punto, de pie en el piso, ojos a la altura real
      const p = new THREE.Vector3(hit.point.x, yp, hit.point.z);
      marcador.position.copy(hit.point).y += 0.01; pintarMarcador(true); marcador.visible = true; setTimeout(() => { if (!apuntando) marcador.visible = false; }, 350);
      teletransportar(p); UI.aviso('De pie en ese punto, a tu altura real', 1600); return;
    }
  }
  if (destinoValido(hit)) {
    marcador.position.copy(hit.point).y += 0.01; pintarMarcador(true);
    marcador.visible = true; setTimeout(() => { if (!apuntando) marcador.visible = false; }, 350);
    teletransportar(hit.point.clone());
  } else UI.aviso('Haz clic en un lugar libre del piso', 1600);
});

function actualizarEscritorio(dt) {
  let ad = 0, lat = 0;
  if (teclas.has('w') || teclas.has('arrowup')) ad += 1;
  if (teclas.has('s') || teclas.has('arrowdown')) ad -= 1;
  if (teclas.has('d') || teclas.has('arrowright')) lat += 1;
  if (teclas.has('a') || teclas.has('arrowleft')) lat -= 1;
  if (!ad && !lat) return;
  const f = new THREE.Vector3(); camara.getWorldDirection(f); f.y = 0; f.normalize();
  const derecha = new THREE.Vector3(-f.z, 0, f.x);
  const desp = new THREE.Vector3().addScaledVector(f, ad).addScaledVector(derecha, lat);
  desp.normalize().multiplyScalar(CONFIG.movimiento.velocidad * dt);
  caminar(desp);
}

// ----------------------------------------------------------------------------
// Controles táctiles (celular): joystick en pantalla y giroscopio opcional
// ----------------------------------------------------------------------------
const stick = $('stick');
const perilla = stick ? stick.querySelector('div') : null;
const vecStick = { x: 0, y: 0 };
if (ES_MOVIL && stick) {
  stick.style.display = 'block';
  const RADIO = 46;
  let id = null, cx = 0, cy = 0;
  const mover = (e) => {
    let dx = e.clientX - cx, dy = e.clientY - cy;
    const d = Math.hypot(dx, dy);
    if (d > RADIO) { dx *= RADIO / d; dy *= RADIO / d; }
    perilla.style.transform = `translate(${dx}px, ${dy}px)`;
    const m = Math.min(1, d / RADIO);
    vecStick.x = m < 0.12 ? 0 : dx / RADIO;
    vecStick.y = m < 0.12 ? 0 : dy / RADIO;
  };
  stick.addEventListener('pointerdown', (e) => {
    e.preventDefault(); e.stopPropagation();
    const r = stick.getBoundingClientRect(); cx = r.left + r.width / 2; cy = r.top + r.height / 2;
    id = e.pointerId; stick.setPointerCapture(id); mover(e);
  });
  stick.addEventListener('pointermove', (e) => { if (e.pointerId === id) mover(e); });
  const soltar = (e) => { if (e.pointerId !== id) return; id = null; vecStick.x = vecStick.y = 0; perilla.style.transform = ''; };
  stick.addEventListener('pointerup', soltar);
  stick.addEventListener('pointercancel', soltar);
}
function actualizarTactil(dt) {
  if (!vecStick.x && !vecStick.y) return;
  if (MEDT.activo && !MEDT.caminar) return;   // Medir en celular: el joystick no camina por accidente (13 dic 2026)
  const f = new THREE.Vector3(); camara.getWorldDirection(f); f.y = 0; f.normalize();
  const derecha = new THREE.Vector3(-f.z, 0, f.x);
  const desp = new THREE.Vector3().addScaledVector(f, -vecStick.y).addScaledVector(derecha, vecStick.x);
  const m = Math.min(1, desp.length());
  if (!m) return;
  // En celular, 60 % más rápido al tope del joystick (David, 15 nov 2026)
  desp.normalize().multiplyScalar(CONFIG.movimiento.velocidad * (CONFIG.movimiento.factor_movil ?? 1.6) * m * dt);
  caminar(desp);
}

// Giroscopio: mirar moviendo el teléfono (en iPhone pide permiso con un toque)
let giroActivo = false, giroDatos = null, giroGuinada = 0;
const _zee = new THREE.Vector3(0, 0, 1), _euler = new THREE.Euler(), _q0 = new THREE.Quaternion(),
  _q1 = new THREE.Quaternion(-Math.sqrt(0.5), 0, 0, Math.sqrt(0.5)), _qY = new THREE.Quaternion();
function alOrientar(e) { giroDatos = e; }
async function alternarGiroscopio() {
  const btn = $('btnGiro');
  if (giroActivo) {
    giroActivo = false; window.removeEventListener('deviceorientation', alOrientar);
    const d = new THREE.Vector3(); camara.getWorldDirection(d);
    camara.rotation.set(0, Math.atan2(-d.x, -d.z), 0);
    btn.textContent = 'Mover con el celular'; return;
  }
  try {
    if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
      const r = await DeviceOrientationEvent.requestPermission();
      if (r !== 'granted') { UI.aviso('Sin permiso para usar el movimiento del celular', 2500); return; }
    }
  } catch { UI.aviso('Este celular no permite usar el movimiento', 2500); return; }
  window.addEventListener('deviceorientation', alOrientar);
  giroActivo = true; giroDatos = null;
  // que la vista no brinque: conserva hacia dónde se miraba
  giroGuinada = camara.rotation.y;
  btn.textContent = 'Mover con el dedo';
  setTimeout(() => { if (giroActivo && !giroDatos) UI.aviso('Este celular no envía el movimiento', 2500); }, 1500);
}
let giroBase = null;
function actualizarGiroscopio() {
  if (!giroActivo || !giroDatos || giroDatos.alpha == null) return;
  const D = THREE.MathUtils.DEG2RAD;
  const orient = (screen.orientation?.angle ?? window.orientation ?? 0) * D;
  _euler.set(giroDatos.beta * D, giroDatos.alpha * D, -giroDatos.gamma * D, 'YXZ');
  const q = new THREE.Quaternion().setFromEuler(_euler);
  q.multiply(_q1);
  q.multiply(_q0.setFromAxisAngle(_zee, -orient));
  if (giroBase === null) {   // la primera lectura define el «frente»
    const e = new THREE.Euler().setFromQuaternion(q, 'YXZ');
    giroBase = e.y;
  }
  _qY.setFromAxisAngle(new THREE.Vector3(0, 1, 0), giroGuinada - giroBase);
  camara.quaternion.copy(_qY.multiply(q));
}

// ----------------------------------------------------------------------------
// Puntos del recorrido
// ----------------------------------------------------------------------------
function irAPunto(i) {
  const puntos = CONFIG.puntos || [];
  if (!puntos.length || i < 0 || i >= puntos.length) return;
  indicePunto = i;
  const p = puntos[i];
  if (p.nombre) mostrarRotulo(p.nombre, p.nivel || '');
  const pos = new THREE.Vector3().fromArray(p.pos);
  const mirar = p.mirar ? new THREE.Vector3().fromArray(p.mirar) : null;
  fundido(() => {
    colocarUsuario(pos, pisoParaPunto(pos), mirar);
    if (giroActivo) { giroGuinada = camara.rotation.y; giroBase = null; }   // el giroscopio respeta hacia dónde mira el punto
    mostrarLetrero(p.nombre || `Punto ${i + 1}`);
  }, 0.18);
}
// Tecla P (escritorio): imprime y copia el punto actual en formato escena.json
function copiarPuntoActual() {
  const c = posCabeza().clone();
  const d = new THREE.Vector3(); camara.getWorldDirection(d);
  const r = (n) => Math.round(n * 100) / 100;
  const texto = JSON.stringify({ nombre: 'Nuevo punto', pos: [r(c.x), r(pisoY), r(c.z)], mirar: [r(c.x + d.x * 3), r(c.y + d.y * 3), r(c.z + d.z * 3)] });
  console.log('[punto]', texto);
  navigator.clipboard?.writeText(texto).then(() => UI.aviso('Punto copiado al portapapeles', 1600), () => UI.aviso('Punto impreso en la consola', 1600));
}

function siguientePunto() {
  const n = (CONFIG.puntos || []).length;
  if (n) irAPunto((indicePunto + 1) % n);
}

// ----------------------------------------------------------------------------
// Iluminación
// ----------------------------------------------------------------------------
const PRESETS = {
  dia: { fondo: 0xbfd3e6, cielo: 0xe8f1ff, suelo: 0x8d8170, hemi: 1.1, sol: 2.6, colorSol: 0xfff3e0, entorno: 0.35 },
  noche: { fondo: 0x0d1220, cielo: 0x3a4a6a, suelo: 0x1a1a1f, hemi: 0.25, sol: 0.25, colorSol: 0x9fb4ff, entorno: 0.08 }
};

function prepararLuces() {
  const il = CONFIG.iluminacion;
  renderer.toneMapping = il.tonemapping === 'ninguno' ? THREE.NoToneMapping : (il.tonemapping === 'agx' ? THREE.AgXToneMapping : (il.tonemapping === 'neutral' ? THREE.NeutralToneMapping : THREE.ACESFilmicToneMapping));   // 'agx' = como los 360 (5 dic 2026); 'neutral' = Khronos PBR Neutral, el de los 360 del Motor DEC (12 dic 2026)
  renderer.toneMappingExposure = (il.exposicion ?? 1) * Math.pow(2, ILU?.exposicion || 0);   // + revelado del Arquitecto (Iluminación)
  luces.hemi = new THREE.HemisphereLight(0xffffff, 0x888888, 1);
  luces.sol = new THREE.DirectionalLight(0xffffff, 1);
  luces.sol.position.set(12, 20, 8);
  luces.sol.castShadow = false;
  // escena.json "iluminacion": {"ambiente": 0} — 27 dic (Zibatá): sobre un mapa ya revelado, el 0.08 levanta los negros (neblina)
  luces.ambiente = new THREE.AmbientLight(0xffffff, il.ambiente ?? 0.08);
  if (il.modo === 'horneada') {
    // Solo un ambiente mínimo: la luz viene del lightmap. Las mallas sin lightmap
    // reciben un entorno (envMap) propio como iluminación "de tiempo real".
    escena.add(luces.ambiente);
  } else {
    escena.add(luces.hemi, luces.sol);
    escena.environment = texEntorno;
  }
  cargarPanorama();
}

// Fondo panorámico opcional (escena.json: "panorama": "fondo.jpg", imagen equirectangular).
// Se usa de día; de noche queda el color liso. Ej.: el 360 real del terreno con el acueducto.
let texPanorama = null;
function fondoDe(modo) {
  if (modo === 'dia') return texPanorama || cieloAzul() || new THREE.Color(PRESETS.dia.fondo);
  return new THREE.Color(PRESETS[modo].fondo);
}
// Cielo azul (14 dic 2026, Arquitecto DEC: «el cielo debe verse azul… un azul cielo»): antes era un color liso pálido que la Ambientación
// (más cálida y menos saturada) volvía gris. Es un degradado, más azul arriba y claro en el horizonte; descuenta la temperatura, el tinte
// y la saturación del revelado para que siga azul. escena.json → "cielo": {"cenit": "#4a94dd", "horizonte": "#aed6f6"} o false.
// Cielo con nubes (15 dic 2026, Arquitecto DEC: «como si fuera un HDRI atrás, un cielo hermoso»): "cielo": {"imagen": "cielo.jpg"}, foto equirectangular
// ya revelada. Lleva la misma compensación del revelado, así que sus azules no cambian con la Ambientación; mientras carga se ve el degradado.
const CIELO = { tex: null, clave: '', img: null, espera: 0 };
function cieloAzul() {
  if (CONFIG.cielo === false) return null;
  const k = ES_VISOR_VR || typeof ILU === 'undefined' ? {} : ILU, t = (k.temperatura || 0) * 0.12, ti = (k.tinte || 0) * 0.08, sat = Math.max(0.5, 1 + (k.saturacion || 0));
  const cen = CONFIG.cielo?.cenit || '#4a94dd', hor = CONFIG.cielo?.horizonte || '#aed6f6', clave = [cen, hor, t.toFixed(3), ti.toFixed(3), sat.toFixed(2), CIELO.img ? 'img' : ''].join();
  if (CIELO.tex && CIELO.clave === clave) return CIELO.tex;
  if (CIELO.img && CIELO.tex && CIELO.clave.endsWith('img') && !CIELO.ya) { clearTimeout(CIELO.espera); CIELO.espera = setTimeout(() => { CIELO.ya = true; try { cieloAzul(); } finally { CIELO.ya = false; } }, 250); return CIELO.tex; }   // al mover una barra solo se recalcula al soltar
  const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)), gan = [1 + t, 1 - ti, 1 - t];
  const previo = (c) => { const l = 0.213 * c[0] + 0.715 * c[1] + 0.072 * c[2]; return c.map((v, i) => Math.min(255, Math.max(0, (l + (v - l) / sat) / gan[i]))); };
  const A = rgb(cen), B = rgb(hor), H = 1024, cv = document.createElement('canvas'); cv.width = 2048; cv.height = H; let x = cv.getContext('2d');
  for (let y = 0; y < H; y++) {   // y 0 = cenit, H/2 = horizonte
    const e = Math.max(0, 1 - y / (H / 2)), f = 1 - Math.pow(1 - e, 3), c = previo(A.map((a, i) => B[i] + (a - B[i]) * f));
    x.fillStyle = `rgb(${c.map(Math.round).join()})`; x.fillRect(0, y, 2048, 1);
  }
  if (CIELO.img) {
    cv.width = CIELO.img.width; cv.height = CIELO.img.height; x = cv.getContext('2d', { willReadFrequently: true }); x.drawImage(CIELO.img, 0, 0);
    if (t || ti || sat !== 1) {
      const h2 = Math.ceil(cv.height * 0.64), d = x.getImageData(0, 0, cv.width, h2), q = d.data, s1 = 1 / sat;
      for (let i = 0; i < q.length; i += 4) { const l = 0.213 * q[i] + 0.715 * q[i + 1] + 0.072 * q[i + 2]; q[i] = (l + (q[i] - l) * s1) / gan[0]; q[i + 1] = (l + (q[i + 1] - l) * s1) / gan[1]; q[i + 2] = (l + (q[i + 2] - l) * s1) / gan[2]; }
      x.putImageData(d, 0, 0);
    }
  }
  const tx = new THREE.CanvasTexture(cv); tx.mapping = THREE.EquirectangularReflectionMapping; tx.colorSpace = THREE.SRGBColorSpace; tx.generateMipmaps = false; tx.minFilter = THREE.LinearFilter;
  const vieja = CIELO.tex; CIELO.tex = tx; CIELO.clave = clave;
  if (vieja) { if (escena.background === vieja) escena.background = tx; vieja.dispose(); }
  return tx;
}
function cargarPanorama() {
  if (CONFIG.cielo?.imagen) new THREE.ImageLoader().load(new URL(CONFIG.cielo.imagen, URL_BASE).href, (im) => { CIELO.img = im; const c = cieloAzul(); if (modoLuz === 'dia' && !texPanorama) escena.background = c; }, undefined, () => console.warn('[cielo] no se pudo cargar', CONFIG.cielo.imagen));
  if (!CONFIG.panorama) return;
  new THREE.TextureLoader().load(new URL(CONFIG.panorama, URL_BASE).href, (t) => {
    t.mapping = THREE.EquirectangularReflectionMapping; t.colorSpace = THREE.SRGBColorSpace;
    texPanorama = t;
    if (modoLuz === 'dia') escena.background = t;
  }, undefined, () => console.warn('[panorama] no se pudo cargar', CONFIG.panorama));
}

function aplicarPresetTiempoReal(modo) {
  const p = PRESETS[modo];
  escena.background = fondoDe(modo);
  luces.hemi.color.set(p.cielo); luces.hemi.groundColor.set(p.suelo); luces.hemi.intensity = p.hemi;
  luces.sol.color.set(p.colorSol); luces.sol.intensity = p.sol;
  escena.environmentIntensity = p.entorno;
}

function cargarTextura(url, cargador) {
  return new Promise((ok) => {
    cargador.load(url, (t) => ok(t), undefined, () => { console.warn('[lightmap] no se pudo cargar', url); ok(null); });
  });
}

// Carga un juego de lightmaps ('dia' o 'noche'); devuelve Map normalizado → textura
async function cargarJuegoLM(juego, alAvanzar) {
  const mapa = CONFIG.iluminacion.lightmaps?.[juego] || {};
  // 8 dic 2026 (liga solo-VR): lightmaps en KTX2/UASTC → en el Quest ocupan ~4× menos memoria que el JPG (que se descomprime a RGBA)
  const cargadorJPG = new THREE.TextureLoader();
  cargarJuegoLM.ktx2 ||= new KTX2Loader().setTranscoderPath('https://cdn.jsdelivr.net/npm/three@0.170.0/examples/jsm/libs/basis/').detectSupport(renderer);
  const cargador = { load: (url, ok, prog, mal) => {
    // Carga progresiva (13 dic 2026): el KTX2 se baja por bajarBytes (Cache Storage: la segunda vez abre al instante)
    if (PROG.activo && /\.ktx2(\?|$)/i.test(url)) { ktx2DeBytes(url).then(ok, mal); return; }
    (/\.ktx2(\?|$)/i.test(url) ? cargarJuegoLM.ktx2 : cargadorJPG).load(url, ok, prog, mal);
  } };
  const anis = Math.min(4, renderer.capabilities.getMaxAnisotropy());
  const porUrl = new Map();
  const entradas = Object.entries(mapa);
  let hechas = 0;
  for (const [, ruta] of entradas) {
    if (porUrl.has(ruta)) continue;
    porUrl.set(ruta, cargarTextura(new URL(ruta, URL_BASE).href, cargador).then((t) => {
      hechas++; alAvanzar?.(hechas / entradas.length);
      if (t) {
        t.channel = 1;                                  // TEXCOORD_1 (segunda capa UV)
        t.flipY = false;                                // misma convención de UV que glTF
        t.colorSpace = CONFIG.iluminacion.lightmap_srgb ? THREE.SRGBColorSpace : THREE.LinearSRGBColorSpace;
        t.anisotropy = anis;
        t.needsUpdate = true;
      }
      return t;
    }));
  }
  const destino = texturasLM[juego];
  for (const [nombre, ruta] of entradas) destino.set(normalizar(nombre), await porUrl.get(ruta));
  return destino;
}

// Registra qué clave (objeto o material) le toca a cada malla
// 14 dic 2026 (Arquitecto DEC): «¿qué son esas bolitas blancas arriba de las velas?» → son las esferas que alumbran el horneado
// (vela_luz): su luz ya quedó en el lightmap, en el visor se ocultan. «Los spots deben ir unos 4 mm abajo del plafón para que se vea
// el lente emisivo» → los discos DEC_spot_emisor horneados quedaban 5 mm adentro del plafón; se bajan 9 mm (lente 4 mm abajo).
function ajustarEmisoresDEC(raiz) {
  const RE_ESFERA = /vela_luz/i, RE_LENTE = /^DEC_spot_emisor/i; let oc = 0, ba = 0; const w = new THREE.Vector3();
  raiz.traverse((o) => {
    if (!o.isMesh) return; const ns = materialesDe(o).map((m) => m?.name || '');
    if (ns.length && ns.every((n) => RE_ESFERA.test(n))) { o.visible = false; oc++; return; }
    if (ns.length && ns.every((n) => RE_LENTE.test(n)) && !o.userData.bajadoDEC) {
      o.getWorldPosition(w); w.y -= 0.009; o.position.copy(o.parent ? o.parent.worldToLocal(w.clone()) : w); o.updateMatrixWorld(true); o.userData.bajadoDEC = true; ba++;
    }
  });
  if (DEBUG) console.log(`[emisores] ${oc} esferas de vela ocultas · ${ba} lentes de spot bajados 9 mm`);
}
function registrarMallasLuz(raiz) {
  const claves = new Set();
  for (const juego of ['dia', 'noche']) for (const k of Object.keys(CONFIG.iluminacion.lightmaps?.[juego] || {})) claves.add(normalizar(k));
  raiz.traverse((o) => {
    if (!o.isMesh) return;
    let clave = null, porObjeto = false;
    // 28 dic (Zibatá, puerta con el dibujo de otro baño): GLTFLoader llama «LUZ_bano_pa_2» a la 2.ª pieza de LUZ_bano_pa, igual que la zona bano_pa_2
    const grupo = normalizar(o.parent?.name), suya = claves.has(grupo) && new RegExp(`^${grupo}_\\d+$`).test(normalizar(o.name));
    for (const n of suya ? [grupo] : nombresConPadres(o, raiz)) { const k = normalizar(n); if (claves.has(k)) { clave = k; porObjeto = true; break; } }
    if (!clave) for (const m of materialesDe(o)) { const k = normalizar(m?.name); if (claves.has(k)) { clave = k; break; } }
    const tieneUV1 = !!o.geometry.attributes.uv1;
    if (clave && !tieneUV1) console.warn(`[lightmap] "${o.name}" tiene lightmap ("${clave}") pero no tiene segunda capa UV (TEXCOORD_1): usa luz de tiempo real.`);
    // Al asignar por objeto, el material se clona para no contagiar a otros objetos que lo comparten
    if (clave && tieneUV1 && porObjeto) o.material = Array.isArray(o.material) ? o.material.map((m) => m.clone()) : o.material.clone();
    mallasLuz.push({ malla: o, clave: tieneUV1 ? clave : null });
  });
}

// Relieve sobre lightmap (Mallorca 5 dic 2026, galarza plana): el lightmap se multiplica por cuánto la normal del mapa de
// normales gira hacia una luz fija (arriba y de lado), comparada con la normal lisa de la cara. Sin luces extra en la escena.
function relieveLightmap(m, k, tinte) {
  m.userData.relieveDEC = true;
  const prev = m.onBeforeCompile;
  const t = tinte || [1, 1, 1];
  m.onBeforeCompile = (sh, r) => {
    if (prev) prev(sh, r);
    sh.uniforms.uRelieveDEC = { value: k };
    sh.uniforms.uTinteDEC = { value: new THREE.Vector3(t[0], t[1], t[2]) };
    sh.fragmentShader = 'uniform float uRelieveDEC; uniform vec3 uTinteDEC;' + String.fromCharCode(10) + sh.fragmentShader.replace('#include <lights_fragment_maps>',
      THREE.ShaderChunk.lights_fragment_maps.replace('vec3 lightMapIrradiance = lightMapTexel.rgb * lightMapIntensity;',
        `vec3 Lrel = normalize( ( viewMatrix * vec4( 0.45, 0.8, 0.4, 0.0 ) ).xyz );
        float fRel = clamp( 1.0 + uRelieveDEC * ( dot( normal, Lrel ) - dot( nonPerturbedNormal, Lrel ) ), 0.35, 1.8 );
        vec3 lightMapIrradiance = lightMapTexel.rgb * lightMapIntensity * fRel * uTinteDEC;`));
  };
  m.customProgramCacheKey = () => 'relieveDEC' + (k > 0 ? 'r' : '') + (SIN_AZUL.has(m) ? '|sinAzul' : '');
  m.needsUpdate = true;
}

// ---- Reflejos por cuarto (14 dic 2026, meta del Arquitecto DEC: superar en calidad visual al demo de Shapespark sin pesar más) ----
// Al cargar, una cámara cúbica captura la escena YA horneada desde el centro de cada zona (a 1.40 m del piso) y ese reflejo va a los
// materiales brillantes de esa zona: el mármol y la madera barnizada reflejan SU cuarto, no un cielo genérico. Se calcula en el
// aparato (0 MB de descarga). Con lightmap solo se suma el reflejo especular: la luz difusa del entorno se apaga en el shader, así
// la luz horneada no se lava. escena.json → "reflejos_por_cuarto": {"activo": true, "rugosidad_max": 0.45, "intensidad": 0.7, "res": 256}
const SONDAS = { hechas: false, porZona: new Map() };
// 15 dic 2026: primero se capturan los reflejos y DESPUÉS se ponen los materiales del Arquitecto. Antes dependía de qué bajaba primero y la
// misma casa cargaba una vez con la TV y la cubierta en gris claro y otra en negro. Con tope, por si un recorrido no captura reflejos.
SONDAS.lista = new Promise((ok) => { SONDAS.avisar = ok; });
function esperarSondas() {
  if (CONFIG.iluminacion?.modo !== 'horneada' || CONFIG.reflejos_por_cuarto?.activo === false) return Promise.resolve();
  return Promise.race([SONDAS.lista, new Promise((ok) => setTimeout(ok, 12000))]);
}
// Regla del Arquitecto DEC (14 dic 2026): todo muro liso de un solo color, sin textura de piezas (pintura, yeso, aplanado, tablaroca),
// va con seamless al 100 %. Se aplica al cargar a los que traen mapa, y es el valor por defecto de la barra para esos materiales.
const RE_MURO_LISO = /pintura|yeso|aplanado|tablaroca|enlucido|estuco/i;
// ---- Ajustes de escena (14 dic 2026, Arquitecto DEC):
// 1) Domos (losa CUB de vidrio satinado): se ven como vidrio lechoso iluminado por el cielo, nunca negros.
// 2) Un mismo acabado de pintura = un mismo color: Archicad exporta variantes por elemento («Pintura- Blanco Satinado__GUID») con
//    tonos distintos y dos muros que se tocan se veían de dos colores. Toda la familia toma el color más repetido de la familia.
// ---- Borrar manchas (14 dic 2026, Arquitecto DEC: «un botón que borre manchas en los muros… como si fuera una mascarilla»).
// Pincel sobre la luz horneada: al pasar sobre un muro, plafón o piso suaviza su mapa de luz en ese punto (desenfoque con borde
// difuminado), sin volver a hornear. Cada trazo se guarda en este navegador y se repite al abrir; «Descargar mapas corregidos»
// baja los JPG para empaquetar el horneado final con las manchas ya borradas. Solo PC y solo con mapas JPG.
const MANCHAS = { activo: false, radio: 0.25, fuerza: 0.7, trazos: null, trazo: 0 };
function mallasConLuz() { return mallasLuz.filter((x) => x.clave && x.malla.visible); }
function lienzoLM(t) {
  if (!t || t.isCompressedTexture || !t.image) return null;
  if (t.userData.lienzoDEC) return t.userData.lienzoDEC;
  const img = t.image; if (!img.width) return null;
  const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
  const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(img, 0, 0);
  t.userData.origDEC = img; t.image = c; t.needsUpdate = true;
  return (t.userData.lienzoDEC = { c, x });
}
// v2 (14 dic 2026, «el borrador me mancha en vez de ajustarme a blancos»): ya no desenfoca (eso arrastraba la mancha y la luz de
// otras caras del atlas). Ahora: 1) máscara con solo las caras de la misma superficie (coplanares, cerca del punto); 2) toma el tono
// limpio de esa superficie (percentil 80 de luminancia, sin las partes oscuras); 3) lo aplica con borde difuminado. Cada pasada
// empareja hacia el blanco limpio del muro.
function pincelLM(t, obj, punto, normal, radioM, f) {
  const L = lienzoLM(t); if (!L) return false;
  const W = L.c.width, H = L.c.height, g = obj.geometry, P = g.attributes.position, U = g.attributes.uv1; if (!U) return false;
  const idx = g.index, nTri = (idx ? idx.count : P.count) / 3, mw = obj.matrixWorld;
  const A = new THREE.Vector3(), B = new THREE.Vector3(), C = new THREE.Vector3(), N = new THREE.Vector3(), Cen = new THREE.Vector3();
  const tris = []; let cU = 0, cV = 0, pxm = 0, minX = 1e9, minY = 1e9, maxX = -1e9, maxY = -1e9;
  for (let k = 0; k < nTri; k++) {
    const a = idx ? idx.getX(3 * k) : 3 * k, b = idx ? idx.getX(3 * k + 1) : 3 * k + 1, c = idx ? idx.getX(3 * k + 2) : 3 * k + 2;
    A.fromBufferAttribute(P, a).applyMatrix4(mw); B.fromBufferAttribute(P, b).applyMatrix4(mw); C.fromBufferAttribute(P, c).applyMatrix4(mw);
    Cen.copy(A).add(B).add(C).multiplyScalar(1 / 3);
    const rad = Math.max(A.distanceTo(Cen), B.distanceTo(Cen), C.distanceTo(Cen));
    if (Cen.distanceTo(punto) > radioM + rad) continue;
    N.subVectors(B, A).cross(C.clone().sub(A)); const area = N.length(); if (area < 1e-9) continue; N.divideScalar(area);
    if (Math.abs(N.dot(normal)) < 0.95 || Math.abs(normal.dot(Cen.clone().sub(punto))) > 0.02) continue;   // misma superficie
    const ua = [U.getX(a) * W, U.getY(a) * H], ub = [U.getX(b) * W, U.getY(b) * H], uc = [U.getX(c) * W, U.getY(c) * H];
    tris.push([ua, ub, uc]); const auv = Math.abs((ub[0] - ua[0]) * (uc[1] - ua[1]) - (uc[0] - ua[0]) * (ub[1] - ua[1])) / 2;
    pxm = Math.max(pxm, Math.sqrt(auv / (area / 2)));
    for (const q of [ua, ub, uc]) { minX = Math.min(minX, q[0]); minY = Math.min(minY, q[1]); maxX = Math.max(maxX, q[0]); maxY = Math.max(maxY, q[1]); }
  }
  if (!tris.length || !pxm) return false;
  // centro del pincel en px: el UV del punto tocado (lo trae el trazo)
  const cx = punto.uvx * W, cy = punto.uvy * H, r = Math.max(2, radioM * pxm);
  const x0 = Math.max(0, Math.floor(Math.max(minX, cx - r)) - 1), y0 = Math.max(0, Math.floor(Math.max(minY, cy - r)) - 1);
  const x1 = Math.min(W, Math.ceil(Math.min(maxX, cx + r)) + 1), y1 = Math.min(H, Math.ceil(Math.min(maxY, cy + r)) + 1);
  const w = x1 - x0, h = y1 - y0; if (w < 1 || h < 1) return false;
  const mk = document.createElement('canvas'); mk.width = w; mk.height = h; const mx = mk.getContext('2d');
  mx.fillStyle = '#fff'; mx.beginPath(); for (const [p1, p2, p3] of tris) { mx.moveTo(p1[0] - x0, p1[1] - y0); mx.lineTo(p2[0] - x0, p2[1] - y0); mx.lineTo(p3[0] - x0, p3[1] - y0); mx.closePath(); } mx.fill();
  const md = mx.getImageData(0, 0, w, h).data, src = L.x.getImageData(x0, y0, w, h), sd = src.data;
  const lum = []; for (let i = 0; i < md.length; i += 4) if (md[i] > 128) lum.push([0.299 * sd[i] + 0.587 * sd[i + 1] + 0.114 * sd[i + 2], i]);
  if (lum.length < 3) return false;
  lum.sort((p, q) => p[0] - q[0]); const ref = lum[Math.floor(lum.length * 0.8)][1];
  const R = sd[ref], G = sd[ref + 1], Bc = sd[ref + 2];
  for (let yy = 0; yy < h; yy++) for (let xx = 0; xx < w; xx++) {
    const i = (yy * w + xx) * 4; if (md[i] < 128) continue;
    const d = Math.hypot(x0 + xx + 0.5 - cx, y0 + yy + 0.5 - cy) / r; if (d >= 1) continue;
    const a = f * (d < 0.5 ? 1 : 1 - (d - 0.5) / 0.5);
    sd[i] += (R - sd[i]) * a; sd[i + 1] += (G - sd[i + 1]) * a; sd[i + 2] += (Bc - sd[i + 2]) * a;
  }
  L.x.putImageData(src, x0, y0); t.needsUpdate = true; return true;
}
function objetoPorNombre(n) { let r = null; escena.traverse((o) => { if (!r && o.isMesh && o.name === n) r = o; }); return r; }
function aplicarTrazo(t, z) {
  const obj = objetoPorNombre(z.o); if (!obj) return false;
  const p = new THREE.Vector3(...z.p); p.uvx = z.u; p.uvy = z.v;
  return pincelLM(t, obj, p, new THREE.Vector3(...z.n), z.rm, z.f);
}
// ---- Borrador de manchas automático (14 dic 2026, Arquitecto DEC: «con el pincel tengo que pintar todo; ponle un botón»).
// Un clic limpia todos los muros, plafones y superficies lisas (pintura, yeso, tablaroca y colores sin textura): agrupa cada cara
// plana conectada, ajusta a su luz una superficie suave (cuadrática en el mapa) y sube lo que queda por DEBAJO de ella. Las manchas
// oscuras desaparecen y se conservan lo más brillante: abanicos de spots, LED y entradas de luz.
const RE_LISO_AUTO = /pintura|yeso|aplanado|tablaroca|enlucido|estuco|plafon|plafón|titanio|blanco|gris claro/i;
function resolver6(A, b) {   // eliminación gaussiana 6×6
  const n = 6, M = A.map((f, i) => [...f, b[i]]);
  for (let c = 0; c < n; c++) { let pv = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[pv][c])) pv = r; [M[c], M[pv]] = [M[pv], M[c]];
    if (Math.abs(M[c][c]) < 1e-12) return null; for (let r = 0; r < n; r++) if (r !== c) { const k = M[r][c] / M[c][c]; for (let j = c; j <= n; j++) M[r][j] -= k * M[c][j]; } }
  return M.map((f, i) => f[n] / f[i]);
}
// v2 (14 dic 2026, «que quite las manchas en los vértices, pero no las sombras del ray tracing»): ya no aplana la cara.
// Separa la luz en base suave (desenfoque solo dentro de la misma cara) + detalle. El detalle de poca amplitud (el moteado del
// horneado) se borra; el de mucha amplitud (sombras reales, abanicos de spots) se conserva. En la orilla de la cara (juntas y
// vértices), lo que sale más oscuro que su interior se iguala al interior.
const LZA = {};
function lienzosAuto(W2, H2) {   // tres lienzos reutilizados (crear uno por cara era lo que tardaba)
  if (!LZA.mk || LZA.mk.width < W2 || LZA.mk.height < H2) {
    const w = Math.max(W2, LZA.mk?.width || 0, 256), h = Math.max(H2, LZA.mk?.height || 0, 256);
    for (const k of ['mk', 'c1', 'c2']) { LZA[k] = document.createElement('canvas'); LZA[k].width = w; LZA[k].height = h; }
    LZA.mx = LZA.mk.getContext('2d', { willReadFrequently: true }); LZA.x1c = LZA.c1.getContext('2d'); LZA.x2c = LZA.c2.getContext('2d', { willReadFrequently: true });
  }
  for (const k of ['mx', 'x1c', 'x2c']) LZA[k].clearRect(0, 0, W2, H2);
  return LZA;
}
function limpiarParche(L, tris, f) {
  let minX = 1e9, minY = 1e9, maxX = -1e9, maxY = -1e9;
  for (const t of tris) for (const q of t) { minX = Math.min(minX, q[0]); minY = Math.min(minY, q[1]); maxX = Math.max(maxX, q[0]); maxY = Math.max(maxY, q[1]); }
  const R = Math.round(6 + f * 8), pad = R * 2;
  const x0 = Math.max(0, Math.floor(minX) - 1), y0 = Math.max(0, Math.floor(minY) - 1), x1 = Math.min(L.c.width, Math.ceil(maxX) + 1), y1 = Math.min(L.c.height, Math.ceil(maxY) + 1);
  const w = x1 - x0, h = y1 - y0; if (w < 8 || h < 8 || w * h > 2.6e7) return 0;
  const W2 = w + 2 * pad, H2 = h + 2 * pad;
  const { mk, mx, c1, x1c, c2, x2c } = lienzosAuto(W2, H2); mx.fillStyle = '#fff'; mx.beginPath();
  for (const [a, b, c] of tris) { mx.moveTo(a[0] - x0 + pad, a[1] - y0 + pad); mx.lineTo(b[0] - x0 + pad, b[1] - y0 + pad); mx.lineTo(c[0] - x0 + pad, c[1] - y0 + pad); mx.closePath(); } mx.fill();
  const md = mx.getImageData(pad, pad, w, h).data;
  // imagen enmascarada (alfa 0 fuera de la cara) → desenfoque: getImageData des-premultiplica = convolución normalizada
  x1c.globalCompositeOperation = 'source-over'; x1c.drawImage(L.c, x0, y0, w, h, pad, pad, w, h); x1c.globalCompositeOperation = 'destination-in'; x1c.drawImage(mk, 0, 0, W2, H2, 0, 0, W2, H2); x1c.globalCompositeOperation = 'source-over';
  x2c.filter = `blur(${R}px)`; x2c.drawImage(c1, 0, 0, W2, H2, 0, 0, W2, H2); x2c.filter = 'none';
  const bd = x2c.getImageData(pad, pad, w, h).data, img = L.x.getImageData(x0, y0, w, h), d = img.data; let n = 0;
  for (let i = 0; i < d.length; i += 4) {
    if (md[i] < 128 || bd[i + 3] < 8) continue;
    const lo = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2], lb = 0.299 * bd[i] + 0.587 * bd[i + 1] + 0.114 * bd[i + 2], df = lo - lb;
    const orilla = bd[i + 3] < 200;                       // junta / vértice de la cara
    let k;
    if (orilla && df < 0) k = Math.min(1, 0.5 + f);       // raya oscura en la junta: al tono del interior
    else { const t = (0.03 + 0.08 * f) * Math.max(lb, 20), a = Math.abs(df); k = a < t ? 1 : a < 2 * t ? (2 * t - a) / t : 0; k *= Math.min(1, 0.4 + f); }
    if (k <= 0) continue;
    d[i] += (bd[i] - d[i]) * k; d[i + 1] += (bd[i + 1] - d[i + 1]) * k; d[i + 2] += (bd[i + 2] - d[i + 2]) * k; n++;
  }
  L.x.putImageData(img, x0, y0); return n;
}
// 14 dic 2026 (Arquitecto DEC: «le di corregir manchas de pisos y no se corrige»): el cálculo pesado va en un Worker aparte
// (OffscreenCanvas), así la vista no se congela; el hilo principal solo copia el recorte del mapa de ida y vuelta.
const CODIGO_WORKER_MANCHAS = `onmessage = (e) => {
  const { id, w, h, pad, R, f, tris, buf } = e.data, d = new Uint8ClampedArray(buf), W2 = w + 2 * pad, H2 = h + 2 * pad;
  const mk = new OffscreenCanvas(W2, H2), mx = mk.getContext('2d', { willReadFrequently: true });
  mx.fillStyle = '#fff'; mx.beginPath();
  for (let j = 0; j < tris.length; j += 6) { mx.moveTo(tris[j], tris[j + 1]); mx.lineTo(tris[j + 2], tris[j + 3]); mx.lineTo(tris[j + 4], tris[j + 5]); mx.closePath(); } mx.fill();
  const md = mx.getImageData(pad, pad, w, h).data;
  const c1 = new OffscreenCanvas(W2, H2), x1 = c1.getContext('2d'); x1.putImageData(new ImageData(new Uint8ClampedArray(d), w, h), pad, pad);
  x1.globalCompositeOperation = 'destination-in'; x1.drawImage(mk, 0, 0);
  const c2 = new OffscreenCanvas(W2, H2), x2 = c2.getContext('2d', { willReadFrequently: true }); x2.filter = 'blur(' + R + 'px)'; x2.drawImage(c1, 0, 0);
  const bd = x2.getImageData(pad, pad, w, h).data; let n = 0;
  for (let i = 0; i < d.length; i += 4) {
    if (md[i] < 128 || bd[i + 3] < 8) continue;
    const lo = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2], lb = 0.299 * bd[i] + 0.587 * bd[i + 1] + 0.114 * bd[i + 2], df = lo - lb;
    let k;
    if (bd[i + 3] < 200 && df < 0) k = Math.min(1, 0.5 + f);
    else { const t = (0.03 + 0.08 * f) * Math.max(lb, 20), a = Math.abs(df); k = a < t ? 1 : a < 2 * t ? (2 * t - a) / t : 0; k *= Math.min(1, 0.4 + f); }
    if (k <= 0) continue;
    d[i] += (bd[i] - d[i]) * k; d[i + 1] += (bd[i + 1] - d[i + 1]) * k; d[i + 2] += (bd[i + 2] - d[i + 2]) * k; n++;
  }
  postMessage({ id, buf: d.buffer, n }, [d.buffer]);
};`;
const WMAN = { w: null, id: 0, esperando: new Map() };
function workerManchas() {
  if (WMAN.w) return WMAN.w;
  WMAN.w = new Worker(URL.createObjectURL(new Blob([CODIGO_WORKER_MANCHAS], { type: 'text/javascript' })));
  WMAN.w.onmessage = (e) => { const r = WMAN.esperando.get(e.data.id); if (r) { WMAN.esperando.delete(e.data.id); r(e.data); } };
  return WMAN.w;
}
async function limpiarParcheW(L, tris, f) {
  let minX = 1e9, minY = 1e9, maxX = -1e9, maxY = -1e9;
  for (const t of tris) for (const q of t) { minX = Math.min(minX, q[0]); minY = Math.min(minY, q[1]); maxX = Math.max(maxX, q[0]); maxY = Math.max(maxY, q[1]); }
  const R = Math.round(6 + f * 8), pad = R * 2;
  const x0 = Math.max(0, Math.floor(minX) - 1), y0 = Math.max(0, Math.floor(minY) - 1), x1 = Math.min(L.c.width, Math.ceil(maxX) + 1), y1 = Math.min(L.c.height, Math.ceil(maxY) + 1);
  const w = x1 - x0, h = y1 - y0; if (w < 8 || h < 8 || w * h > 2.6e7) return 0;
  const img = L.x.getImageData(x0, y0, w, h), ox = pad - x0, oy = pad - y0;
  const tr = new Float32Array(tris.length * 6); tris.forEach((t, i) => { tr.set([t[0][0] + ox, t[0][1] + oy, t[1][0] + ox, t[1][1] + oy, t[2][0] + ox, t[2][1] + oy], 6 * i); });
  const id = ++WMAN.id, wk = workerManchas();
  const r = await new Promise((res) => { WMAN.esperando.set(id, res); wk.postMessage({ id, w, h, pad, R, f, tris: tr, buf: img.data.buffer }, [img.data.buffer, tr.buffer]); });
  L.x.putImageData(new ImageData(new Uint8ClampedArray(r.buf), w, h), x0, y0); return r.n;
}
const cederHilo = () => new Promise((r) => { const ch = new MessageChannel(); ch.port1.onmessage = () => r(); ch.port2.postMessage(0); });   // no lo frena una pestaña en segundo plano
const RE_MUEBLE_MAN = /^mov_|mueble|_meta_/i;
const RE_PUERTA_AUTO = /puerta|door|madera|nogal|parota|duela|alumin|cancel|marco|hierro|metal/i;
async function autoLimpiarManchas(f, cat = 'todo', pieza = null) {
  const porT = new Map(); let parches = 0;
  const lista = mallasConLuz(); let iM = 0; window.__autoDEC = { t0: performance.now(), parches: 0 };
  for (const { malla, clave } of lista) {
    if (pieza) { if (clave !== pieza) continue; }   // Goma: solo la pieza tocada (mueble incluido), todas sus caras
    else if (RE_MUEBLE_MAN.test(malla.name || '')) continue;   // el borrador automático no toca muebles
    const mats = materialesDe(malla); const esPuerta = mats.some((m) => m && RE_PUERTA_AUTO.test(m.name));
    if (cat === 'puertas' && !esPuerta) continue; if ((cat === 'muros' || cat === 'plafones' || cat === 'pisos') && esPuerta) continue;
    const t = texturasLM[modoLuz].get(clave); const L = lienzoLM(t); if (!L) continue; porT.set(t, L);
    const g = malla.geometry, P = g.attributes.position, U = g.attributes.uv1, idx = g.index; if (!U) continue;
    const W = L.c.width, H = L.c.height, nT = (idx ? idx.count : P.count) / 3, mw = malla.matrixWorld;
    const A = new THREE.Vector3(), Bv = new THREE.Vector3(), C = new THREE.Vector3(), N = new THREE.Vector3();
    // v3 (14 dic 2026, se pasmaba): una sola pasada por pieza con todas sus caras de la categoría, no cara por cara
    const ts = [];
    for (let k = 0; k < nT; k++) {
      const a = idx ? idx.getX(3 * k) : 3 * k, b = idx ? idx.getX(3 * k + 1) : 3 * k + 1, c = idx ? idx.getX(3 * k + 2) : 3 * k + 2;
      A.fromBufferAttribute(P, a).applyMatrix4(mw); Bv.fromBufferAttribute(P, b).applyMatrix4(mw); C.fromBufferAttribute(P, c).applyMatrix4(mw);
      N.subVectors(Bv, A).cross(C.sub(A)); if (N.lengthSq() < 1e-12) continue; N.normalize();
      const tipo = N.y < -0.7 ? 'plafones' : N.y > 0.7 ? 'pisos' : 'muros';
      if (!pieza && (cat === 'todo' ? (tipo === 'pisos' && !esPuerta) : (cat !== 'puertas' && tipo !== cat))) continue;
      ts.push([[U.getX(a) * W, U.getY(a) * H], [U.getX(b) * W, U.getY(b) * H], [U.getX(c) * W, U.getY(c) * H]]);
    }
    // en bloques de 2048 px del mapa (un piso repartido en todo el atlas de 8192 px pasaba del tope y no se limpiaba nada)
    window.__autoDEC.tris = (window.__autoDEC.tris || 0) + ts.length; const bloques = new Map(); for (const tr of ts) { const kx = Math.floor((tr[0][0] + tr[1][0] + tr[2][0]) / 3 / 2048), ky = Math.floor((tr[0][1] + tr[1][1] + tr[2][1]) / 3 / 2048), kb = kx + ',' + ky; if (!bloques.has(kb)) bloques.set(kb, []); bloques.get(kb).push(tr); }
    for (const tb of bloques.values()) { let ok = 0; try { ok = typeof OffscreenCanvas !== 'undefined' ? await limpiarParcheW(L, tb, f) : limpiarParche(L, tb, f); } catch (er) { console.warn('[limpieza]', er); ok = limpiarParche(L, tb, f); } if (ok) { parches++; t.needsUpdate = true; } window.__autoDEC.bloques = (window.__autoDEC.bloques || 0) + 1; window.__autoDEC.px = (window.__autoDEC.px || 0) + (ok || 0); }
    iM++; if (performance.now() - (autoLimpiarManchas.t || 0) > 30) { await cederHilo(); /* 14 dic 2026 (Arquitecto DEC: «a cada rato aparece el loader de porcentaje»): limpia en silencio */ autoLimpiarManchas.t = performance.now(); }
  }
  for (const t of porT.keys()) t.needsUpdate = true;
  window.__autoDEC = { ...window.__autoDEC, seg: (performance.now() - window.__autoDEC.t0) / 1000, parches, mallas: lista.length };
  return parches;
}
// ---- Soldar juntas (regla del Arquitecto DEC, 14 dic 2026: «todos los elementos que estén soldados no se les ve la junta»).
// Dos caras al mismo paño, con el mismo acabado y que se tocan, pueden traer su luz horneada en islas separadas del mapa: en la orilla
// compartida queda una raya. Aquí, por cada orilla compartida, se lee la luz ya adentro de las dos caras, se iguala en la junta y la
// diferencia se reparte hacia los dos lados (~40 cm). Las sombras y abanicos de luz que cruzan la junta se conservan. Solo mapas JPG.
const SOLDAR = { orillas: null, grupos: [] };
function orillasSoldadas() {
  if (SOLDAR.orillas) return SOLDAR.orillas;
  const planos = new Map(), base = (n) => String(n || '').replace(/(__[^_].*|\.\d+)$/, '').trim();
  for (const { malla, clave } of mallasConLuz()) {
    if (RE_MUEBLE_MAN.test(malla.name || '') || !malla.geometry.attributes.uv1) continue;
    const g = malla.geometry, P = g.attributes.position, U = g.attributes.uv1, ix = g.index, nT = (ix ? ix.count : P.count) / 3, mat = base(materialesDe(malla)[0]?.name);
    malla.updateWorldMatrix(true, false);
    for (let k = 0; k < nT; k++) {
      const i = [0, 1, 2].map((j) => ix ? ix.getX(3 * k + j) : 3 * k + j), p = i.map((j) => new THREE.Vector3().fromBufferAttribute(P, j).applyMatrix4(malla.matrixWorld));
      const n = p[1].clone().sub(p[0]).cross(p[2].clone().sub(p[0])), A = n.length() / 2; if (A < 0.02) continue; n.divideScalar(2 * A);
      const d = n.dot(p[0]), kn = n.toArray().map((v) => Math.round(v * 50)).join(',');
      const t = { p, n, d, u: i.map((j) => [U.getX(j), U.getY(j)]), clave, A };
      const kk = `${mat}|${kn}|${Math.round(d / 0.01)}`; if (!planos.has(kk)) planos.set(kk, []); planos.get(kk).push(t);
    }
  }
  let ig = 0; for (const ts of planos.values()) { ig++; for (const t of ts) { t.g = ig; SOLDAR.grupos.push({ u: t.u, g: ig, clave: t.clave }); } }
  const out = [], v = new THREE.Vector3(), w = new THREE.Vector3();
  const uvEn = (t, q) => { const e1 = v.subVectors(t.p[1], t.p[0]), a = e1.clone(), b = w.subVectors(t.p[2], t.p[0]).clone(), c = q.clone().sub(t.p[0]);
    const aa = a.dot(a), ab = a.dot(b), bb = b.dot(b), ac = a.dot(c), bc = b.dot(c), D = aa * bb - ab * ab, s = (bb * ac - ab * bc) / D, r = (aa * bc - ab * ac) / D;
    return [t.u[0][0] * (1 - s - r) + t.u[1][0] * s + t.u[2][0] * r, t.u[0][1] * (1 - s - r) + t.u[1][1] * s + t.u[2][1] * r]; };
  for (const ts of planos.values()) {
    if (ts.length < 2 || ts.length > 3000) continue;
    const E = []; for (const t of ts) for (let e = 0; e < 3; e++) { const a = t.p[e], b = t.p[(e + 1) % 3], L = a.distanceTo(b); if (L > 0.12) E.push({ t, a, b, L, dir: b.clone().sub(a).divideScalar(L) }); }
    for (let i = 0; i < E.length; i++) for (let j = i + 1; j < E.length; j++) {
      const x = E[i], y = E[j]; if (x.t === y.t || x.dir.dot(y.dir) > -0.9999) continue;      // orillas que se tocan van en sentido contrario
      const s0 = v.subVectors(y.a, x.a).dot(x.dir); if (w.copy(x.a).addScaledVector(x.dir, s0).distanceTo(y.a) > 0.004) continue;
      const s1 = v.subVectors(y.b, x.a).dot(x.dir), a = Math.max(0, Math.min(s0, s1)), b = Math.min(x.L, Math.max(s0, s1)); if (b - a < 0.12) continue;
      const A = x.a.clone().addScaledVector(x.dir, a), B = x.a.clone().addScaledVector(x.dir, b), ua = uvEn(x.t, A), ub = uvEn(x.t, B), va = uvEn(y.t, A), vb = uvEn(y.t, B);
      if (x.t.clave === y.t.clave && Math.hypot(ua[0] - va[0], ua[1] - va[1]) + Math.hypot(ub[0] - vb[0], ub[1] - vb[1]) < 0.001) continue;   // ya es una sola isla
      const lado = (t, da, db) => { const ad = t.n.clone().cross(x.dir).normalize(); if (ad.dot(t.p[0].clone().add(t.p[1]).add(t.p[2]).divideScalar(3).sub(A)) < 0) ad.negate();
        const q = A.clone().add(ad), uq = uvEn(t, q), fondo = Math.max(...t.p.map((z) => z.clone().sub(A).dot(ad))); return { clave: t.clave, g: t.g, o: da, dt: [(db[0] - da[0]), (db[1] - da[1])], ds: [uq[0] - da[0], uq[1] - da[1]], fondo }; };
      out.push({ L: b - a, l: [lado(x.t, ua, ub), lado(y.t, va, vb)] });
    }
  }
  return (SOLDAR.orillas = out);
}
function duenos(clave, W, H) {   // a qué paño pertenece cada texel del mapa
  const D = new Uint16Array(W * H);
  for (const { u, g, clave: c } of SOLDAR.grupos) { if (c !== clave) continue;
    const q = u.map((z) => [z[0] * W, z[1] * H]).sort((x, y) => x[1] - y[1]), y0 = Math.max(0, Math.floor(q[0][1])), y1 = Math.min(H - 1, Math.floor(q[2][1]));
    const en = (a, b, y) => Math.abs(b[1] - a[1]) < 1e-9 ? a[0] : a[0] + (b[0] - a[0]) * Math.min(1, Math.max(0, (y - a[1]) / (b[1] - a[1])));
    for (let y = y0; y <= y1; y++) { const yc = Math.min(q[2][1], Math.max(q[0][1], y + 0.5)), xa = en(q[0], q[2], yc), xb = yc < q[1][1] ? en(q[0], q[1], yc) : en(q[1], q[2], yc);
      D.fill(g, y * W + Math.max(0, Math.floor(Math.min(xa, xb))), y * W + Math.min(W - 1, Math.floor(Math.max(xa, xb))) + 1); } }
  return D;
}
function soldarJuntas() {
  // 28 dic (Zibatá: brillos de metal junto a las jaladeras del clóset): con el color dentro del mapa, mezclar juntas embarra sombras hasta 40 cm
  if (CONFIG.iluminacion?.soldar_juntas === false) return 0;
  const t0 = performance.now(), tex = texturasLM[modoLuz], datos = new Map(), listas = new Set(); let n = 0;
  const leer = (c) => { if (datos.has(c)) return datos.get(c); const t = tex.get(c); let r = null;
    if (t && !t.userData.soldadaDEC) { const L = lienzoLM(t); if (L) { const im = L.x.getImageData(0, 0, L.c.width, L.c.height); r = { t, L, im, o: new Uint8ClampedArray(im.data), W: L.c.width, H: L.c.height }; r.due = duenos(c, r.W, r.H); } }
    datos.set(c, r); return r; };
  for (const e of orillasSoldadas()) {
    const D = e.l.map((s) => leer(s.clave)); if (!D[0] || !D[1]) continue;
    const pm = e.l.map((s, i) => Math.hypot(s.ds[0] * D[i].W, s.ds[1] * D[i].H)); if (Math.min(...pm) < 4) continue;   // texeles por metro
    const paso = 0.5 / Math.max(...pm), nt = Math.max(2, Math.ceil(e.L / paso)), ancho = e.l.map((s) => Math.min(0.4, s.fondo * 0.8)), borde = pm.map((p, i) => Math.min(Math.max(0.03, 3 / p), ancho[i] * 0.5));
    const px = (i, f, s) => { const l = e.l[i], d = D[i], X = Math.floor((l.o[0] + l.dt[0] * f + l.ds[0] * s) * d.W), Y = Math.floor((l.o[1] + l.dt[1] * f + l.ds[1] * s) * d.H); return X < 0 || Y < 0 || X >= d.W || Y >= d.H ? -1 : (Y * d.W + X) * 4; };
    // luz adentro de cada cara, suavizada a lo largo de la junta
    const C = [0, 1].map((i) => { const r = new Float32Array(3 * nt); for (let a = 0; a < nt; a++) { const k = px(i, (a + 0.5) / nt, borde[i]); for (let c = 0; c < 3; c++) r[3 * a + c] = k < 0 ? 0 : D[i].o[k + c]; }
      const R = Math.max(1, Math.round(0.04 / (e.L / nt))), q = new Float32Array(3 * nt); for (let c = 0; c < 3; c++) { let s = 0, m = 0; for (let a = -R; a < nt; a++) { if (a + R < nt) { s += r[3 * (a + R) + c]; m++; } if (a - R - 1 >= 0) { s -= r[3 * (a - R - 1) + c]; m--; } if (a >= 0) q[3 * a + c] = s / m; } } return q; });
    // 25 dic 2026: un lado casi negro está tapado (bajo un muro): ahí no hay junta que soldar. Al aclarar se suma luz, no se multiplica (sin tope salía una mancha blanca con franjas)
    const F = new Float32Array(nt); for (let a = 0; a < nt; a++) { const l = [0, 1].map((i) => (C[i][3 * a] + C[i][3 * a + 1] + C[i][3 * a + 2]) / 3); F[a] = Math.min(1, Math.max(0, (Math.min(...l) - 3) / 5)); }
    for (const i of [0, 1]) { const d = D[i], ps = 0.5 / pm[i];
      for (let a = 0; a < nt; a++) if (F[a]) for (let s = -2.2 / pm[i]; s < ancho[i]; s += ps) {
        const k = px(i, (a + 0.5) / nt, s); if (k < 0 || (s > 0 && d.due[k / 4] !== e.l[i].g)) continue;
        const f = s <= borde[i] ? 1 : 1 - (s - borde[i]) / (ancho[i] - borde[i]), g = f * f * (3 - 2 * f);
        for (let c = 0; c < 3; c++) { const M = (C[0][3 * a + c] + C[1][3 * a + c]) / 2, mio = C[i][3 * a + c]; const o = d.o[k + c], v = s <= borde[i] ? M : M > mio ? o + (M - mio) * g : o * (1 + (M / Math.max(mio, 1) - 1) * g); d.im.data[k + c] = o + (v - o) * F[a]; }
      } listas.add(d); }
    n++;
  }
  for (const d of datos.values()) if (d) { d.t.userData.soldadaDEC = true; if (listas.has(d)) { d.L.x.putImageData(d.im, 0, 0); d.t.needsUpdate = true; } }
  if (n) console.info(`[soldar] ${n} juntas al mismo paño igualadas en ${(performance.now() - t0).toFixed(0)} ms`);
  return n;
}
function trazosManchas() { if (!MANCHAS.trazos) { const l = leerLS(LS('manchas'), null); MANCHAS.trazos = l || (CONFIG.manchas_arquitecto || []).slice(); } return MANCHAS.trazos; }
async function repetirManchas(rehacer) {
  const autos = trazosManchas().filter((z) => z.j === modoLuz && z.auto);
  const porT = new Map();
  for (const z of trazosManchas()) { if (z.j !== modoLuz || z.auto) continue; const t = texturasLM[modoLuz].get(z.k); if (!t) continue;
    if (!porT.has(t)) porT.set(t, []); porT.get(t).push(z); }
  if (rehacer) for (const t of texturasLM[modoLuz].values()) if (t.userData.lienzoDEC) { t.userData.lienzoDEC.x.drawImage(t.userData.origDEC, 0, 0); t.needsUpdate = true; t.userData.manchasDEC = false; t.userData.soldadaDEC = false; }
  if (rehacer) soldarJuntas();
  if (autos.length && (rehacer || !MANCHAS.autoHecho)) { MANCHAS.autoHecho = true; const ult = new Map(); for (const z of autos) ult.set(z.cat === 'pieza' ? 'pieza:' + z.pieza : (z.cat || 'todo'), z); for (const z of ult.values()) await autoLimpiarManchas(z.f, z.cat || 'todo', z.cat === 'pieza' ? z.pieza : null); }
  for (const [t, zs] of porT) {
    if (t.userData.manchasDEC && !rehacer) continue;
    const L = lienzoLM(t); if (!L) continue;
    for (const z of zs) if (z.o) aplicarTrazo(t, z);
    t.userData.manchasDEC = true;
  }
}
const _rcMan = new THREE.Raycaster();
function golpeManchas(e) {
  const r = renderer.domElement.getBoundingClientRect();
  _rcMan.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), camara);
  const ms = mallasConLuz(); const h = _rcMan.intersectObjects(ms.map((x) => x.malla), false)[0];
  if (!h || !h.uv1 || !h.face) return;
  const nF = h.face.normal.clone().transformDirection(h.object.matrixWorld);
  const fl = MANCHAS.filtro || 'todo';
  if (RE_MUEBLE_MAN.test(h.object.name || '') && fl !== 'muebles') return;   // 14 dic 2026: el pincel nunca toca muebles salvo que se elija «Muebles»
  if (fl !== 'todo') {
    const esPuerta = materialesDe(h.object).some((m) => m && RE_PUERTA_AUTO.test(m.name));
    const tipo = nF.y < -0.7 ? 'plafones' : nF.y > 0.7 ? 'pisos' : 'muros';
    if (fl === 'muebles' ? !RE_MUEBLE_MAN.test(h.object.name || '') : fl === 'puertas' ? !esPuerta : (esPuerta || tipo !== fl)) return;
  }
  const clave = ms.find((x) => x.malla === h.object).clave; const t = texturasLM[modoLuz].get(clave); if (!t || !t.image) return;
  const n = h.face.normal.clone().transformDirection(h.object.matrixWorld).normalize();
  const z = { j: modoLuz, k: clave, o: h.object.name, p: h.point.toArray().map((x) => +x.toFixed(4)), n: n.toArray().map((x) => +x.toFixed(4)), u: +h.uv1.x.toFixed(5), v: +h.uv1.y.toFixed(5), rm: MANCHAS.radio, f: MANCHAS.fuerza, s: MANCHAS.trazo };
  if (aplicarTrazo(t, z)) trazosManchas().push(z);
  MANCHAS.ultimoTrazo = performance.now();
}
// 14 dic 2026 (Arquitecto DEC: «un botón de goma… le pongo palomita y le doy clic con la goma a la pieza que quiero limpiar; que
// borre solo sus sombritas horneadas feas sin tocar los otros BIM»). Limpia en automático solo la pieza tocada, muebles incluidos.
async function gomaEnPieza(e) {
  if (MANCHAS.limpiando) { avisoH('Ya estoy limpiando; espera a que termine', 2); return; }
  const r = renderer.domElement.getBoundingClientRect();
  _rcMan.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), camara);
  const ms = mallasConLuz(); const h = _rcMan.intersectObjects(ms.map((x) => x.malla), false)[0];
  if (!h) { avisoH('Goma: no toqué ninguna pieza horneada', 2); return; }
  const clave = ms.find((x) => x.malla === h.object)?.clave; if (!clave) return;
  const nom = nombreLegible(materialesDe(h.object)[0]?.name || h.object.name);
  MANCHAS.limpiando = true; MANCHAS.trazo++; avisoH(`Goma: limpiando «${nom}»…`, 2);
  const zs = trazosManchas().filter((z) => !(z.auto && z.j === modoLuz && z.cat === 'pieza' && z.pieza === clave));
  zs.push({ j: modoLuz, auto: 1, cat: 'pieza', pieza: clave, o: h.object.name, f: MANCHAS.fuerza, s: MANCHAS.trazo }); MANCHAS.trazos = zs;
  try { const n = await autoLimpiarManchas(MANCHAS.fuerza, 'pieza', clave); guardarManchas(); avisoH(`Goma: «${nom}» limpia (${n} zona${n === 1 ? '' : 's'}). «Deshacer» lo regresa; «Fuerza» = cuánto limpia`, 4); }
  finally { MANCHAS.limpiando = false; }
}
function guardarManchas() { try { localStorage.setItem(LS('manchas'), JSON.stringify(trazosManchas())); } catch (e) { avisoH('No cupo en la memoria del navegador: descarga los mapas corregidos', 4); } }
function prepararPincelManchas() {
  const cv = renderer.domElement; let pintando = false, ult = 0;
  // 14 dic 2026 (Arquitecto DEC): el pincel vive solo mientras se mantiene la barra espaciadora; al soltarla se apaga
  const enCampo = (e) => /^(INPUT|TEXTAREA|SELECT)$/.test(e.target?.tagName || '') || e.target?.isContentEditable;
  window.addEventListener('keydown', (e) => { if (enCampo(e)) return; if (e.key === 'Escape') apagarGoteroJeringa(); else if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.code === 'KeyJ' || e.code === 'KeyK')) { e.preventDefault(); atajoGoteroJeringa(e.code === 'KeyJ' ? 'gotero' : 'jeringa'); } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && MAT.deshacerIny) { e.preventDefault(); deshacerInyeccion(); } }, true);
  window.addEventListener('keydown', (e) => { if (e.code !== 'Space' || enCampo(e) || renderer.xr.isPresenting || modo360) return; e.preventDefault(); e.stopImmediatePropagation(); if (!MANCHAS.activo) { MANCHAS.activo = true; cv.style.cursor = 'crosshair'; avisoPincel(); } }, true);
  window.addEventListener('keyup', (e) => { if (e.code !== 'Space') return; pintando = false; apagarPincel(); }, true);
  window.addEventListener('blur', () => { pintando = false; apagarPincel(); });
  cv.addEventListener('pointerdown', (e) => { if (MANCHAS.goma && !MANCHAS.activo && e.button === 0) { e.stopImmediatePropagation(); e.preventDefault(); gomaEnPieza(e); return; } if (!MANCHAS.activo || e.button !== 0) return; e.stopImmediatePropagation(); e.preventDefault(); pintando = true; MANCHAS.trazo++; golpeManchas(e); }, true);
  cv.addEventListener('pointermove', (e) => { if (!MANCHAS.activo || !pintando) return; e.stopImmediatePropagation(); const ahora = performance.now(); if (ahora - ult > 40) { ult = ahora; golpeManchas(e); } }, true);
  window.addEventListener('pointerup', () => { if (pintando) { pintando = false; guardarManchas(); } }, true);
}
function descargarMapasCorregidos() {
  let n = 0;
  for (const [k, t] of texturasLM[modoLuz]) if (t.userData.lienzoDEC) { n++; t.userData.lienzoDEC.c.toBlob((b) => { const a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = `${modoLuz}_${k}.jpg`; a.click(); }, 'image/jpeg', 0.95); }
  avisoH(n ? `${n} mapa(s) de luz corregido(s) descargado(s)` : 'Todavía no hay manchas borradas', 3);
}
function ajustesEscenaDEC() {
  let domos = 0; const fam = new Map();
  escena.traverse((o) => {
    if (!o.isMesh) return;
    for (const m of (Array.isArray(o.material) ? o.material : [o.material])) {
      if (!m || !m.color) continue;
      if (/^Slab\|CUB/.test(o.name) && /Vidrio - Satinado/.test(m.name) && !m.userData.domoDEC) {
        m.userData.domoDEC = true; m.color.set('#eef1f3'); m.emissive.set('#e9eef2'); m.emissiveIntensity = 0.85; m.opacity = 0.8; m.needsUpdate = true; domos++;
      }
      const b = /^(Pintura-[^_.]+)/.exec(m.name);
      if (b && m.lightMap) { const k = b[1].trim(); if (!fam.has(k)) fam.set(k, new Set()); fam.get(k).add(m); }
    }
  });
  let unif = 0;
  for (const [, ms] of fam) {
    if (ms.size < 2) continue;
    const cuenta = new Map(); for (const m of ms) { const h = m.color.getHexString(); cuenta.set(h, (cuenta.get(h) || 0) + 1); }
    const moda = [...cuenta].sort((x, y) => y[1] - x[1])[0][0];
    for (const m of ms) if (m.color.getHexString() !== moda && !MAT.cambios?.[m.name]) { m.color.set('#' + moda); unif++; }
  }
  logH && logH('ajustes de escena', domos, 'domos', unif, 'pinturas unificadas');
}
function seamlessMurosLisos() {
  let n = 0;
  escena.traverse((o) => { if (!o.isMesh) return; for (const m of materialesDe(o)) {
    if (!m?.map || !RE_MURO_LISO.test(m.name) || m.userData.vidrioDEC) continue;
    const u = parcheSeamless(m); if (u.value !== 1) { u.value = 1; n++; }
  } });
  if (n) console.info(`[seamless] ${n} materiales de muro liso al 100 % (regla del Arquitecto DEC)`);
}
// 15 dic 2026 (foto del Arquitecto DEC: muro blanco de la terraza con mancha azul): con el cielo azul la pintura satinada lo reflejaba con
// todo y color. La pintura y las pastas lisas conservan su brillo, pero su reflejo va en gris (no se tiñen).
const RE_PINTURA = /pintura|pasta|plafon|plaster|mosaico interior/i;
function soloEspecular(m) {
  const gris = RE_PINTURA.test(m.name || '');
  if (m.userData.soloEspDEC) return; m.userData.soloEspDEC = true;
  const prev = m.onBeforeCompile, prevKey = m.customProgramCacheKey?.bind(m);
  m.onBeforeCompile = (sh, r) => {
    prev?.call(m, sh, r);
    sh.fragmentShader = sh.fragmentShader.replace('#include <lights_fragment_maps>',
      '#include <lights_fragment_maps>\n#if defined( USE_LIGHTMAP ) && defined( USE_ENVMAP )\n  iblIrradiance = vec3( 0.0 );\n#endif');
    // va antes de lights_fragment_end porque relieveLightmap cambia el bloque de arriba y ahí no siempre entra
    if (gris) sh.fragmentShader = sh.fragmentShader.replace('#include <lights_fragment_end>', '#if defined( USE_ENVMAP ) && defined( RE_IndirectSpecular )\n  radiance = vec3( dot( radiance, vec3( 0.2126, 0.7152, 0.0722 ) ) );\n  iblIrradiance = vec3( dot( iblIrradiance, vec3( 0.2126, 0.7152, 0.0722 ) ) );\n#endif\n#include <lights_fragment_end>');
  };
  m.customProgramCacheKey = () => (prevKey ? prevKey() : '') + (gris ? 'soloEspGris' : 'soloEsp');
  m.needsUpdate = true;
}
// 27 dic 2026 (Arquitecto DEC: «como filtro nada más»): LUT .cube encima de lo horneado, sin tocar los mapas. Va en el shader de cada
// material, después de la conversión a sRGB, así que también funciona dentro de los lentes (no es un pase de postproducción).
// escena.json → iluminacion.filtro_lut: "mi_lut.cube" (o ?lut=archivo.cube). Tecla L: prender/apagar.
const FILTRO = { on: { value: 1 }, tex: { value: null }, n: 0 };
async function filtroLUT() {
  const f = new URLSearchParams(location.search).get('lut') || CONFIG.iluminacion?.filtro_lut; if (!f || FILTRO.tex.value) return;
  const txt = await (await fetch(f)).text(); const N = +/LUT_3D_SIZE\s+(\d+)/.exec(txt)[1];
  const v = txt.split('\n').filter(l => /^\s*[\d.\-]/.test(l)).map(l => l.trim().split(/\s+/).map(Number));
  if (v.length !== N * N * N) throw new Error(`${f}: ${v.length} filas, se esperaban ${N ** 3}`);
  const d = new Uint8Array(N * N * N * 4);   // orden .cube (r más rápido) = x, y, z de la textura 3D
  v.forEach((c, i) => { d[4 * i] = c[0] * 255 + .5; d[4 * i + 1] = c[1] * 255 + .5; d[4 * i + 2] = c[2] * 255 + .5; d[4 * i + 3] = 255; });
  const t = new THREE.Data3DTexture(d, N, N, N); t.format = THREE.RGBAFormat; t.minFilter = t.magFilter = THREE.LinearFilter;
  t.wrapS = t.wrapT = t.wrapR = THREE.ClampToEdgeWrapping; t.unpackAlignment = 1; t.needsUpdate = true; FILTRO.tex.value = t;
  const k = ((N - 1) / N).toFixed(6), o = (0.5 / N).toFixed(6); let n = 0;
  escena.traverse(ob => { for (const m of [].concat(ob.material || [])) {
    if (!m || m.userData.filtroDEC || m.isShaderMaterial) continue; m.userData.filtroDEC = true; n++;
    const prev = m.onBeforeCompile, prevKey = m.customProgramCacheKey?.bind(m);
    m.onBeforeCompile = (sh, r) => {
      prev?.call(m, sh, r); sh.uniforms.lutFiltroDEC = FILTRO.tex; sh.uniforms.lutFiltroOn = FILTRO.on;
      sh.fragmentShader = 'uniform highp sampler3D lutFiltroDEC;\nuniform float lutFiltroOn;\n' + sh.fragmentShader.replace('#include <colorspace_fragment>',
        `#include <colorspace_fragment>\ngl_FragColor.rgb = mix( gl_FragColor.rgb, texture( lutFiltroDEC, clamp( gl_FragColor.rgb, 0.0, 1.0 ) * ${k} + ${o} ).rgb, lutFiltroOn );`);
    };
    m.customProgramCacheKey = () => (prevKey ? prevKey() : '') + 'filtroLUT'; m.needsUpdate = true;
  } });
  FILTRO.n = n; console.info(`[filtro LUT] ${f} (${N}³) en ${n} materiales · tecla L prende/apaga`);
}
window.addEventListener('keydown', e => { if (e.code === 'KeyL' && FILTRO.tex.value && !e.ctrlKey && !e.metaKey && !(e.target?.closest?.('input,textarea'))) { FILTRO.on.value = 1 - FILTRO.on.value; console.info('[filtro LUT]', FILTRO.on.value ? 'prendido' : 'apagado'); } });
function sondasReflejo() {
  const C = CONFIG.reflejos_por_cuarto || {};
  if (C.activo === false || SONDAS.hechas || !mallasLuz.length) return;
  SONDAS.hechas = true;
  const t0 = performance.now(), res = C.res || 256, rmax = C.rugosidad_max ?? 0.45, k = C.intensidad ?? 0.7;
  const rt = new THREE.WebGLCubeRenderTarget(res, { type: THREE.HalfFloatType });
  const cam = new THREE.CubeCamera(0.05, 80, rt);
  const xr = renderer.xr.enabled; renderer.xr.enabled = false;
  let n = 0, mats = 0;
  // una sola captura por ZONA (LUZ_sala, LUZ_sala_12… = sala); «resto» y exteriores se quedan con el entorno general
  const zonas = new Map();
  for (const { malla } of mallasLuz) {
    // 28 dic: «LUZ_1_2_bano_2» es un cuarto, no la pieza 2 de «1_2_bano»: manda el nombre que tiene mapa de luz propio
    const LM = CONFIG.iluminacion?.lightmaps?.dia || {}, propio = [malla.parent?.name, malla.name].find((x) => x in LM);
    const m = propio ? [propio, propio.slice(4)] : /^LUZ_(.+?)(_\d+)?$/.exec(malla.name); if (!m || /resto|alberca|jardin|exterior/.test(m[1])) continue;
    if (!zonas.has(m[1])) zonas.set(m[1], { mallas: [], caja: new THREE.Box3() });
    const z = zonas.get(m[1]); z.mallas.push(malla); z.caja.union(new THREE.Box3().setFromObject(malla));
  }
  // 15 dic 2026 (Arquitecto DEC: el agua se veía «en partes, como en rectángulos»): el agua reflejaba un estudio virtual con paneles de luz
  // rectangulares. escena.json → reflejos_por_cuarto.agua = {"centro": [x,y,z], "intensidad": 1}: refleja lo que de verdad hay alrededor.
  if (C.agua) { cam.position.set(...C.agua.centro); cam.update(renderer, escena); SONDAS.agua = pmrem.fromCubemap(rt.texture).texture; SONDAS.aguaK = C.agua.intensidad ?? 1; n++; }
  for (const [zn, z] of zonas) {
    const b = z.caja; if (b.isEmpty()) continue;
    const c = b.getCenter(new THREE.Vector3()); c.y = Math.min(b.max.y - 0.3, b.min.y + 1.4);
    cam.position.copy(c); cam.update(renderer, escena);
    const env = pmrem.fromCubemap(rt.texture).texture; n++;
    SONDAS.porZona.set(zn, env); (SONDAS.centros ||= new Map()).set(zn, c.clone());
    for (const malla of z.mallas) malla.traverse((o) => {
      if (!o.isMesh) return;
      for (const m of materialesDe(o)) {
        if (!m?.isMeshStandardMaterial || m.userData.vidrioDEC || m.userData.fuegoDEC || m.userData.pantallaDEC || m.userData.ledDEC) continue;
        if ((m.roughness ?? 1) > rmax && !m.roughnessMap) continue;
        if (m.roughnessMap && (m.roughness ?? 1) > 0.9) continue;
        m.envMap = env; m.envMapIntensity = k * (1 - (m.roughness ?? 0.5) * 0.6);
        if (m.lightMap) soloEspecular(m);
        m.needsUpdate = true; mats++;
      }
    });
  }
  // 28 dic (Zibatá, televisión del desayunador): el cristal negro va suelto, sin mapa de luz, y se quedaba sin el reflejo de su cuarto.
  // escena.json → reflejos_por_cuarto.piezas = {"nombre de la pieza": {"zona": "antecomedor", "ior": 2.3, "intensidad": 1}}
  for (const [nom, q] of Object.entries(C.piezas || {})) escena.traverse((o) => {
    if (!o.isMesh || (o.name !== nom && o.parent?.name !== nom) || !SONDAS.porZona.has(q.zona) || Array.isArray(o.material)) return;
    if (!o.material.userData.piezaReflejoDEC) { o.material = o.material.clone(); o.material.userData.piezaReflejoDEC = true; }   // otras piezas usan el mismo cristal
    o.material.envMap = SONDAS.porZona.get(q.zona); o.material.envMapIntensity = q.intensidad ?? 1; if (q.ior && 'ior' in o.material) o.material.ior = q.ior; o.material.needsUpdate = true; mats++;
  });
  renderer.xr.enabled = xr; rt.dispose();
  console.info(`[reflejos] ${n} cuartos con su propio reflejo · ${mats} materiales brillantes · ${(performance.now() - t0).toFixed(0)} ms`);
}

function aplicarLightmaps(juego) {
  const il = CONFIG.iluminacion;
  const tex = texturasLM[juego];
  let conLM = 0, sinLM = 0;
  for (const { malla, clave } of mallasLuz) {
    const t0 = clave ? tex.get(clave) : null;
    for (const m of materialesDe(malla)) {
      if (!m || !m.isMeshStandardMaterial) continue;   // Basic/Lambert/Phong: se dejan como vienen
      const tenia = !!m.lightMap;
      // 5 dic 2026 (Mallorca): materiales con mapa horneado mal (capa pegada) → luz de tiempo real. escena.json:
      // "iluminacion": {"materiales_sin_lightmap": ["DEC_tapete_tejido_centro"]}
      const t = (il.materiales_sin_lightmap || []).includes(m.name) ? null : t0;
      if (m.userData.metalOrigDEC === undefined) m.userData.metalOrigDEC = m.metalness;
      if (t && m.userData.vidrioDEC) {
        // vidrio transparente: sin lightmap (el horneado del vidrio es oscuro), reflejo leve del entorno
        m.lightMap = null; m.envMap = texEntorno; m.envMapIntensity = juego === 'noche' ? 0.05 : 0.5;
      } else if (t) {
        m.lightMap = t;
        m.lightMapIntensity = il.intensidad_lightmap;
        const metal = m.userData.metalOrigDEC > (il.metal_max_con_lightmap ?? 1);
        m.metalness = metal ? il.metal_max_con_lightmap : m.userData.metalOrigDEC;
        const refl = metal ? (il.reflejos_metal_con_lightmap ?? 0) : il.reflejos_con_lightmap;
        m.envMap = refl > 0 ? texEntorno : null;
        m.envMapIntensity = refl * (juego === 'noche' ? 0.25 : 1);
        const conRel = m.normalMap && (il.relieve_lightmap ?? 0) > 0;
        if ((conRel || il.tinte_lightmap) && !m.userData.relieveDEC) relieveLightmap(m, conRel ? il.relieve_lightmap : 0, il.tinte_lightmap);
      } else {
        m.metalness = m.userData.metalOrigDEC;
        // Sin lightmap: iluminación de tiempo real (entorno neutro)
        m.lightMap = null;
        m.envMap = texEntorno;
        m.envMapIntensity = juego === 'noche' ? 0.15 : 1.0;
      }
      if (tenia !== !!m.lightMap) m.needsUpdate = true;
      m.needsUpdate = true;
    }
    if (t0) conLM++; else sinLM++;
  }
  escena.background = fondoDe(juego);
  console.log(`[lightmap] juego "${juego}": ${conLM} mallas con lightmap, ${sinLM} con luz de tiempo real`);
  try { if (HERR.listo) reaplicarCambiosMat(); } catch (e) { console.warn('[material] reaplicar tras lightmaps:', e.message); }
  SONDAS.hechas = false; setTimeout(() => { try { sondasReflejo(); } catch (e) { console.warn('[reflejos]', e.message); } try { aplicarSinAzul(escena); } catch (e) { console.warn('[sin azul]', e.message); } SONDAS.avisar(); try { seamlessMurosLisos(); } catch (e) { console.warn('[seamless]', e.message); } try { ajustesEscenaDEC(); } catch (e) { console.warn('[ajustes escena]', e.message); } try { soldarJuntas(); } catch (e) { console.warn('[soldar]', e.message); } try { repetirManchas(false); } catch (e) { console.warn('[manchas]', e.message); } filtroLUT().catch(e => console.warn('[filtro LUT]', e.message)); }, 1200);
}

async function alternarLuz() {
  if (!hayNoche) { UI.aviso('Este recorrido no tiene versión de noche', 1600); return; }
  modoLuz = modoLuz === 'dia' ? 'noche' : 'dia';
  if (CONFIG.iluminacion.modo === 'horneada') {
    if (!texturasLM[modoLuz].size) { mostrarLetrero('Cargando…', 2); await cargarJuegoLM(modoLuz); }
    aplicarLightmaps(modoLuz);
  } else aplicarPresetTiempoReal(modoLuz);
  mostrarLetrero(modoLuz === 'dia' ? 'Día' : 'Noche', 1.5);
}

// ----------------------------------------------------------------------------
// Preparación del modelo
// ----------------------------------------------------------------------------
const FUEGO_TEX = { p: null };
function prepararMateriales(raiz) {
  const anis = Math.min(4, renderer.capabilities.getMaxAnisotropy());
  const props = ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap', 'alphaMap', 'lightMap'];
  let triangulos = 0, mallas = 0;
  raiz.traverse((o) => {
    if (!o.isMesh) return;
    mallas++;
    const g = o.geometry;
    triangulos += (g.index ? g.index.count : g.attributes.position.count) / 3 * (o.isInstancedMesh ? o.count : 1);
    o.castShadow = o.receiveShadow = false;
    for (const m of materialesDe(o)) {
      if (!m) continue;
      for (const p of props) if (m[p]) m[p].anisotropy = anis;
      // Mallorca 5 dic 2026: metales procedurales de Blender (bronce martillado) llegan al .glb blancos y sin textura.
      if (!m.map && m.color && m.color.getHex() === 0xffffff && /bronce|bronze|laton|latón|brass/i.test(m.name || '')) {
        m.color.set(/oscuro|dark/i.test(m.name) ? 0x5a4632 : 0x9a7448); m.needsUpdate = true;
      }
      // Mallorca 5 dic 2026: acero inoxidable / cromo llegan con rugosidad 1 (la de Blender va por nodos) → tarja gris plano.
      // Acero cepillado: rugosidad media para que tome el reflejo del entorno.
      if (/inox|acero_cepillado|cromo|chrome|stainless|steel/i.test(m.name || '') && !/negro|black|mate/i.test(m.name || '') && m.roughness > 0.6) {
        m.roughness = 0.32; m.metalness = Math.max(m.metalness || 0, 0.85); m.needsUpdate = true;
      }
      if (CONFIG.iluminacion.vidrios_transparentes !== false && esVidrioOpaco(m)) {
        const sat = /satinad|esmerilad|frost/i.test(m.name);
        m.transparent = true; m.opacity = sat ? 0.6 : 0.16; m.depthWrite = false;
        m.color.set(sat ? 0xf2f2ee : 0xdde8ea); m.roughness = sat ? 0.6 : 0.05; m.metalness = 0;
        m.userData.vidrioDEC = true; m.needsUpdate = true;
      }
      // 21 dic 2026 (Arquitecto DEC: «faltan los cristales… van oscuros»): cristales tintados del proyecto (foto de fachada), con reflejo.
      // escena.json → "vidrio": {"color": "#2a2d30", "opacidad": 0.55, "reflejo": 1.5}. Espejos y vidrios satinados no.
      if (CONFIG.vidrio && RE_VIDRIO.test(m.name || '') && !RE_NO_VIDRIO.test(m.name || '') && !/satinad|esmerilad|frost/i.test(m.name || '')) {
        m.transparent = true; m.opacity = CONFIG.vidrio.opacidad ?? 0.55; m.depthWrite = false; m.transmission = 0;
        m.color.set(CONFIG.vidrio.color || '#2a2d30'); m.roughness = 0.03; m.metalness = 0.1; m.lightMap = null;
        m.envMapIntensity = CONFIG.vidrio.reflejo ?? 1.5; m.userData.vidrioDEC = true; if (m.emissive) m.emissive.set(0);   // 28 dic: el cristal de ArchiCAD traía emisión blanca y se veía blanco m.needsUpdate = true;
      }
      // 8 dic 2026 (David): el vidrio bronce de las vitrinas de la cocina llegaba OPACO (café liso). Vidrio bronce = transparente tintado.
      if (/vidrio_bronce|bronce_vidrio|bronze_glass/i.test(m.name || '') && !m.userData.vidrioDEC) {
        m.transparent = true; m.opacity = 0.42; m.depthWrite = false; m.transmission = 0;
        m.color.set(0x7a5a3a); m.roughness = 0.08; m.metalness = 0;
        m.userData.vidrioDEC = true; m.needsUpdate = true;
      }
      // 14 dic 2026 (regla del Arquitecto DEC): toda pantalla LED / TV emite un poco de luz (emisión), no puede parecer cuadro.
      // Su imagen se usa como luz propia; fuerza en escena.json → pantallas.emision (0.35 por omisión) y patrón en pantallas.patron.
      const PANT = CONFIG.pantallas || {};
      if (PANT.activo !== false && new RegExp(PANT.patron || 'pantalla_(imagen|tv|led)|tv_imagen|_monitor|pantallaled', 'i').test(m.name || '')
          && !/halo|anillo|marco|bisel/i.test(m.name || '')) {
        m.emissive = new THREE.Color(1, 1, 1);
        m.emissiveMap = m.map || null;
        if (!m.map) m.emissive.copy(m.color);
        m.emissiveIntensity = (PANT.emision ?? 0.35) / (CONFIG.iluminacion?.exposicion || 1);
        m.userData.pantallaDEC = true; m.needsUpdate = true;
      }
      // 14 dic 2026 (regla del Arquitecto DEC): en Archicad los LED van en material amarillo o con «LED» en el nombre (LUZ LED,
      // Pintura- Cadmio Amarillo, Óxido de Plomo Amarillo): en el VR emiten luz blanca cálida (3000 K), nunca se ven amarillos.
      const LED = CONFIG.leds || {};
      if (LED.activo !== false && !m.userData.pantallaDEC && !/fuego|flama/i.test(m.name || '')
          // el horneado agrega al nombre el grupo de luz de la zona («_led_cajillo», «_spots», «_colgantes»…): se quita antes de comparar,
          // si no, todo material de esa zona (panel de laca, halo…) se volvía LED.
          && new RegExp(LED.patron || '^LUZ[ _]LED|cadmio[ _]amarillo|plomo[ _]amarillo|led_3000|led_repisa|tira_led|spot_emisor|lampara_arco_luz', 'i')
               .test((m.name || '').replace(/_(spots|colgantes|led_cajillo|led_alacena|led_vitrinas|led_zoclo_isla|ranura_plafon)$/i, ''))) {
        const k = new THREE.Color(LED.color || '#ffd2a1');        // 3000 K
        m.color.copy(k); m.map = null;
        m.emissive = k.clone(); m.emissiveMap = null;
        m.emissiveIntensity = (LED.emision ?? 1.2) / (CONFIG.iluminacion?.exposicion || 1);
        m.userData.ledDEC = true; m.needsUpdate = true;
      }
      // 14 dic 2026 (Arquitecto DEC): fuego del hogar = material «Fuego con alfa (cristal 1)» de la Librería DEC; brilla con su color,
      // con alfa, y titila un poco (onBeforeRender abajo) para que se vea real.
      if (/fuego|flama/i.test(m.name || '')) {
        m.emissive = new THREE.Color(1, 1, 1); m.emissiveMap = m.map; m.lightMap = null;
        m.transparent = true; m.depthWrite = false; m.alphaTest = 0.02; m.side = THREE.DoubleSide;
        m.userData.fuegoBase = (CONFIG.fuego?.emision ?? 0.9) / (CONFIG.iluminacion?.exposicion || 1);
        m.emissiveIntensity = m.userData.fuegoBase; m.userData.fuegoDEC = true; m.needsUpdate = true;
        // escena.json → fuego.textura: llama cálida derivada (sin el humo azul de la foto), sin tocar el material de la librería
        if (CONFIG.fuego?.textura) {
          FUEGO_TEX.p = FUEGO_TEX.p || new THREE.TextureLoader().loadAsync(CONFIG.fuego.textura).then((t) => { t.flipY = false; t.colorSpace = THREE.SRGBColorSpace; t.wrapS = THREE.RepeatWrapping; return t; });
          FUEGO_TEX.p.then((t) => { m.map = t; m.emissiveMap = t; m.color.set(0xffffff); m.needsUpdate = true; }).catch(() => {});
        }
        const fase = Math.random() * 100;
        o.onBeforeRender = () => {
          const t = performance.now() / 1000 + fase;
          m.emissiveIntensity = m.userData.fuegoBase * (0.86 + 0.08 * Math.sin(t * 7.3) + 0.06 * Math.sin(t * 13.1 + 1.7));
        };
      }
      if (CONFIG.vidrio_simple && (m.transmission || 0) > 0) {
        // La transmisión real exige un render extra por cuadro: muy caro en Quest
        m.transmission = 0;
        m.transparent = true;
        // Mallorca 5 dic 2026: el visillo (velo de cortina) con 0.3 casi no se veía; en el 360 sí se lee como tela translúcida
        m.opacity = /cortina|velo|visillo|sheer|curtain/i.test(m.name || '') ? 0.72 : Math.min(m.opacity, 0.3);
        m.depthWrite = false;
        m.needsUpdate = true;
      }
    }
  });
  return { triangulos, mallas };
}

// ----------------------------------------------------------------------------
// Escena de prueba (si no existe el .glb)
// ----------------------------------------------------------------------------
function escenaDePrueba() {
  const g = new THREE.Group();
  g.name = 'EscenaPrueba';
  const mat = (nombre, color, extra = {}) => Object.assign(new THREE.MeshStandardMaterial({ color, roughness: 0.85, ...extra }), { name: nombre });
  const mMuro = mat('Muro', 0xe9e5dc);
  const mPiso = mat('Piso', 0xb9a88f);
  const mPasto = mat('Pasto', 0x7f9a63);
  const mEsc = mat('Escalera', 0x8a7766);
  const mVidrio = mat('Vidrio', 0x9fc6d6, { transparent: true, opacity: 0.25, roughness: 0.05, depthWrite: false });
  const mPuerta = mat('Puerta', 0x6b4f3a);
  const mMesa = mat('Mesa', 0x5c4a3c);
  const caja = (nombre, material, sx, sy, sz, x, y, z) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(sx, sy, sz), material);
    m.name = nombre; m.position.set(x, y, z); g.add(m); return m;
  };
  // Terreno exterior y piso del cuarto (6 × 8 m, interior x∈[-3,3], z∈[-4,4])
  caja('Terreno', mPasto, 40, 0.1, 40, 0, -0.05, 0);
  caja('Piso_Cuarto', mPiso, 6, 0.02, 8, 0, 0.01, 0);
  // Muros de 0.15 m de espesor y 2.8 m de alto (sin techo, para ver la plataforma)
  const H = 2.8, E = 0.15;
  caja('Muro_Norte', mMuro, 6 + 2 * E, H, E, 0, H / 2, -4 - E / 2);
  caja('Muro_Oeste', mMuro, E, H, 8, -3 - E / 2, H / 2, 0);
  caja('Muro_Este', mMuro, E, H, 8, 3 + E / 2, H / 2, 0);
  // Muro sur con vano de puerta de 0.90 × 2.10 m centrado en x = 0
  const anchoLado = (6 + 2 * E - 0.9) / 2;
  caja('Muro_Sur_A', mMuro, anchoLado, H, E, -0.45 - anchoLado / 2, H / 2, 4 + E / 2);
  caja('Muro_Sur_B', mMuro, anchoLado, H, E, 0.45 + anchoLado / 2, H / 2, 4 + E / 2);
  caja('Muro_Sur_Dintel', mMuro, 0.9, H - 2.1, E, 0, 2.1 + (H - 2.1) / 2, 4 + E / 2);
  // Hoja de puerta abierta a 45°: su nombre contiene PUERTA_ABIERTA, así que se atraviesa
  const puerta = caja('PUERTA_ABIERTA_Principal', mPuerta, 0.9, 2.1, 0.04, 0, 1.05, 4.3);
  puerta.geometry.translate(0.45, 0, 0); puerta.position.x = -0.45; puerta.rotation.y = -Math.PI / 4;
  // Escalera: 10 escalones de 0.18 m (huella 0.28) junto al muro este, sube hacia el norte
  for (let i = 0; i < 10; i++) {
    const alto = 0.18 * (i + 1);
    caja(`Escalon_${String(i + 1).padStart(2, '0')}`, mEsc, 1.0, alto, 0.28, 2.4, alto / 2, 1.2 - 0.14 - i * 0.28);
  }
  // Plataforma a 1.80 m (la altura del último escalón)
  const zIni = 1.2 - 2.8, zFin = -4;
  caja('Plataforma', mEsc, 2.0, 1.8, zIni - zFin, 1.9, 0.9, (zIni + zFin) / 2);
  // Barandal de vidrio en el borde oeste de la plataforma (debe bloquear)
  caja('Barandal_Vidrio', mVidrio, 0.02, 1.0, zIni - zFin, 0.91, 1.8 + 0.5, (zIni + zFin) / 2);
  // Muro de vidrio que divide el lado oeste del cuarto (debe bloquear)
  caja('Muro_Vidrio', mVidrio, 2.3, 2.8, 0.02, -3 + 1.15, 1.4, -1.0);
  // Referencias de escala: mesa de 0.75 m y una figura de 1.70 m
  caja('Mesa_075', mMesa, 1.6, 0.04, 0.9, -1.4, 0.73, 2.0);
  for (const [x, z] of [[-2.1, 1.65], [-0.7, 1.65], [-2.1, 2.35], [-0.7, 2.35]]) caja('Mesa_Pata', mMesa, 0.05, 0.71, 0.05, x, 0.355, z);
  const fig = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.2, 1.7, 24), mat('Referencia', 0xc9b28a));
  fig.name = 'REFERENCIA_170cm'; fig.position.set(-2.2, 0.85, -2.6); g.add(fig);
  return g;
}

// ----------------------------------------------------------------------------
// Carga
// ----------------------------------------------------------------------------
async function cargarConfig() {
  const url = new URL(RUTA_ESCENA, location.href);
  try {
    const r = await fetch(url, { cache: 'no-cache' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const json = await r.json();
    URL_BASE = new URL('.', url);
    return fusionar(CONFIG_BASE, json);
  } catch (e) {
    console.warn(`[config] no se pudo leer ${url.href} (${e.message}); se usa la configuración por defecto.`);
    return CONFIG_BASE;
  }
}

function cargarGLB(url) {
  const draco = new DRACOLoader();
  draco.setDecoderPath(CDN_DRACO);
  const cargador = new GLTFLoader();
  cargador.setDRACOLoader(draco);
  cargador.setMeshoptDecoder(MeshoptDecoder);
  const ktx2 = new KTX2Loader().setTranscoderPath('https://cdn.jsdelivr.net/npm/three@0.170.0/examples/jsm/libs/basis/').detectSupport(renderer);
  cargador.setKTX2Loader(ktx2);   // los GLB sin KTX2 cargan igual que antes
  if (PROG.activo) {
    // Carga progresiva: el GLB de entrada se baja por bajarBytes (con avance y Cache Storage) y se interpreta con parse
    return bajarBytes(url, (hecho, total) => {
      if (total) { const f = Math.min(1, hecho / total); UI.progreso(f); UI.estado(`Cargando modelo · ${Math.round(f * 100)} % · ${(hecho / 1048576).toFixed(1)} de ${(total / 1048576).toFixed(1)} MB`); }
      else { UI.progreso(null); UI.estado(`Cargando modelo… ${(hecho / 1048576).toFixed(1)} MB`); }
    }).then((buf) => new Promise((ok, mal) => cargador.parse(buf, new URL('.', url).href, (gltf) => { draco.dispose(); ok(gltf); }, (err) => { draco.dispose(); mal(err); })));
  }
  return new Promise((ok, mal) => {
    cargador.load(url, (gltf) => { draco.dispose(); ok(gltf); }, (ev) => {
      // Si el servidor comprime (gzip), "loaded" puede pasar de "total": se acota a 100 %
      if (ev.lengthComputable && ev.total) {
        const frac = Math.min(1, ev.loaded / ev.total);
        UI.progreso(frac);
        UI.estado(`Cargando modelo · ${Math.round(frac * 100)} % · ${(Math.min(ev.loaded, ev.total) / 1048576).toFixed(1)} de ${(ev.total / 1048576).toFixed(1)} MB`);
      } else {
        UI.progreso(null);
        UI.estado(`Cargando modelo… ${(ev.loaded / 1048576).toFixed(1)} MB`);
      }
    }, (err) => { draco.dispose(); mal(err); });
  });
}

async function iniciar() {
  CONFIG = await cargarConfig(); setTimeout(() => cargarElementos(), 1500);
  // En celular se usa la versión ligera si escena.json la declara: {"movil": {"glb": "...", "carpeta_lm": "lm_movil/"}}
  if (ES_MOVIL && CONFIG.movil) {
    if (CONFIG.movil.glb) CONFIG.glb = CONFIG.movil.glb;
    const c = CONFIG.movil.carpeta_lm;
    if (c) for (const juego of Object.keys(CONFIG.iluminacion.lightmaps || {})) {
      const m = CONFIG.iluminacion.lightmaps[juego];
      for (const k of Object.keys(m)) m[k] = m[k].replace(/^lm\//, c);
    }
    console.log('[movil] versión ligera:', CONFIG.glb);
  }
  prepararProgresiva();   // 13 dic 2026: entra ligero (escena.json → carga_progresiva) y sube la calidad en segundo plano
  $('tituloCarga').textContent = CONFIG.titulo;
  prepararPortada();
  document.title = `${CONFIG.titulo} · DEC Arquitectos`;

  let esPrueba = false;
  UI.estado('Cargando modelo…');
  if (SOLO_360 && CONFIG.renders_360) {
    // Modo «solo 360»: no se baja el modelo; abre directo en los renders (liga ligera para celular)
    modelo = new THREE.Group(); escena.add(modelo); prepararLuces(); aplicarPresetTiempoReal('dia');
    $('btnAyuda').onclick = () => $('ayuda').classList.toggle('visible');
    prepararMusica(); prepararSonidos(); prepararMenu(); prepararPlanos(); prepararNotas();
    if (ES_MOVIL) document.body.classList.add('movil');
    prepararRenders360();
    activarEntradas();
    UI.terminarCarga(CONFIG.titulo);
    prepararBotonVR();
    window.visorDEC = { THREE, renderer, escena, camara, rig, CONFIG, abrir360, cerrar360 };
    window.estadoTransicion = estadoTransicion;
    renderer.setAnimationLoop(cuadro);
    if (!CONFIG.portada) abrir360(0);
    return;
  }
  try {
    const urlGLB = new URL(PROG.activo ? PROG.cfg.glb_entrada : CONFIG.glb, URL_BASE).href;
    // 8 dic 2026: los lightmaps bajan EN PARALELO con el modelo (antes esperaban a que terminara el GLB)
    if (CONFIG.iluminacion.modo === 'horneada') window.__lmDia = cargarJuegoLM('dia');
    let gltf;
    try { gltf = await cargarGLB(urlGLB); }
    catch (e) {
      if (!PROG.activo) throw e;
      // Sin la entrada ligera: se carga como antes (GLB completo y luz completa)
      console.warn('[progresiva] no se pudo cargar la entrada; se carga el modelo completo:', e?.message || e);
      desactivarProgresiva();
      if (CONFIG.iluminacion.modo === 'horneada') window.__lmDia = cargarJuegoLM('dia');
      gltf = await cargarGLB(new URL(CONFIG.glb, URL_BASE).href);
    }
    modelo = gltf.scene;
    if (PROG.activo) PROG.gltf = gltf;
  } catch (e) {
    console.warn(`[modelo] no se pudo cargar "${CONFIG.glb}" (${e?.message || e}). Se genera la escena de prueba.`);
    modelo = escenaDePrueba();
    esPrueba = true;
    if (CONFIG.iluminacion.modo === 'horneada') CONFIG.iluminacion.modo = 'tiempo_real';
  }
  escena.add(modelo);
  UI.progreso(1);   // descarga terminada; lo que sigue se informa solo con texto

  UI.estado('Preparando materiales…');
  if (!esPrueba) { await piezasSinRehornear(modelo); parcharMuros(modelo); aplicarCarasMaterial(modelo); }
  const info = prepararMateriales(modelo);
  console.log(`[modelo] ${info.mallas} mallas, ${Math.round(info.triangulos).toLocaleString('es-MX')} triángulos${esPrueba ? ' (escena de prueba)' : ''}`);

  UI.estado('Calculando colisiones…');
  await new Promise((r) => setTimeout(r, 30));
  if (!esPrueba) prepararMoviles(modelo);   // muebles sueltos: lista blanca «moviles» de escena.json y acomodo guardado
  geomColision = construirColision(modelo);

  prepararLuces();
  ajustarEmisoresDEC(modelo);
  const il = CONFIG.iluminacion;
  if (il.modo === 'horneada') {
    UI.estado('Cargando iluminación…');
    registrarMallasLuz(modelo);
    await (window.__lmDia || cargarJuegoLM('dia', (f) => UI.estado(`Cargando iluminación · ${Math.round(f * 100)} %`)));
    aplicarLightmaps('dia');
    hayNoche = Object.keys(il.lightmaps?.noche || {}).length > 0;
  } else {
    aplicarPresetTiempoReal('dia');
    hayNoche = true;   // en tiempo real, noche = otro ajuste de luces
  }
  UI.estado('Listo');

  // Posición inicial
  const ini = CONFIG.inicio || CONFIG_BASE.inicio;
  const pos = new THREE.Vector3().fromArray(ini.pos);
  colocarUsuario(pos, pisoParaPunto(pos), ini.mirar ? new THREE.Vector3().fromArray(ini.mirar) : null);

  // Interfaz
  if (hayNoche) { $('btnLuz').style.display = ''; $('btnLuz').onclick = () => alternarLuz(); }
  if ((CONFIG.puntos || []).length) { $('btnPunto').style.display = ''; $('btnPunto').onclick = () => siguientePunto(); }
  $('btnAyuda').onclick = () => $('ayuda').classList.toggle('visible');
  prepararMusica(); prepararSonidos(); prepararMenu(); prepararVistasTecnicas(); prepararPlanos(); prepararNotas();
  if (ES_MOVIL && 'DeviceOrientationEvent' in window) { $('btnGiro').style.display = ''; $('btnGiro').onclick = () => alternarGiroscopio(); }
  if (ES_MOVIL) document.body.classList.add('movil');
  prepararRenders360(); prepararPuntos360();
  activarEntradas();
  UI.terminarCarga(CONFIG.titulo + (esPrueba ? ' · escena de prueba' : ''));
  if (esPrueba) UI.aviso('No se encontró el modelo: escena de prueba', 4000);
  prepararBotonVR();
  prepararHerramientas();   // 13 dic 2026: Medir, Mover, Marcar, Minimapa, Guardar vista, Grabar trayecto (panel en VR y en la PC)

  // Para pruebas automáticas y depuración en consola
  window.estadoTransicion = estadoTransicion;
  window.visorDEC = { THREE, renderer, escena, camara, rig, CONFIG, caminar, irAPunto, alternarLuz, lanzarRayo, abrir360, cerrar360,
    get modo360() { return modo360; }, get indice360() { return indice360; },
    get pisoY() { return pisoY; }, posCabeza: () => posCabeza().clone(), teclas, info, progresiva: PROG };

  renderer.setAnimationLoop(cuadro);
  PROG.tCaminar = performance.now();
  if (PROG.activo && !esPrueba) iniciarProgresiva();
}

// ----------------------------------------------------------------------------
// CARGA PROGRESIVA (regla DEC del 13 dic 2026, REGLAS.md). escena.json → "carga_progresiva" (lo escribe preparar_carga_progresiva.py):
//   entra con el GLB de entrada (misma geometría, texturas ≤ 128 px) y la luz reducida (≤ 10 MB) para caminar en segundos;
//   luego baja en segundo plano la luz y las texturas buenas, PRIMERO las de la zona donde estás (LUZ_<zona> bajo tus pies) y
//   después las demás por cercanía, y las cambia en su lugar. Las versiones bajas son los mismos KTX2 sin sus niveles grandes:
//   mismo color, misma exposición, mismo tono; el cambio no se nota. Celular (táctil o poca memoria): se queda en la media
//   (texturas ≤ 512, luz 2K). PC y Quest: la completa. Todo se guarda en Cache Storage (la segunda vez abre al instante).
//   ?progresiva=0 carga como antes; ?calidad=media|alta fuerza el nivel.
// ----------------------------------------------------------------------------
const CACHE_PROG = 'dec-progresiva-v1';
const PROG = { activo: false, cfg: null, nivel: 'alta', gltf: null, srcAImg: new Map(), cola: [], enCurso: 0, hechas: 0, total: 0,
  bajadosB: 0, deCacheB: 0, tInicio: performance.now(), tCaminar: 0, tCompleta: 0, zona: null, zonas: new Map(), lmFinal: {}, urls: new Set(), errores: 0 };

function prepararProgresiva() {
  const c = CONFIG.carga_progresiva;
  if (!c || !c.glb_entrada || PARAMS.get('progresiva') === '0' || SOLO_360) return;
  if (ES_MOVIL && CONFIG.movil?.glb) { console.info('[progresiva] celular con «movil» propio en escena.json: se usa ese'); return; }
  if (CONFIG.iluminacion?.modo !== 'horneada') return;
  const memBaja = !ES_VISOR_VR && navigator.deviceMemory && navigator.deviceMemory <= 2;
  PROG.nivel = PARAMS.get('calidad') === 'media' || PARAMS.get('calidad') === 'alta' ? PARAMS.get('calidad') : (ES_MOVIL || memBaja ? 'media' : 'alta');
  PROG.activo = true; PROG.cfg = c;
  PROG.urls.add(new URL(c.glb_entrada, URL_BASE).href);
  // Luz: se arranca con la «entrada»; la final es la completa (PC y Quest) o la media (celular)
  const dia = CONFIG.iluminacion.lightmaps?.dia || {};
  for (const [k, ruta] of Object.entries(dia)) {
    const v = c.lightmaps?.dia?.[k] || {};
    const final = PROG.nivel === 'media' && v.media ? v.media : ruta;
    PROG.lmFinal[k] = final;
    PROG.urls.add(new URL(final, URL_BASE).href);
    if (v.entrada) { dia[k] = v.entrada; PROG.urls.add(new URL(v.entrada, URL_BASE).href); }
    else dia[k] = final;
  }
  console.info(`[progresiva] activa · nivel final «${PROG.nivel}» (${ES_VISOR_VR ? 'visor VR' : ES_MOVIL ? 'celular' : 'PC'}) · entrada ${c.mb?.entrada_mb ?? '?'} MB`);
}
function desactivarProgresiva() {
  const dia = CONFIG.iluminacion.lightmaps?.dia || {};
  for (const k of Object.keys(PROG.lmFinal)) dia[k] = PROG.lmFinal[k];
  PROG.activo = false;
}

// Baja un archivo con Cache Storage (si hay service worker propio, él ya guarda: no se duplica)
async function bajarBytes(url, alAvanzar) {
  let c = null;
  const usarCache = 'caches' in window && window.isSecureContext && !navigator.serviceWorker?.controller;
  if (usarCache) {
    try {
      c = await caches.open(CACHE_PROG);
      const g = await c.match(url);
      if (g) { const b = await g.arrayBuffer(); PROG.deCacheB += b.byteLength; alAvanzar?.(b.byteLength, b.byteLength); return b; }
    } catch { c = null; }
  }
  const r = await fetch(url);
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
  const total = Number(r.headers.get('content-length')) || 0;
  let buf;
  if (alAvanzar && r.body) {
    const lector = r.body.getReader(), trozos = []; let n = 0;
    for (;;) { const { done, value } = await lector.read(); if (done) break; trozos.push(value); n += value.length; alAvanzar(n, total); }
    const u = new Uint8Array(n); let o = 0; for (const t of trozos) { u.set(t, o); o += t.length; }
    buf = u.buffer;
  } else buf = await r.arrayBuffer();
  PROG.bajadosB += buf.byteLength;
  if (c) c.put(url, new Response(buf.slice(0), { headers: { 'content-type': r.headers.get('content-type') || 'application/octet-stream' } })).catch(() => {});
  return buf;
}
function ktx2DeBytes(url) {
  return bajarBytes(url).then((b) => new Promise((ok, mal) => ktx2DEC().parse(b, ok, mal)));
}

const SLOTS_TEX = ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap', 'alphaMap', 'sheenColorMap', 'sheenRoughnessMap',
  'specularColorMap', 'specularIntensityMap', 'transmissionMap', 'thicknessMap', 'anisotropyMap', 'clearcoatMap', 'clearcoatNormalMap', 'clearcoatRoughnessMap'];
function iniciarProgresiva() {
  const P = PROG, c = P.cfg, json = P.gltf.parser.json;
  // textura de three (su Source) → índice de imagen del GLB
  for (const [obj, ref] of P.gltf.parser.associations) {
    if (!obj?.isTexture || ref?.textures === undefined) continue;
    const td = json.textures?.[ref.textures]; if (!td) continue;
    const img = td.extensions?.KHR_texture_basisu?.source ?? td.source;
    if (img !== undefined) P.srcAImg.set(obj.source, img);
  }
  // zonas: caja y texturas de cada malla de luz
  const mallaAClave = new Map();
  for (const { malla, clave } of mallasLuz) mallaAClave.set(malla, clave);
  const imgsZona = new Map();
  modelo.updateMatrixWorld(true);
  modelo.traverse((o) => {
    if (!o.isMesh) return;
    let clave = mallaAClave.get(o) || null;
    const k = clave || '_sin_zona';
    if (!P.zonas.has(k)) P.zonas.set(k, { clave: k, caja: new THREE.Box3() });
    if (clave) P.zonas.get(k).caja.expandByObject(o);
    for (const m of materialesDe(o)) for (const s of SLOTS_TEX) {
      const i = m?.[s] ? P.srcAImg.get(m[s].source) : undefined;
      if (i === undefined) continue;
      if (!imgsZona.has(i)) imgsZona.set(i, new Set());
      imgsZona.get(i).add(k);
    }
  });
  P.mallaAClave = mallaAClave;
  // cola: luz y texturas que mejoran
  const dia = CONFIG.iluminacion.lightmaps?.dia || {};
  for (const [k, final] of Object.entries(P.lmFinal)) {
    if (dia[k] === final) continue;
    P.cola.push({ tipo: 'lm', clave: k, zonas: new Set([normalizar(k)]), url: new URL(final, URL_BASE).href, ruta: final });
  }
  for (const t of c.texturas || []) {
    const ruta = P.nivel === 'media' && t.media ? t.media : t.alta;
    P.urls.add(new URL(ruta, URL_BASE).href);
    P.cola.push({ tipo: 'tex', img: t.imagen, zonas: imgsZona.get(t.imagen) || new Set(['_sin_zona']), url: new URL(ruta, URL_BASE).href });
  }
  P.total = P.cola.length;
  console.info(`[progresiva] ${P.total} mejoras en cola (${P.cola.filter((x) => x.tipo === 'lm').length} de luz) · ${P.srcAImg.size} texturas ligadas a su imagen`);
  for (let i = 0; i < 3; i++) siguienteProgresiva();
}
// Zona donde está el usuario: la malla de luz bajo sus pies; si es «resto» o nada, la caja más chica que lo contiene
function zonaUsuario() {
  const P = PROG, c = posCabeza(new THREE.Vector3());
  let z = null;
  const hit = lanzarRayo(c, ABAJO, 6);
  const m = hit ? mallaDeGolpe(hit) : null;
  const k = m ? P.mallaAClave.get(m) : null;
  if (k && !/resto/.test(k)) z = k;
  if (!z) {
    let mejor = Infinity;
    for (const [clave, zona] of P.zonas) {
      if (clave === '_sin_zona' || /resto/.test(clave) || zona.caja.isEmpty()) continue;
      const b = zona.caja;
      if (c.x < b.min.x || c.x > b.max.x || c.z < b.min.z || c.z > b.max.z) continue;
      const area = (b.max.x - b.min.x) * (b.max.z - b.min.z);
      if (area < mejor) { mejor = area; z = clave; }
    }
  }
  return z || k;
}
function rangoProgresiva(item, zona, c) {
  let r = Infinity;
  for (const k of item.zonas) {
    let v;
    if (k === zona) v = 0;
    else if (/resto/.test(k)) v = 1;
    else if (k === '_sin_zona') v = 1000;
    else { const b = PROG.zonas.get(k)?.caja; v = 2 + (b && !b.isEmpty() ? b.distanceToPoint(c) : 500); }
    r = Math.min(r, v);
  }
  return r + (item.tipo === 'lm' ? 0 : 0.5);   // en la misma zona, primero la luz
}
function siguienteProgresiva() {
  const P = PROG;
  if (!P.cola.length) {
    if (!P.enCurso && !P.tCompleta) terminarProgresiva();
    return;
  }
  const zona = zonaUsuario(), c = posCabeza(new THREE.Vector3());
  if (zona !== P.zona) { P.zona = zona; console.info('[progresiva] zona del usuario:', zona); }
  let mejor = 0, rm = Infinity;
  P.cola.forEach((it, i) => { const r = rangoProgresiva(it, zona, c); if (r < rm) { rm = r; mejor = i; } });
  const it = P.cola.splice(mejor, 1)[0];
  P.enCurso++;
  ktx2DeBytes(it.url).then((t) => {
    if (it.tipo === 'lm') cambiarLightmap(it, t); else cambiarTextura(it.img, t);
  }).catch((e) => { P.errores++; console.warn('[progresiva] no se pudo mejorar', it.url, e?.message || e); })
    .finally(() => { P.enCurso--; P.hechas++; siguienteProgresiva(); });
}
// Cambia una textura vieja por la nueva en materiales vivos, en las fotos del panel Material y en los lightmaps
function sustituirEnTodo(viejaANueva) {
  modelo.traverse((o) => {
    if (!o.isMesh) return;
    for (const m of materialesDe(o)) {
      if (!m) continue;
      for (const s of [...SLOTS_TEX, 'lightMap']) { const n = m[s] && viejaANueva.get(m[s]); if (n) m[s] = n; }
    }
  });
  if (MAT.grupos) for (const g of MAT.grupos.values()) for (const f of g.orig.values()) for (const s of [...SLOTS_TEX, 'lightMap']) {
    const n = f[s] && viejaANueva.get(f[s]); if (n) f[s] = n;
  }
  for (const v of viejaANueva.keys()) v.dispose();
}
function cambiarTextura(img, nt) {
  const memo = new Map();
  const visto = (t) => {
    if (!t || PROG.srcAImg.get(t.source) !== img || memo.has(t)) return;
    const n = t.clone();   // conserva colorSpace, wrap, repeat/offset (KHR_texture_transform), canal UV y filtros
    n.source = nt.source; n.mipmaps = nt.mipmaps; n.format = nt.format; n.type = nt.type; n.generateMipmaps = false;
    if (nt.mipmaps.length <= 1 && n.minFilter !== THREE.LinearFilter && n.minFilter !== THREE.NearestFilter) n.minFilter = THREE.LinearFilter;
    n.needsUpdate = true;
    memo.set(t, n);
  };
  modelo.traverse((o) => { if (o.isMesh) for (const m of materialesDe(o)) if (m) for (const s of SLOTS_TEX) visto(m[s]); });
  if (MAT.grupos) for (const g of MAT.grupos.values()) for (const f of g.orig.values()) for (const s of SLOTS_TEX) visto(f[s]);
  PROG.srcAImg.set(nt.source, img);
  sustituirEnTodo(memo);
}
function cambiarLightmap(it, t) {
  const il = CONFIG.iluminacion, k = normalizar(it.clave);
  t.channel = 1; t.flipY = false;
  t.colorSpace = il.lightmap_srgb ? THREE.SRGBColorSpace : THREE.LinearSRGBColorSpace;
  t.anisotropy = Math.min(4, renderer.capabilities.getMaxAnisotropy()); t.needsUpdate = true;
  const vieja = texturasLM.dia.get(k);
  texturasLM.dia.set(k, t);
  CONFIG.iluminacion.lightmaps.dia[it.clave] = it.ruta;
  if (vieja && vieja !== t) sustituirEnTodo(new Map([[vieja, t]]));
}
async function terminarProgresiva() {
  const P = PROG;
  P.tCompleta = performance.now();
  const s = (ms) => (ms / 1000).toFixed(1);
  console.info(`[progresiva] calidad ${P.nivel} completa · caminar a los ${s(P.tCaminar - P.tInicio)} s · completa a los ${s(P.tCompleta - P.tInicio)} s · ` +
    `${(P.bajadosB / 1e6).toFixed(1)} MB bajados de la red, ${(P.deCacheB / 1e6).toFixed(1)} MB del equipo${P.errores ? ` · ${P.errores} errores` : ''}`);
  // Limpia del equipo las versiones viejas de este recorrido (otra ?v=)
  try {
    if (!('caches' in window)) return;
    const c = await caches.open(CACHE_PROG);
    const base = URL_BASE.href;
    for (const req of await c.keys()) if (req.url.startsWith(base) && !P.urls.has(req.url)) await c.delete(req);
  } catch { /* nada */ }
}

// ----------------------------------------------------------------------------
// Música de fondo opcional (escena.json: "musica": "musica.mp3", "musica_volumen": 0.25)
// Arranca con el primer toque o clic (los navegadores y las Quest no dejan sonar sin un gesto),
// entra con fundido, se repite y se silencia con el botón «Música» o con Y del control izquierdo.
// ----------------------------------------------------------------------------
// Web Audio (no <audio>): en las Quest el elemento de audio de la página no sonaba al entrar a VR
// (REV1 y REV2 de David, 15 nov 2026). El contexto se crea y reanuda dentro de un gesto (toque, clic,
// «Entrar a VR» o el gatillo del control en VR) y el fundido lo hace el reloj de audio, no la página.
let audioCtx = null, ganancia = null, bufferMusica = null, fuenteMusica = null, musicaActiva = true;
const volMusica = () => CONFIG.musica_volumen ?? 0.2;
let gananciaGeneral = null, gananciaEfectos = null;
function asegurarAudio() {
  if (!audioCtx) {
    const C = window.AudioContext || window.webkitAudioContext; if (!C) return false;
    audioCtx = new C();
    gananciaGeneral = audioCtx.createGain(); gananciaGeneral.gain.value = sonidoActivo ? 1 : 0; gananciaGeneral.connect(audioCtx.destination);
    ganancia = audioCtx.createGain(); ganancia.gain.value = 0; ganancia.connect(gananciaGeneral);
    gananciaEfectos = audioCtx.createGain(); gananciaEfectos.gain.value = volEfectos(); gananciaEfectos.connect(gananciaGeneral);
    cargarSonidos();
  }
  if (audioCtx.state !== 'running') audioCtx.resume().catch(() => {});
  return true;
}

// ----------------------------------------------------------------------------
// Sonidos de transición (David, 19 y 20 nov 2026)
// - Del recorrido al 360 (parado en el logo DEC): «whoosh». Entre 360: acento más discreto o nada.
// - Teletransportes dentro del 3D: sin sonido.
// - Volumen ~30 % (escena.json "transiciones": {"volumen": 0.3}); botón «Sonido» (y Y del control izq. en VR) silencia todo.
// - Opciones (20 nov, numeradas para que David elija): "transiciones": {"entrada": 1-4, "paso": 1-3, "probar_opciones": true}
//   Entrada: 1 Whoosh grave (el que aprobó; Epidemic «Short, Deep, Dry») · 2 Barrido digital · 3 Whoosh con brillo ·
//   4 Pulso tecnológico (2-4 sintetizados por DEC, generar_sonidos.py). Entre 360: 1 whoosh suave (versión corta de la
//   entrada elegida) · 2 blip tecnológico · 3 sin sonido. También por liga: ?entrada=3&paso=2&musica=2.
//   Con probar_opciones: botones «Entrada N/4», «Entre 360 N/3» y «Música N/3»; en el Quest, X = entrada,
//   grip izquierdo = entre 360, gatillo izquierdo = música, clic del joystick izquierdo = música sí/no.
// ----------------------------------------------------------------------------
const TRANS = () => CONFIG.transiciones || {};
const volEfectos = () => TRANS().volumen ?? 0.3;
let sonidoActivo = true;
try { sonidoActivo = localStorage.getItem('dec_sonido') !== 'no'; } catch { /* sin almacenamiento */ }
const NOMBRES_ENTRADA = ['Whoosh grave', 'Barrido digital', 'Whoosh con brillo', 'Pulso tecnológico'];
const NOMBRES_PASO = ['Whoosh suave', 'Blip tecnológico', 'Sin sonido'];
// Elegidas por David el 20 nov 2026 (prueba /transiciones/): entrada 1 (whoosh grave), entre 360 la 2 (blip), música la 2 (piano suave)
const opcionSonido = { entrada: 1, paso: 2 };
const ARCHIVOS_SONIDO = ['entrada_1', 'entrada_2', 'entrada_3', 'entrada_4', 'suave_1', 'suave_2', 'suave_3', 'suave_4', 'blip'];
const buffersSonido = {};
function cargarSonidos() {
  for (const k of ARCHIVOS_SONIDO) {
    if (buffersSonido[k]) continue;
    buffersSonido[k] = 'cargando';
    fetch(new URL(`sonidos/${k}.mp3?v=20261120`, location.href).href).then((r) => r.arrayBuffer())
      .then((b) => audioCtx.decodeAudioData(b)).then((buf) => {
        buffersSonido[k] = buf;
        // si se pidió este sonido mientras cargaba (primer toque directo a un 360 en el celular), suena ya, si aún va a tiempo
        if (sonidoPendiente && sonidoPendiente.k === k && performance.now() - sonidoPendiente.t < 700) { sonidoPendiente = null; tocarBuffer(buf); }
      })
      .catch((e) => { delete buffersSonido[k]; console.warn('[sonido]', k, e); });
  }
}
function archivoSonido(tipo) {
  if (tipo === 'entrada') return `entrada_${opcionSonido.entrada}`;
  return [`suave_${opcionSonido.entrada}`, 'blip', null][opcionSonido.paso - 1];
}
function sonar(tipo) {
  if (!sonidoActivo || !audioCtx) return;
  if (audioCtx.state !== 'running') audioCtx.resume().catch(() => {});
  const k = archivoSonido(tipo); if (!k) return;
  const buf = buffersSonido[k];
  if (buf === 'cargando') { sonidoPendiente = { k, t: performance.now() }; return; }
  if (buf) tocarBuffer(buf);
}
let sonidoPendiente = null;
function tocarBuffer(buf) { const s = audioCtx.createBufferSource(); s.buffer = buf; s.connect(gananciaEfectos); s.start(); }
// 14 dic 2026 (Arquitecto DEC): «júntalos en uno, solamente música on, música off». Un solo botón apaga y prende todo (música y efectos).
function textoSonido() { return sonidoActivo ? 'Música: on' : 'Música: off'; }
function alternarSonido() {
  sonidoActivo = !sonidoActivo;
  try { localStorage.setItem('dec_sonido', sonidoActivo ? 'si' : 'no'); } catch { /* nada */ }
  if (asegurarAudio()) {
    const t = audioCtx.currentTime, g = gananciaGeneral.gain;
    g.cancelScheduledValues(t); g.setValueAtTime(g.value, t); g.linearRampToValueAtTime(sonidoActivo ? 1 : 0, t + 0.3);
  }
  $('btnSonido').textContent = textoSonido();
  mostrarLetrero(sonidoActivo ? 'Música: on' : 'Música: off', 1.2);
}
function anunciar(txt) { mostrarLetrero(txt, 3); UI.aviso(txt, 3000); }
function rotulosOpciones() {
  if (!$('btnOpEntrada')) return;
  $('btnOpEntrada').textContent = `Entrada ${opcionSonido.entrada}/4`;
  $('btnOpPaso').textContent = `Entre 360 ${opcionSonido.paso}/3`;
  if (opcionesMusica().length) $('btnOpMusica').textContent = `Música ${opcionMusica + 1}/${opcionesMusica().length}`;
}
function ciclarEntrada() {
  if (!TRANS().probar_opciones) return;
  opcionSonido.entrada = opcionSonido.entrada % 4 + 1; rotulosOpciones();
  anunciar(`Entrada ${opcionSonido.entrada}: ${NOMBRES_ENTRADA[opcionSonido.entrada - 1]}`);
  asegurarAudio(); sonar('entrada');
}
function ciclarPaso() {
  if (!TRANS().probar_opciones) return;
  opcionSonido.paso = opcionSonido.paso % 3 + 1; rotulosOpciones();
  anunciar(`Entre 360 ${opcionSonido.paso}: ${NOMBRES_PASO[opcionSonido.paso - 1]}`);
  asegurarAudio(); sonar('paso');
}
function prepararSonidos() {
  const T = TRANS();
  const num = (v, max) => { const n = parseInt(v, 10); return n >= 1 && n <= max ? n : null; };
  opcionSonido.entrada = num(PARAMS.get('entrada'), 4) ?? num(T.entrada, 4) ?? 1;
  opcionSonido.paso = num(PARAMS.get('paso'), 3) ?? num(T.paso, 3) ?? 2;
  const b = $('btnSonido'); b.style.display = ''; b.textContent = textoSonido();
  b.onclick = (e) => { e.stopPropagation(); alternarSonido(); };
  if (T.probar_opciones) {
    $('btnOpEntrada').style.display = ''; $('btnOpEntrada').onclick = (e) => { e.stopPropagation(); ciclarEntrada(); };
    $('btnOpPaso').style.display = ''; $('btnOpPaso').onclick = (e) => { e.stopPropagation(); ciclarPaso(); };
    if (opcionesMusica().length > 1) { $('btnOpMusica').style.display = ''; $('btnOpMusica').onclick = (e) => { e.stopPropagation(); ciclarMusica(); }; }
    rotulosOpciones();
  }
  // El audio solo arranca dentro de un gesto (toque, clic, tecla, «Entrar a VR» o gatillo en VR)
  ['pointerdown', 'keydown', 'touchstart'].forEach((ev) => window.addEventListener(ev, () => asegurarAudio(), { capture: true }));
  window.estadoSonido = () => ({ contexto: audioCtx?.state ?? 'sin crear', activo: sonidoActivo, opcion: { ...opcionSonido },
    cargados: Object.keys(buffersSonido).filter((k) => buffersSonido[k] !== 'cargando') });
}

// Música de fondo (20 nov 2026): "musica": "x.mp3" o "musica_opciones": [{"archivo", "nombre"}], "musica_volumen": 0.2.
// Entra con fundido de 2 s en el primer toque, se repite sin corte (las pistas traen el lazo hecho, preparar_musica.py),
// «Música: sí/no» se recuerda (también entre 360 y al volver), y con probar_opciones se elige entre las pistas.
// Sin "musica" en escena.json suena la música DEC elegida por David (musica/musica_dec.mp3, junto al visor); "musica": false la quita.
const opcionesMusica = () => CONFIG.musica === false ? [] : CONFIG.musica_opciones?.length ? CONFIG.musica_opciones
  : [{ archivo: CONFIG.musica || 'musica/musica_dec.mp3', nombre: 'Música' }];
let opcionMusica = 0;
const buffersMusica = {};
function fundirMusica(meta, ms = 2000) {
  if (!ganancia) return;
  const t = audioCtx.currentTime, g = ganancia.gain;
  g.cancelScheduledValues(t); g.setValueAtTime(g.value, t); g.linearRampToValueAtTime(meta, t + ms / 1000);
}
async function arrancarMusica() {
  const L = opcionesMusica(); if (!L.length || !musicaActiva) return;
  if (!asegurarAudio()) return;                 // esta parte corre dentro del gesto
  if (fuenteMusica) { fundirMusica(volMusica(), 1500); return; }
  const i = opcionMusica;
  try {
    if (!buffersMusica[i]) {
      buffersMusica[i] = 'cargando';
      const r = await fetch(new URL(L[i].archivo, URL_BASE).href);
      buffersMusica[i] = await audioCtx.decodeAudioData(await r.arrayBuffer());
    }
    if (fuenteMusica || buffersMusica[i] === 'cargando' || i !== opcionMusica || !musicaActiva) return;
    fuenteMusica = audioCtx.createBufferSource(); fuenteMusica.buffer = buffersMusica[i]; fuenteMusica.loop = true;
    fuenteMusica.connect(ganancia); ganancia.gain.setValueAtTime(0, audioCtx.currentTime); fuenteMusica.start();
    fundirMusica(volMusica(), 2000);
  } catch (e) { delete buffersMusica[i]; console.warn('[musica] no se pudo reproducir', e); }
}
function pararMusica(ms = 800) {
  if (!fuenteMusica) return;
  const f = fuenteMusica; fuenteMusica = null;
  fundirMusica(0, ms); try { f.stop(audioCtx.currentTime + ms / 1000 + 0.05); } catch { /* ya parada */ }
}
function textoMusica() { return musicaActiva ? 'Música: sí' : 'Música: no'; }
function alternarMusica() {
  if (!opcionesMusica().length) return;
  musicaActiva = !musicaActiva;
  try { localStorage.setItem('dec_musica', musicaActiva ? 'si' : 'no'); } catch { /* nada */ }
  if (musicaActiva) arrancarMusica(); else pararMusica();
  $('btnMusica').textContent = textoMusica();
  mostrarLetrero(musicaActiva ? 'Música' : 'Sin música', 1.2);
}
function ciclarMusica() {
  const L = opcionesMusica(); if (!TRANS().probar_opciones || L.length < 2) return;
  opcionMusica = (opcionMusica + 1) % L.length; rotulosOpciones();
  anunciar(`Música ${opcionMusica + 1}: ${L[opcionMusica].nombre}`);
  if (!musicaActiva) { musicaActiva = true; $('btnMusica').textContent = textoMusica(); }
  pararMusica(600); setTimeout(arrancarMusica, 650);
}
// Control izquierdo en VR (20 nov 2026): X = entrada, grip = entre 360, gatillo = pista de música (estos tres solo con
// probar_opciones), clic del joystick = música sí/no. Y sigue siendo «sonido sí/no» (en cada modo, fuera de aquí).
function controlesSonidoVR(izq) {
  if (pulsado(izq, 4)) { if (TRANS().probar_opciones) ciclarEntrada(); else alternarPanelVR(); }   // X: minimizar / restaurar el panel (13 dic 2026)
  if (pulsado(izq, 1) && !control('right')?.userData.fuente.gamepad.buttons[1]?.pressed) ciclarPaso();   // los dos grips = Calibrar piso
  if (pulsado(izq, 0)) ciclarMusica();
  if (pulsado(izq, 3)) alternarSonido();   // clic del joystick = Música on/off (igual que Y)
}
function prepararMusica() {
  const L = opcionesMusica(); if (!L.length) return;
  try { musicaActiva = localStorage.getItem('dec_musica') !== 'no'; } catch { /* sin almacenamiento */ }
  const n = parseInt(PARAMS.get('musica'), 10);
  if (n >= 1 && n <= L.length) opcionMusica = n - 1;
  // el botón «Música» separado ya no se muestra: «btnSonido» (Música: on/off) controla todo
  const b = $('btnMusica'); b.style.display = 'none';
  ['pointerdown', 'keydown', 'touchstart'].forEach((ev) => window.addEventListener(ev, () => arrancarMusica(), { capture: true }));
  window.estadoMusica = () => ({ contexto: audioCtx?.state ?? 'sin crear', volumen: ganancia ? +ganancia.gain.value.toFixed(3) : 0,
    sonando: !!fuenteMusica, activa: musicaActiva, opcion: opcionMusica + 1,
    duracion: buffersMusica[opcionMusica]?.duration ?? null });
}

// ----------------------------------------------------------------------------
// Vistas técnicas (David, 22 nov 2026): apagar los muebles para ver qué hay detrás (contactos detrás de la tele o del bar)
// y resaltar en naranja las instalaciones (contactos, apagadores, salidas). Sin geometría extra: solo visibilidad y material.
// Capa de cada pieza: extras.capa del GLB si la cadena la marcó (fase 2); si no, por nombre (ArchiCAD = «.ARQ»/«.EST»).
// Botones «Muebles» e «Instalaciones»; en el Quest, clic del joystick DERECHO: todo → sin muebles → + instalaciones → todo.
// ----------------------------------------------------------------------------
const VT = { muebles: [], inst: [], sinMuebles: false, resaltar: false, originales: new Map(), mat: null };
const RX_INST = /^(CONTACTO|APAGADOR|ELEC|SALIDA|DATOS|TOMA)(?:[._ \-]|$)/i;
const RX_LUZ = /(CANDIL|COLGANTE|RIEL|SPOT|FOCO|LUMINARIA|ARBOTANTE|^V3[._]|^LUZ|LAMPARA_CABLE|LAMPARA_COLG)/i;
const RX_MUEBLE_ARQ = /^MUEBLES/i;   // cocina, clósets y sanitarios de ArchiCAD: en la vista técnica también se apagan
const RX_ARQ = /\.(ARQ|EST)\b|_ARQ\b|^(MUROS?|FIRME|MURETE|LOSA|TABLAROCA|ESCALERA|JARDIN|JARDINERA|BARANDAL(ES)?|CRISTAL|CANCEL|VENTANA|PUERTA|DOMO|PLAFON|TERRENO|CELOSIA|HERRERIA|PERGOLADO|GRANITO|IPR|BANQUETA|CUBIERTA|CASTILLOS|TERR_|JACUZZI)/i;
const GENERICO = /^(Cube|Plane|Cylinder|Sphere|Mesh|Object|Circle|Base|\d+)([._]\d+)?$/i;
function capaVisor(o) {
  for (let x = o, k = 0; x && k < 3; x = x.parent, k++) if (x.userData?.capa) return x.userData.capa;
  let n = o.name || '';
  if (GENERICO.test(n) && o.parent && o.parent !== modelo) n = o.parent.name || n;
  if (RX_INST.test(n)) return 'instalaciones';
  if (RX_LUZ.test(n)) return 'lamparas';
  if (RX_MUEBLE_ARQ.test(n)) return 'muebles';
  if (RX_ARQ.test(n)) return 'arquitectura';
  return 'muebles';
}
function ponerVistaTecnica() {
  for (const o of VT.muebles) o.visible = !VT.sinMuebles;
  if (!VT.mat) VT.mat = new THREE.MeshStandardMaterial({ color: 0xBB552F, emissive: 0xBB552F, emissiveIntensity: 1.6, roughness: 0.5 });
  for (const o of VT.inst) {
    if (!VT.originales.has(o)) VT.originales.set(o, o.material);
    o.material = VT.resaltar ? VT.mat : VT.originales.get(o);
  }
  const b1 = $('btnMuebles'), b2 = $('btnInstalaciones');
  if (b1) b1.textContent = VT.sinMuebles ? 'Muebles: off' : 'Muebles: on';
  if (b2) { b2.textContent = VT.resaltar ? 'Instalaciones: resaltadas' : 'Instalaciones'; b2.classList.toggle('principal', VT.resaltar); }
  const horneado = Object.keys(CONFIG.iluminacion?.lightmaps?.dia || {}).length > 0;
  const ley = $('leyendaTecnica');
  if (ley) {
    ley.hidden = !(VT.sinMuebles || VT.resaltar);
    ley.textContent = 'Vista técnica' + (VT.sinMuebles ? ' · sin muebles' + (horneado ? ' (quedan sus sombras horneadas)' : '') : '') + (VT.resaltar ? ' · instalaciones en naranja' : '');
  }
}
function ciclarVistaTecnica() {
  if (!VT.muebles.length && !VT.inst.length) return;
  const paso = !VT.sinMuebles ? 1 : (!VT.resaltar && VT.inst.length ? 2 : 0);
  VT.sinMuebles = paso >= 1; VT.resaltar = paso === 2; ponerVistaTecnica();
  mostrarLetrero(['Vista completa', 'Vista técnica · sin muebles', 'Vista técnica · instalaciones en naranja'][paso], 2.5);
}
// muebles_unidos: horneados junto con su cuarto, no se pueden apagar; sin botón «Muebles» (Arquitecto DEC, 28 dic 2026)
function prepararVistasTecnicas() {
  if (CONFIG.botones_ocultos?.length) document.head.appendChild(document.createElement('style')).textContent = `${CONFIG.botones_ocultos.map((id) => '#' + id).join(',')}{display:none!important}`;
  if (!modelo) return;
  modelo.traverse((o) => { if (!o.isMesh) return; const c = capaVisor(o); if (c === 'muebles' || c === 'deco' || c === 'fijos') { if (!CONFIG.iluminacion?.muebles_unidos) VT.muebles.push(o); } else if (c === 'instalaciones') VT.inst.push(o); });
  console.info('[vista técnica] muebles', VT.muebles.length, '· instalaciones', VT.inst.length);
  if (VT.muebles.length) { const b = $('btnMuebles'); b.style.display = ''; b.onclick = (e) => { e.stopPropagation(); VT.sinMuebles = !VT.sinMuebles; ponerVistaTecnica(); }; }
  try { prepararIluminacionPC(); } catch (e) { console.warn('[iluminación]', e.message); }
  if (VT.inst.length) { const b = $('btnInstalaciones'); b.style.display = ''; b.onclick = (e) => { e.stopPropagation(); VT.resaltar = !VT.resaltar; ponerVistaTecnica(); }; }
  window.estadoVistaTecnica = () => ({ muebles: VT.muebles.length, instalaciones: VT.inst.length, sinMuebles: VT.sinMuebles, resaltar: VT.resaltar,
    ocultos: VT.muebles.filter((o) => !o.visible).length, resaltadas: VT.inst.filter((o) => o.material === VT.mat).length });
}

// ----------------------------------------------------------------------------
// Botón "Entrar a VR"
// ----------------------------------------------------------------------------
let sesionXR = null;
async function prepararBotonVR() {
  const btn = $('btnVR');
  const noDisponible = (txt) => { btn.textContent = txt; btn.disabled = true; btn.classList.remove('principal'); };
  if (!('xr' in navigator)) return noDisponible(window.isSecureContext ? 'VR no disponible en este navegador' : 'VR requiere HTTPS');
  let ok = false;
  try { ok = await navigator.xr.isSessionSupported('immersive-vr'); } catch { ok = false; }
  if (!ok) { if (ES_MOVIL) { btn.style.display = 'none'; return; } return noDisponible('Este equipo no tiene visor de VR'); }
  btn.disabled = false;
  btn.textContent = 'Entrar a VR';
  prepararBotonPiso();
  const bp = $('btnEntrarVR');
  if (bp) { bp.style.display = ''; bp.classList.add('principal'); $('btnEntrarCasa').classList.remove('principal');
    bp.onclick = (e) => { e.stopPropagation(); UI.retirarPortada(); btn.onclick(); }; }
  btn.onclick = async () => {
    if (sesionXR) { sesionXR.end(); return; }
    asegurarAudio(); arrancarMusica();
    try {
      const s = await navigator.xr.requestSession('immersive-vr', { optionalFeatures: ['local-floor', 'bounded-floor', 'hand-tracking'] });   // 13 dic 2026: manos (Medir, Mover, Marcar) sin quitar los controles
      s.addEventListener('end', alTerminarVR);
      s.addEventListener('selectstart', () => { asegurarAudio(); arrancarMusica(); });   // el gatillo en VR cuenta como gesto para el audio
      await renderer.xr.setSession(s);
      sesionXR = s;
      iniciarAjustePiso();   // aplica la corrección del piso guardada en este aparato (Calibrar piso)
      btn.textContent = 'Salir de VR';
      // La orientación de escritorio pasa al rig; en VR la cabeza manda
      rig.rotation.y += camara.rotation.y;
      camara.rotation.set(0, 0, 0);
      mostrarLogoVR();
      // El nombre del proyecto aparece cuando el logo ya se fue, para no encimarlos
      setTimeout(() => { if (renderer.xr.isPresenting) mostrarLetrero(CONFIG.titulo, 3); }, 1700);
      // Motor DEC (12 dic 2026): escala 1:1 comprobable con los lentes puestos. Muestra la altura real de los ojos (la da el
      // visor con 'local-floor') y la altura libre de piso a plafón medida con un rayo en el modelo, para que nada «se sienta alto».
      setTimeout(() => {
        if (!renderer.xr.isPresenting) return;
        const c = posCabeza(), ojos = c.y - rig.position.y;
        const rc = new THREE.Raycaster(new THREE.Vector3(c.x, c.y, c.z), new THREE.Vector3(0, 1, 0), 0, 20);
        const h = rc.intersectObjects(escena.children, true).find((x) => x.object.isMesh);
        const libre = h ? h.point.y - rig.position.y : null;
        console.log('[ESCALA VR]', JSON.stringify({ ojos: +ojos.toFixed(2), libre: libre && +libre.toFixed(2), escala: rig.scale.x }));
        avisoCalibracion(`Escala 1:1 · tus ojos a ${ojos.toFixed(2)} m · plafón a ${libre ? libre.toFixed(2) + ' m' : '—'}`, 6);
        // De pie los ojos van entre 1.35 y 2.05 m: fuera de eso el piso del Quest está mal y todo se siente alto o bajo
        if (ojos < 1.35 || ojos > 2.05) setTimeout(() => { if (renderer.xr.isPresenting) avisoCalibracion('¿Se ve alto o bajo? Apoya un control en el piso y aprieta los dos grips 1.5 s', 8); }, 6500);
      }, 5200);
    } catch (e) {
      console.error('[VR]', e);
      UI.aviso('No se pudo iniciar la sesión de VR', 3000);
    }
  };
}
function alTerminarVR() {
  terminarAjustePiso();
  herramientasAlSalirVR();
  MEDIDA_XR.t = 0; MEDIDA_XR.dts = []; MEDIDA_XR.hecha = false;   // cada sesión VR se mide de nuevo
  sesionXR = null;
  $('btnVR').textContent = 'Entrar a VR';
  camara.position.set(0, ALTURA_OJOS_ESCRITORIO, 0);
  camara.rotation.set(0, 0, 0);
  camara.aspect = window.innerWidth / window.innerHeight;
  camara.updateProjectionMatrix();
}

// ----------------------------------------------------------------------------
// Cuadro a cuadro
// ----------------------------------------------------------------------------
const reloj = new THREE.Clock();
let fpsCuadros = 0, fpsT = 0, fps = 0, tLog = 0;
let panelVR = null;

// Motor DEC (12 dic 2026): medición de cuadros por segundo DENTRO del Quest, en los primeros 60 s de cada sesión VR.
// Guarda promedio, 1 % más lento y la frecuencia del visor; los muestra en un letrero y en localStorage («dec_fps_vr»).
const MEDIDA_XR = { t: 0, dts: [], hecha: false };
function medirFPSXR(dtReal) {
  if (!renderer.xr.isPresenting || MEDIDA_XR.hecha) return;
  MEDIDA_XR.t += dtReal; if (MEDIDA_XR.t < 3) return;          // los primeros 3 s cargan texturas: no cuentan
  MEDIDA_XR.dts.push(dtReal);
  if (MEDIDA_XR.t < 63) return;
  MEDIDA_XR.hecha = true;
  const d = MEDIDA_XR.dts.slice().sort((x, y) => x - y), n = d.length;
  const prom = n / d.reduce((s, x) => s + x, 0), lento = 1 / d[Math.max(0, Math.floor(n * 0.99) - 1)];
  const s = renderer.xr.getSession(), hz = s?.frameRate || null;
  const ua = navigator.userAgent, equipo = (ua.match(/Quest ?(Pro|\d)/i) || [])[0] || 'otro';
  const r = { fecha: new Date().toISOString(), equipo, prom: +prom.toFixed(1), lento1: +lento.toFixed(1), hz, cuadros: n,
              triangulos: renderer.info.render.triangles, llamadas: renderer.info.render.calls, titulo: CONFIG.titulo };
  try { const h = JSON.parse(localStorage.getItem('dec_fps_vr') || '[]'); h.push(r); localStorage.setItem('dec_fps_vr', JSON.stringify(h)); } catch (e) {}
  console.log('[FPS VR]', JSON.stringify(r));
  mostrarLetrero(`${equipo} · FPS medidos: ${r.prom} promedio · ${r.lento1} el 1 % más lento` + (hz ? ` · visor a ${hz} Hz` : ''), 6);
}

function cuadro() {
  const dtReal = reloj.getDelta();
  if (AGUAS.size) animarAguas(Math.min(0.1, dtReal));
  actualizarPano1(Math.min(0.1, dtReal));
  medirFPSXR(dtReal);
  const dt = Math.min(0.05, dtReal);
  if (REPRO.activo) {
    actualizarReproduccion(dtReal);   // reproducción de un trayecto (PC): la cámara la mueve el trayecto, no el usuario
  } else if (renderer.xr.isPresenting) {
    revisarCalibrarPiso(dt);
    if (modo360) actualizarVR360(); else actualizarVR(dt);
  } else {
    actualizarEscritorio(dt);
    actualizarTactil(dt);
    actualizarGiroscopio();
    arco.visible = false;
  }
  if (!modo360 && !REPRO.activo) seguirPiso(dt);
  actualizarHerramientas(dt, dtReal);
  actualizar360(dt); actualizarPuntos360(dt);
  actualizarFundido(dt);
  actualizarLetrero(dt);
  actualizarLogoVR(dt);
  if (!renderer.xr.isPresenting && (ILU_VIVO.definicion || 0) > 0.001) renderDefinicion(); else renderer.render(escena, camara);

  // FPS y triángulos
  fpsCuadros++; fpsT += dt;
  if (fpsT >= 0.5) {
    fps = fpsCuadros / fpsT; fpsCuadros = 0; fpsT = 0;
    if (DEBUG) actualizarDebug();
  }
  tLog += dt;
  if (DEBUG && tLog > 5) {
    tLog = 0;
    console.log(`[rendimiento] ${fps.toFixed(0)} FPS · ${renderer.info.render.triangles.toLocaleString('es-MX')} triángulos dibujados · ${renderer.info.render.calls} llamadas`);
  }
}

function actualizarDebug() {
  const c = posCabeza();
  const texto =
    `FPS ${fps.toFixed(0)}\n` +
    `Triángulos ${renderer.info.render.triangles.toLocaleString('es-MX')}\n` +
    `Llamadas ${renderer.info.render.calls}\n` +
    `Piso ${pisoY.toFixed(2)} m\n` +
    `Pos ${c.x.toFixed(2)}, ${c.y.toFixed(2)}, ${c.z.toFixed(2)}`;
  $('debug').textContent = texto;
  if (renderer.xr.isPresenting) {
    // Panel en el control izquierdo
    if (!panelVR) {
      panelVR = crearLetrero(0.22, 0.13, 512, 300);
      panelVR.material.depthTest = true;
      panelVR.position.set(0, 0.06, -0.12);
      panelVR.rotation.x = -0.8;
    }
    const izq = control('left');
    if (izq && panelVR.parent !== izq) izq.add(panelVR);
    const { ctx, lienzo, tex } = panelVR.userData;
    ctx.fillStyle = 'rgba(10,10,12,0.85)'; ctx.fillRect(0, 0, lienzo.width, lienzo.height);
    ctx.fillStyle = '#ecebe7'; ctx.font = '34px ui-monospace, monospace'; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
    texto.split('\n').forEach((l, i) => ctx.fillText(l, 16, 14 + i * 56));
    tex.needsUpdate = true;
  }
}


// ----------------------------------------------------------------------------
// Renders 360 (calidad de render final, estéreo arriba-abajo) · David, 15 nov 2026
// escena.json: "renders_360": {"carpeta": "360/", "estereo": true, "opacidad_disco": 0.28,
//   "puntos": [{"n", "titulo", "archivo", "miniatura", "pos": [x, y, z] (visor), "yaw360": rad, "yaw_mirar": rad}]}
// - Discos DEC en el piso (1 m, logo translúcido): clic para abrir; en VR, parado encima y A.
// - Menú «Renders 360» con miniaturas (como Panoee); anterior/siguiente; «Volver al recorrido».
// - ?modo=360: liga ligera que abre directo en los 360, sin bajar el modelo.
// - VR: A siguiente · joystick izq. ← → anterior/siguiente · B volver al recorrido.
// ----------------------------------------------------------------------------
const SOLO_360 = PARAMS.get('modo') === '360';
let modo360 = false, indice360 = -1, cargando360 = 0;
const discos360 = [];
let esferaMono = null, esferaIzq = null, esferaDer = null, texActual360 = null;
let posAntes360 = null, discoCercano = -1, ejeArmado360 = true;
const cargador360 = new THREE.TextureLoader();

function lista360() { return CONFIG.renders_360?.puntos || []; }
function url360(a) { return new URL((CONFIG.renders_360.carpeta || '360/') + a, URL_BASE).href; }

function crearEsferas360() {
  const geo = new THREE.SphereGeometry(40, 96, 48); geo.scale(-1, 1, 1);
  const mat = () => new THREE.MeshBasicMaterial({ depthTest: false, depthWrite: false, toneMapped: false });
  esferaMono = new THREE.Mesh(geo, mat()); esferaIzq = new THREE.Mesh(geo, mat()); esferaDer = new THREE.Mesh(geo, mat());
  esferaIzq.layers.set(1); esferaDer.layers.set(2);       // ojo izquierdo / derecho en las Quest
  for (const e of [esferaMono, esferaIzq, esferaDer]) { e.visible = false; e.renderOrder = -10; e.frustumCulled = false; escena.add(e); }
}

function texturaDisco() {
  const c = document.createElement('canvas'); c.width = c.height = 512;
  const x = c.getContext('2d');
  x.fillStyle = 'rgba(30,30,32,0.7)'; x.beginPath(); x.arc(256, 256, 250, 0, Math.PI * 2); x.fill();
  x.strokeStyle = 'rgba(187,85,47,0.95)'; x.lineWidth = 16; x.beginPath(); x.arc(256, 256, 236, 0, Math.PI * 2); x.stroke();
  x.fillStyle = 'rgba(236,235,231,0.95)'; x.font = '600 54px system-ui, sans-serif'; x.textAlign = 'center'; x.fillText('360°', 256, 380);
  const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace;
  const img = new Image();
  img.onload = () => {   // logo DEC en su proporción original (1057 × 225), nunca deformado
    const w = 380, h = w * img.height / img.width;
    x.drawImage(img, 256 - w / 2, 230 - h / 2, w, h); tex.needsUpdate = true;
  };
  img.src = new URL('logo_dec.png', URL_BASE).href;
  return tex;
}

function prepararRenders360() {
  const L = lista360();
  if (!L.length) return;
  crearEsferas360();
  if (!SOLO_360) {
    const tex = texturaDisco();
    const geo = new THREE.CircleGeometry(0.5, 64); geo.rotateX(-Math.PI / 2);
    L.forEach((p, i) => {
      const m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ map: tex, transparent: true,
        opacity: CONFIG.renders_360.opacidad_disco ?? 0.45, depthWrite: false, toneMapped: false }));
      const v = new THREE.Vector3().fromArray(p.pos);
      const y = pisoDebajo(v.x, v.y + 1.2, v.z, 4);
      m.position.set(v.x, (y ?? v.y) + 0.012, v.z);
      m.rotation.y = p.yaw_mirar || 0; m.userData.i = i; m.renderOrder = 2;
      escena.add(m); discos360.push(m);
    });
  }
  const b = $('btn360'); b.style.display = ''; b.onclick = (e) => { e.stopPropagation(); $('galeria360').classList.toggle('visible'); };
  const g = $('rejilla360'); g.innerHTML = '';
  L.forEach((p, i) => {
    const d = document.createElement('button'); d.className = 'mini360';
    const im = document.createElement('img'); im.alt = ''; im.loading = 'lazy'; im.src = url360(p.miniatura || p.archivo);
    const sp = document.createElement('span'); sp.textContent = `${i + 1}. ${p.titulo}`;
    d.append(im, sp);
    d.onclick = (e) => { e.stopPropagation(); $('galeria360').classList.remove('visible'); abrir360(i); };
    g.appendChild(d);
  });
  $('btnCerrarGaleria').onclick = (e) => { e.stopPropagation(); $('galeria360').classList.remove('visible'); };
  $('btn360Ant').onclick = (e) => { e.stopPropagation(); abrir360(indice360 - 1); };
  $('btn360Sig').onclick = (e) => { e.stopPropagation(); abrir360(indice360 + 1); };
  $('btn360Volver').onclick = (e) => { e.stopPropagation(); cerrar360(); };
  if (SOLO_360) $('btn360Volver').style.display = 'none';
}

// ---------------------------------------------------------------- Puntos 360 con estrella (Arquitecto DEC, 21 dic 2026)
// escena.json: "puntos_360": [{"titulo", "pos": [x, y piso, z] (visor), "yaw": rad, "pano": null | "pano/x.webp"}]
// Uno por zona, en todos los niveles. Sin panorama todavía: la estrella marca dónde va la cámara del 360 (altura 1.60 m).
// Clic en la estrella = te para ahí viendo hacia donde va a mirar el panorama.
const PUNTOS360 = { lista: [], t: 0 };
function prepararPuntos360() {
  const L = CONFIG.puntos_360 || []; if (!L.length) return;
  const sh = new THREE.Shape();
  for (let k = 0; k < 10; k++) { const a = k * Math.PI / 5, q = k % 2 ? 0.42 : 1; sh[k ? 'lineTo' : 'moveTo'](Math.sin(a) * q, Math.cos(a) * q); }
  sh.closePath();
  const mat = (color, opacity) => new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthWrite: false, side: THREE.DoubleSide, toneMapped: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
  const tl = new THREE.TextureLoader().load(new URL('logo_dec.png', URL_BASE).href); tl.colorSpace = THREE.SRGBColorSpace; tl.anisotropy = 8;
  const geoE = new THREE.ShapeGeometry(sh).scale(0.09, 0.09, 1);
  L.forEach((v, i) => {
    const g = new THREE.Group();
    const disco = new THREE.Mesh(new THREE.CircleGeometry(0.17, 64).rotateX(-Math.PI / 2), mat(0x1b1a19, 0.82));
    const onda = new THREE.Mesh(new THREE.RingGeometry(0.17, 0.183, 64).rotateX(-Math.PI / 2), mat(0xba552e, 0.95));
    const logo = new THREE.Mesh(new THREE.PlaneGeometry(0.28, 0.28 * 225 / 1057).rotateX(-Math.PI / 2), mat(0xffffff, 1)); logo.material.map = tl; logo.rotation.y = v.yaw || 0;
    const estrella = new THREE.Mesh(geoE, mat(0xba552e, 1)); estrella.position.y = 0.42;
    disco.position.y = 0.012; onda.position.y = 0.014; logo.position.y = 0.016;
    const lz = document.createElement('canvas'); lz.width = 1024; lz.height = 160; const c = lz.getContext('2d');
    c.fillStyle = 'rgba(27,26,25,.88)'; c.beginPath(); c.roundRect(4, 4, 1016, 152, 76); c.fill(); c.strokeStyle = '#ba552e'; c.lineWidth = 5; c.stroke();
    c.fillStyle = '#fff'; c.font = '600 58px system-ui, sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle';
    c.fillText(`★ 360 · ${v.titulo}${v.pano ? '' : ' (por hacer)'}`, 512, 84, 960);
    const te = new THREE.CanvasTexture(lz); te.colorSpace = THREE.SRGBColorSpace;
    const etiqueta = new THREE.Sprite(new THREE.SpriteMaterial({ map: te, transparent: true, depthWrite: false, toneMapped: false }));
    etiqueta.scale.set(0.62, 0.62 * 160 / 1024, 1); etiqueta.position.y = 0.66;
    [disco, onda, logo, estrella, etiqueta].forEach((m, k) => { m.renderOrder = 5 + k; m.userData.punto360 = i; g.add(m); });
    g.position.fromArray(v.pos); g.name = 'punto360_' + i; escena.add(g);
    PUNTOS360.lista.push({ v, g, onda, estrella });
  });
  console.info(`[puntos 360] ${L.length} estrellas`);
}
function actualizarPuntos360(dt) {
  if (!PUNTOS360.lista.length) return;
  const t = (PUNTOS360.t += dt);
  for (const e of PUNTOS360.lista) {
    e.estrella.rotation.y = t * 1.6; e.estrella.position.y = 0.42 + Math.sin(t * 2.2) * 0.03;
    const k = (t * 0.7) % 1; e.onda.scale.setScalar(1 + k * 0.6); e.onda.material.opacity = 0.95 * (1 - k);
  }
}
function punto360BajoRayo(ray) {
  if (!PUNTOS360.lista.length) return -1;
  const rc = new THREE.Raycaster(ray.origin, ray.direction, 0, 60); rc.camera = camara;   // el letrero es Sprite: sin cámara, three.js truena y se pierde el clic
  const h = rc.intersectObjects(PUNTOS360.lista.map((e) => e.g), true)[0];
  if (!h) return -1;
  const piso = lanzarRayo(ray.origin, ray.direction, 60);
  if (piso && piso.distance < h.distance - 0.3) return -1;   // tapado por un muro
  return h.object.userData.punto360;
}
// ---- 24 dic 2026 (Arquitecto DEC): capa 1 = panorama 360 final sobre el visor (capa 0), en la cámara de la estrella (como Vista Real)
const PANO1 = { m: null, i: -1, k: 0, sal: false, pos: null };
function panoEstrella(i) {
  const v = PUNTOS360.lista[i]?.v; if (!v?.pano) return false;
  irAVista({ n: i, nombre: v.titulo, pos: [v.pos[0], v.pos[1] + 1.6, v.pos[2]], piso: v.pos[1], yaw: v.yaw || 0, pitch: 0 });
  PISADA.i = i; PANO1.i = i; PANO1.sal = false; PANO1.pos = null; avisoH(`★ ${v.titulo} · cargando panorama 360…`, 2);
  new THREE.TextureLoader().loadAsync(new URL(v.pano, URL_BASE).href).then((t) => {
    if (PANO1.i !== i) { t.dispose(); return; }
    t.colorSpace = THREE.SRGBColorSpace; t.generateMipmaps = false; t.minFilter = THREE.LinearFilter;
    if (!PANO1.m) {
      PANO1.m = new THREE.Mesh(new THREE.SphereGeometry(30, 96, 64).scale(-1, 1, 1), new THREE.MeshBasicMaterial({ transparent: true, depthTest: false, depthWrite: false, toneMapped: false, fog: false }));
      PANO1.m.name = 'CAPA_1_panorama'; PANO1.m.renderOrder = 900; PANO1.m.frustumCulled = false; PANO1.m.raycast = () => {}; escena.add(PANO1.m);
    }
    PANO1.m.material.map?.dispose(); PANO1.m.material.map = t; PANO1.m.material.opacity = 0; PANO1.m.material.needsUpdate = true;
    PANO1.m.rotation.y = v.giro_pano ?? 0; PANO1.m.visible = true; PANO1.k = 0; botonPano1(true);
  }).catch(() => { if (PANO1.i === i) { PANO1.i = -1; avisoH('No se pudo cargar el panorama 360', 3); } });
  return true;
}
function cerrarPano1() { if (PANO1.i >= 0) PANO1.sal = true; }
function botonPano1(ver) {
  let d = $('cerrarPano1');
  if (!d && ver) {
    d = document.createElement('div'); d.id = 'cerrarPano1';
    d.style.cssText = 'pointer-events:auto;position:absolute;left:50%;top:18px;transform:translateX(-50%);display:flex;align-items:center;gap:16px;padding:8px 8px 8px 20px;border-radius:30px;background:rgba(20,21,24,.82);color:#fff;font:500 15px system-ui,sans-serif;z-index:60';
    d.innerHTML = '<span>Panorama 360 · gira para ver</span><button style="min-height:44px;padding:0 22px;border:0;border-radius:22px;background:#bb552f;color:#fff;font-size:17px;font-weight:600;cursor:pointer">✕ Cerrar</button>';
    d.querySelector('button').onclick = (ev) => { ev.stopPropagation(); cerrarPano1(); }; ($('hud') || document.body).appendChild(d);
  }
  if (d) d.style.display = ver ? 'flex' : 'none';
}
window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && PANO1.i >= 0) cerrarPano1(); });
// 28 dic 2026 (Arquitecto DEC: «me pongo en la estrella y no funciona»): pararse en la estrella abre su panorama; para repetirlo hay que salir y volver
const PISADA = { i: null, t: 0 };
function pisarEstrella(dt) {
  if (!PUNTOS360.lista.length || modo360 || PANO1.i >= 0) return;
  const q = posCabeza(); let i = -1, d = 0.8;
  PUNTOS360.lista.forEach((e, k) => { const r = Math.hypot(q.x - e.v.pos[0], q.z - e.v.pos[2]); if (r < d && Math.abs(q.y - e.v.pos[1] - 1.6) < 1.2) { d = r; i = k; } });
  if (PISADA.i === null) PISADA.i = i;   // al entrar al recorrido no se abre solo
  if (i < 0) { PISADA.i = -1; PISADA.t = 0; return; }
  if (PISADA.i === i || d > 0.35) { PISADA.t = 0; return; }
  PISADA.t += dt; if (PISADA.t > 0.4) { PISADA.i = i; PISADA.t = 0; panoEstrella(i); }
}
function actualizarPano1(dt) {
  pisarEstrella(dt);
  const m = PANO1.m; if (!m || !m.visible) return;
  const q = posCabeza(); if (!PANO1.pos && PANO1.k > 0.5) PANO1.pos = [q.x, q.y, q.z]; const P = PANO1.pos; if (modo360 || (P && Math.hypot(q.x - P[0], q.z - P[2]) > 1.5)) PANO1.sal = true;   // caminó lejos: no se queda atorado
  PANO1.k = THREE.MathUtils.clamp(PANO1.k + (PANO1.sal ? -1.6 : 1.4) * dt, 0, 1); const k = PANO1.k; m.material.opacity = k * k * (3 - 2 * k);
  m.position.copy(q);
  if (PANO1.sal && k <= 0) { m.visible = false; m.material.map?.dispose(); m.material.map = null; PANO1.i = -1; botonPano1(false); }
}
function irAPunto360(i) {
  if (panoEstrella(i)) return;   // 24 dic: capa 1 con el panorama final
  const v = PUNTOS360.lista[i]?.v; if (!v) return;
  irAVista({ n: i, nombre: v.titulo, pos: [v.pos[0], v.pos[1] + 1.6, v.pos[2]], piso: v.pos[1], yaw: v.yaw || 0, pitch: 0 });
  avisoH(`★ ${v.titulo}: aquí va la cámara del panorama 360 (1.60 m)`, 3);
}

function discoBajoRayo(ray) {
  if (!discos360.length) return -1;
  const rc = new THREE.Raycaster(ray.origin, ray.direction, 0, 60);
  const h = rc.intersectObjects(discos360, false)[0];
  if (!h) return -1;
  const piso = lanzarRayo(ray.origin, ray.direction, 60);
  if (piso && piso.distance < h.distance - 0.05) return -1;   // tapado por un muro
  return h.object.userData.i;
}

async function abrir360(i) {
  const L = lista360(); if (!L.length) return;
  if (i >= L.length && modo360 && !renderer.xr.isPresenting) { mostrarCierre(); return; }
  if (i >= L.length && renderer.xr.isPresenting) mostrarLetrero('Certeza Total DEC™ · Entender → Visualizar → Validar → Construir', 4);
  i = ((i % L.length) + L.length) % L.length;
  const p = L[i];
  const turno = ++cargando360;
  const entrada = !modo360;                       // del recorrido (o de la portada) al primer 360
  if (!modo360) posAntes360 = rig.position.clone();
  // Transición (David, 19 nov 2026): el logo DEC se ilumina, suena el «whoosh» y el fundido a blanco cálido
  // empieza YA; el 360 se baja mientras tanto (o ya venía precargado) y el blanco espera a que esté listo.
  const pr = cargarTex360(i); cache360.delete(i);   // se consume: ya no cuenta para la precarga
  if (entrada && discos360[i]) discos360[i].userData.brillo = 1;
  sonar(entrada ? 'entrada' : 'paso');
  const lento = setTimeout(() => {
    if (turno !== cargando360) return;
    UI.aviso(`Cargando · ${p.titulo}`, 20000);
    if (renderer.xr.isPresenting) mostrarLetrero(`Cargando · ${p.titulo}`, 12);
  }, 900);
  fundido(async () => {
    let tex;
    try { tex = await pr; } catch (e) {
      clearTimeout(lento); UI.aviso('No se pudo cargar el render 360', 2500);
      if (discos360[i]) discos360[i].userData.brillo = 0;
      return;
    }
    clearTimeout(lento);
    if (turno !== cargando360) { tex.dispose(); return; }
    tex.colorSpace = THREE.SRGBColorSpace; tex.generateMipmaps = false; tex.minFilter = THREE.LinearFilter;
    const est = CONFIG.renders_360.estereo !== false && !(ES_MOVIL && p.movil);   // en celular: un solo ojo
    const arriba = tex, abajo = est ? tex.clone() : tex;
    if (est) {   // Blender arriba-abajo: arriba = ojo izquierdo
      arriba.repeat.set(1, 0.5); arriba.offset.set(0, 0.5);
      abajo.repeat.set(1, 0.5); abajo.offset.set(0, 0); abajo.needsUpdate = true;
    }
    if (texActual360) texActual360.forEach((t) => t.dispose());
    texActual360 = est ? [arriba, abajo] : [arriba];
    esferaMono.material.map = arriba; esferaIzq.material.map = arriba; esferaDer.material.map = abajo;
    for (const e of [esferaMono, esferaIzq, esferaDer]) { e.material.needsUpdate = true; e.rotation.y = p.yaw360 ?? 0; }
    modo360 = true; indice360 = i;
    modelo.visible = false; discos360.forEach((d) => (d.visible = false));
    arco.visible = false; marcador.visible = false;
    // Desde el recorrido: misma vista que traías (el 360 está alineado al mundo). Entre 360: hacia donde lo encuadró David.
    // 18 nov (David, REV7): SIEMPRE hacia donde David definió el punto (mira de puntos_360_david.json), también al entrar desde el recorrido.
    {
      const objetivo = p.yaw_mirar ?? 0;
      if (renderer.xr.isPresenting) rig.rotation.y += objetivo - yawCabeza();
      else camara.rotation.set(0, objetivo - rig.rotation.y, 0);
    }
    document.body.classList.add('en360');
    $('titulo360').textContent = `${i + 1} / ${L.length} · ${p.titulo}`;
    $('aviso').classList.remove('visible');
    mostrarRotulo(p.titulo, p.nivel || '');
    if (renderer.xr.isPresenting) setTimeout(() => mostrarLetrero(`${p.titulo}  ·  A siguiente · B volver`, 3), 300);
    setTimeout(() => { if (modo360 && indice360 === i) precargar360(i + 1); }, 1500);   // el siguiente (botón A) ya listo
  }, entrada ? 0.4 : 0.2, BLANCO_CALIDO);
}

// Precarga de 360 (19 nov 2026): el del disco donde estás parado y, dentro del 360, el siguiente.
// Máximo 2 en espera, para no llenar la memoria de las Quest.
const cache360 = new Map();
function cargarTex360(i) {
  const L = lista360(); if (!L[i]) return Promise.reject(new Error('sin 360'));
  if (cache360.has(i)) return cache360.get(i);
  const p = L[i];
  const pr = new Promise((ok, mal) => cargador360.load(url360(ES_MOVIL && p.movil ? p.movil : p.archivo), ok, undefined, mal));
  pr.catch(() => { if (cache360.get(i) === pr) cache360.delete(i); });
  cache360.set(i, pr);
  while (cache360.size > 2) {
    const [k, v] = cache360.entries().next().value; cache360.delete(k);
    v.then((t) => t.dispose(), () => {});
  }
  return pr;
}
function estadoTransicion() {
  return { fundido: fundidoEstado ? { fase: fundidoEstado.fase, opacidad: +esferaFundido.material.opacity.toFixed(2), color: esferaFundido.material.color.getHexString() } : null,
    discoCercano, precargados: [...cache360.keys()], modo360, indice360 };
}
function precargar360(i) {
  const L = lista360(); if (!L.length) return;
  cargarTex360(((i % L.length) + L.length) % L.length);
}

function cerrar360() {
  if (!modo360 || SOLO_360) return;
  cargando360++;
  fundido(() => {
    modo360 = false; indice360 = -1; fijarFov(FOV_BASE);
    for (const e of [esferaMono, esferaIzq, esferaDer]) e.visible = false;
    modelo.visible = true;
    discos360.forEach((d) => { d.visible = true; d.userData.brillo = 0; d.userData.luz = 1; d.material.color.setScalar(1); });
    if (posAntes360) rig.position.copy(posAntes360);
    document.body.classList.remove('en360');
    if (texActual360) { texActual360.forEach((t) => t.dispose()); texActual360 = null; }
  }, 0.25);
}

function actualizar360(dt) {
  if (modo360 && esferaMono) {
    const c = posCabeza();
    const xr = renderer.xr.isPresenting, est = CONFIG.renders_360.estereo !== false;
    esferaMono.visible = !xr || !est; esferaIzq.visible = xr && est; esferaDer.visible = xr && est;
    for (const e of [esferaMono, esferaIzq, esferaDer]) e.position.copy(c);
    return;
  }
  if (!discos360.length) return;
  const c = posCabeza(); let cerca = -1;
  discos360.forEach((d, i) => {
    const dist = Math.hypot(d.position.x - c.x, d.position.z - c.z);
    const sobre = dist < 0.9 && Math.abs(d.position.y - pisoY) < 0.4;   // REV3: zona más amplia
    if (sobre) cerca = i;
    const brillo = d.userData.brillo || 0;   // al entrar a su 360, el logo se ilumina (19 nov 2026)
    const meta = brillo ? 1 : sobre ? 0.75 : (CONFIG.renders_360.opacidad_disco ?? 0.45);
    d.material.opacity += (meta - d.material.opacity) * Math.min(1, dt * (brillo ? 14 : 6));
    const luz = d.userData.luz ?? 1, metaLuz = 1 + 1.2 * brillo;
    if (Math.abs(metaLuz - luz) > 0.005) { d.userData.luz = luz + (metaLuz - luz) * Math.min(1, dt * 12); d.material.color.setScalar(d.userData.luz); }
  });
  if (cerca !== discoCercano) {
    discoCercano = cerca;
    if (cerca >= 0) {
      precargar360(cerca);   // parado en el logo: el 360 empieza a bajar antes de apretar A
      const t = lista360()[cerca].titulo;
      if (renderer.xr.isPresenting) mostrarLetrero(`${t}  ·  Botón A: ver en alta calidad`, 6);
      else UI.aviso(`${t} · clic en el disco para ver el render 360`, 2500);
    }
  }
}

function actualizarVR360() {
  const izq = control('left'), der = control('right');
  if (der) {
    if (pulsado(der, 4)) abrir360(indice360 + 1);   // A
    if (pulsado(der, 5)) cerrar360();               // B
  }
  if (izq) {
    const [x] = ejes(izq.userData.fuente.gamepad);
    if (ejeArmado360 && Math.abs(x) > 0.7) { abrir360(indice360 + Math.sign(x)); ejeArmado360 = false; }
    else if (Math.abs(x) < 0.3) ejeArmado360 = true;
    if (pulsado(izq, 5)) alternarSonido();          // Y: silencio general
    controlesSonidoVR(izq);
  }
}


iniciar().catch((e) => {
  console.error(e);
  UI.estado('Ocurrió un error al preparar el recorrido. Revisa la consola.');
});

// ----------------------------------------------------------------------------
// Planos acotados (5 dic 2026, David: la maqueta virtual lleva las plantas con cotas).
// escena.json: "planos": [{"nombre": "Planta baja", "imagen": "planos/PB.png"}, {"nombre": "Planta alta", "imagen": "planos/PA.png"}]
// Panel 2D (tablet, celular y escritorio): pestañas por nivel, zoom con rueda / pellizco / botones, arrastre, doble clic ajusta.
function prepararPlanos() {
  const L = (CONFIG.planos || []).filter((p) => p && p.imagen);
  if (!L.length) return;
  const panel = $('panelPlanos'), lienzo = $('lienzoPlanos'), img = $('imgPlano'), tabs = $('pestanasPlanos');
  const V = { s: 1, x: 0, y: 0, ptr: new Map(), d0: 0, s0: 1 };
  const poner = () => { img.style.transform = `translate(${V.x}px,${V.y}px) scale(${V.s})`; };
  const ajustar = () => {
    const w = lienzo.clientWidth, h = lienzo.clientHeight, iw = img.naturalWidth || 1, ih = img.naturalHeight || 1;
    V.s = Math.min(w / iw, h / ih); V.x = (w - iw * V.s) / 2; V.y = (h - ih * V.s) / 2; poner();
  };
  const zoom = (f, cx, cy) => {
    const s = Math.min(Math.max(V.s * f, 0.05), 8); const k = s / V.s;
    V.x = cx - (cx - V.x) * k; V.y = cy - (cy - V.y) * k; V.s = s; poner();
  };
  // 7 dic: abre la planta del nivel donde está parado ("y_min" en cada plano: altura de piso desde la que aplica)
  let nAbierto = -1;
  const nivelPlano = () => { let n = 0; L.forEach((p, i) => { if (p.y_min != null && rig.position.y >= p.y_min) n = i; }); return n; };
  const abrir = (i) => {
    nAbierto = i;
    [...tabs.children].forEach((b, j) => b.classList.toggle('activo', j === i));
    img.onload = ajustar; img.src = new URL(L[i].imagen, URL_BASE).href;
    planoAbierto = L[i].nombre || `Plano ${i + 1}`;   // lo usa «Dejar nota»
  };
  tabs.innerHTML = '';
  L.forEach((p, i) => { const b = document.createElement('button'); b.textContent = p.nombre || `Plano ${i + 1}`; b.onclick = (e) => { e.stopPropagation(); abrir(i); }; tabs.appendChild(b); });
  const b = $('btnPlanos'); b.style.display = '';
  b.onclick = (e) => { e.stopPropagation(); const ver = !panel.classList.contains('visible'); panel.classList.toggle('visible', ver); if (ver) { $('galeria360')?.classList.remove('visible'); const n = nivelPlano(); if (!img.src || n !== nAbierto) abrir(n); else ajustar(); } };
  $('btnCerrarPlanos').onclick = (e) => { e.stopPropagation(); panel.classList.remove('visible'); };
  $('btnPlanoAjustar').onclick = (e) => { e.stopPropagation(); ajustar(); };
  $('btnPlanoMas').onclick = (e) => { e.stopPropagation(); zoom(1.4, lienzo.clientWidth / 2, lienzo.clientHeight / 2); };
  $('btnPlanoMenos').onclick = (e) => { e.stopPropagation(); zoom(1 / 1.4, lienzo.clientWidth / 2, lienzo.clientHeight / 2); };
  const rel = (e) => { const r = lienzo.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  lienzo.addEventListener('wheel', (e) => { e.preventDefault(); e.stopPropagation(); const [x, y] = rel(e); zoom(Math.exp(-e.deltaY * 0.0015), x, y); }, { passive: false });
  lienzo.addEventListener('dblclick', (e) => { e.stopPropagation(); ajustar(); });
  lienzo.addEventListener('pointerdown', (e) => { e.stopPropagation(); lienzo.setPointerCapture(e.pointerId); V.ptr.set(e.pointerId, rel(e));
    if (V.ptr.size === 2) { const [a, c] = [...V.ptr.values()]; V.d0 = Math.hypot(a[0] - c[0], a[1] - c[1]); V.s0 = V.s; } });
  lienzo.addEventListener('pointermove', (e) => {
    if (!V.ptr.has(e.pointerId)) return; e.stopPropagation();
    const ant = V.ptr.get(e.pointerId), act = rel(e); V.ptr.set(e.pointerId, act);
    if (V.ptr.size === 1) { V.x += act[0] - ant[0]; V.y += act[1] - ant[1]; poner(); }
    else if (V.ptr.size === 2) { const [a, c] = [...V.ptr.values()]; const d = Math.hypot(a[0] - c[0], a[1] - c[1]); if (V.d0 > 0) zoom((V.s0 * d / V.d0) / V.s, (a[0] + c[0]) / 2, (a[1] + c[1]) / 2); }
  });
  const soltar = (e) => { V.ptr.delete(e.pointerId); if (V.ptr.size < 2) V.d0 = 0; };
  lienzo.addEventListener('pointerup', soltar); lienzo.addEventListener('pointercancel', soltar);
  panel.addEventListener('click', (e) => e.stopPropagation());
  window.addEventListener('resize', () => { if (panel.classList.contains('visible')) ajustar(); });
  console.info('[planos]', L.length, 'planos');
}

// ----------------------------------------------------------------------------
// Notas del cliente (7 dic 2026, David/TOCAYITO: «dejar notas de lo que falta para terminar»).
// escena.json: "notas": {"proyecto": "Mallorca", "correo": "alguien@dominio", "asunto": "Notas maqueta Mallorca", "whatsapp": ""}  (whatsapp vacío = sin botón)
// Sin servidor: «Enviar» abre WhatsApp (wa.me) o el correo (mailto) con el texto armado. Las notas se pueden
// juntar en una lista (se guarda en este navegador) y mandarse de una vez. El lugar se pone solo: el render 360
// abierto o el punto con nombre más cercano en el mismo nivel; el cliente lo puede corregir.
let planoAbierto = '';
const limpiarLugar = (t) => String(t || '').replace(/\s+(desde|junto|hacia)\s.*$/i, '').trim();   // «Sala hacia la doble altura» → «Sala»
function espacioActual() {
  const L = lista360();
  if (modo360 && L[indice360]) return [limpiarLugar(L[indice360].titulo), L[indice360].nivel || ''].filter(Boolean).join(' · ');
  const p = rig.position;
  const cand = [...L.map((q) => ({ t: q.titulo, n: q.nivel || '', pos: q.pos })),
    ...(CONFIG.puntos || []).map((q) => ({ t: q.nombre, n: '', pos: q.pos }))].filter((c) => c.pos && c.t);
  let mejor = null, d0 = Infinity;
  for (const misma of [true, false]) {
    for (const c of cand) {
      if (misma && Math.abs(c.pos[1] - p.y) > 1.6) continue;
      const d = Math.hypot(c.pos[0] - p.x, c.pos[2] - p.z); if (d < d0) { d0 = d; mejor = c; }
    }
    if (mejor) break;
  }
  return mejor ? [limpiarLugar(mejor.t), mejor.n].filter(Boolean).join(' · ') : '';
}
function prepararNotas() {
  const N = CONFIG.notas; if (!N) return;
  const PROY = N.proyecto || CONFIG.portada?.titulo || CONFIG.titulo || 'Proyecto';
  const CLAVE = 'dec_notas_' + PROY;
  const CON_WA = !!String(N.whatsapp || '').replace(/\D/g, '');   // 7 dic: sin número no hay botón de WhatsApp (David: solo correo)
  const ASUNTO = N.asunto || `Notas maqueta ${PROY}`;
  const leer = () => { try { return JSON.parse(localStorage.getItem(CLAVE) || '[]'); } catch { return []; } };
  const guardar = (l) => { try { localStorage.setItem(CLAVE, JSON.stringify(l)); } catch { /* nada */ } };
  const css = document.createElement('style');
  css.textContent = `
  #panelNotas { position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); width: min(520px, calc(100vw - 24px));
    max-height: calc(100% - 40px); overflow: auto; background: rgba(20, 21, 24, 0.94); border: 1px solid var(--borde); border-radius: 14px;
    padding: 14px; display: none; pointer-events: auto; z-index: 12; color: var(--texto); box-sizing: border-box; }
  #panelNotas.visible { display: block; }
  #panelNotas h3 { margin: 0 0 10px; font-size: 12px; letter-spacing: .14em; text-transform: uppercase; color: var(--acento); font-weight: 600;
    display: flex; align-items: center; gap: 8px; }
  #panelNotas h3 span { flex: 1; }
  #panelNotas label { display: block; font-size: 12px; opacity: .75; margin: 8px 0 4px; }
  #panelNotas input, #panelNotas textarea { width: 100%; box-sizing: border-box; font: 16px system-ui, sans-serif; color: #f4f1ea;
    background: rgba(255,255,255,.07); border: 1px solid var(--borde); border-radius: 8px; padding: 9px 10px; }
  #panelNotas textarea { min-height: 92px; resize: vertical; }
  #panelNotas .fila { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
  #panelNotas .fila button { flex: 1 1 auto; }
  #panelNotas .wa { background: #1f7a4d; border-color: #1f7a4d; color: #fff; font-weight: 600; }
  #panelNotas ol { margin: 6px 0 0; padding-left: 20px; font-size: 14px; max-height: 30vh; overflow: auto; }
  #panelNotas li { margin: 6px 0; }
  #panelNotas li small { opacity: .7; display: block; }
  #panelNotas li button { padding: 1px 8px; font-size: 12px; margin-left: 6px; }
  #panelNotas .lista { border-top: 1px solid var(--borde); margin-top: 14px; padding-top: 8px; }
  #panelNotas .aviso { font-size: 13px; color: var(--acento); min-height: 1em; margin-top: 6px; }`;
  document.head.appendChild(css);
  const panel = document.createElement('div'); panel.id = 'panelNotas';
  panel.innerHTML = `<h3><span>Dejar nota · ${PROY}</span><button id="btnCerrarNotas">Cerrar</button></h3>
    <label for="notaLugar">Lugar (se pone solo; puedes corregirlo)</label><input id="notaLugar" autocomplete="off">
    <label for="notaTexto">Tu comentario</label><textarea id="notaTexto" placeholder="Ej.: el closet de esta recámara lo queremos más alto"></textarea>
    <label for="notaNombre">Tu nombre (opcional)</label><input id="notaNombre" autocomplete="name">
    <div class="fila">${CON_WA ? '<button id="btnNotaWA" class="wa">Enviar por WhatsApp</button>' : ''}<button id="btnNotaCorreo" class="principal">Enviar por correo</button></div>
    <div class="fila"><button id="btnNotaAgregar">Guardar en la lista y seguir recorriendo</button></div>
    <div class="aviso" id="notaAviso"></div>
    <div class="lista" id="notaLista"></div>`;
  $('hud').appendChild(panel);
  ['keydown', 'keyup', 'pointerdown', 'click', 'wheel', 'touchstart'].forEach((t) => panel.addEventListener(t, (e) => e.stopPropagation(), { passive: true }));
  try { $('notaNombre').value = localStorage.getItem('dec_notas_nombre') || ''; } catch { /* nada */ }
  const aviso = (t) => { $('notaAviso').textContent = t; if (t) setTimeout(() => { if ($('notaAviso').textContent === t) $('notaAviso').textContent = ''; }, 6000); };
  const nombre = () => { const n = $('notaNombre').value.trim(); try { localStorage.setItem('dec_notas_nombre', n); } catch { /* nada */ } return n; };
  const firma = () => { const n = nombre(); return n ? `\n— ${n}` : ''; };
  const linea = (o) => `${o.lugar || 'Sin lugar'}${o.plano ? ` (plano ${o.plano})` : ''} · ${o.texto}`;
  const actual = () => { const lugar = $('notaLugar').value.trim(); let plano = $('panelPlanos')?.classList.contains('visible') ? planoAbierto : '';
    if (plano && lugar.toLowerCase().includes(plano.toLowerCase())) plano = '';   // «Sala · Planta baja» ya dice el plano
    return { lugar, texto: $('notaTexto').value.trim(), plano }; };
  const abrirEnvio = (cuerpo, asunto, via) => {
    if (via === 'wa') {
      const num = String(N.whatsapp || '').replace(/\D/g, '');
      window.open(`https://wa.me/${num}?text=${encodeURIComponent(cuerpo)}`, '_blank', 'noopener');
    } else {
      location.href = `mailto:${String(N.correo || '').trim()}?subject=${encodeURIComponent(asunto)}&body=${encodeURIComponent(cuerpo)}`;
    }
  };
  const pintar = () => {
    const l = leer(), caja = $('notaLista');
    if (!l.length) { caja.innerHTML = '<small style="opacity:.6">Puedes ir guardando notas mientras recorres y mandarlas todas juntas al final.</small>'; return; }
    const cuantas = l.length === 1 ? 'Enviar la nota' : `Enviar las ${l.length}`;
    caja.innerHTML = `<b style="font-size:13px">Notas guardadas (${l.length})</b><ol></ol>
      <div class="fila">${CON_WA ? `<button id="btnTodasWA" class="wa">${cuantas} por WhatsApp</button>` : ''}<button id="btnTodasCorreo" class="principal">${cuantas} por correo</button></div>
      <div class="fila"><button id="btnVaciarNotas">Vaciar lista (ya las envié)</button></div>`;
    const ol = caja.querySelector('ol');
    l.forEach((o, i) => {
      const li = document.createElement('li'); li.appendChild(document.createTextNode(o.texto));
      const s = document.createElement('small'); s.textContent = (o.lugar || 'Sin lugar') + (o.plano ? ` · plano ${o.plano}` : ''); li.prepend(s);
      const b = document.createElement('button'); b.textContent = 'Quitar'; b.onclick = (e) => { e.stopPropagation(); const m = leer(); m.splice(i, 1); guardar(m); pintar(); };
      li.appendChild(b); ol.appendChild(li);
    });
    const todas = () => `Notas ${PROY} (${l.length})\n` + l.map((o, i) => `${i + 1}. ${linea(o)}`).join('\n') + firma();
    if (CON_WA) $('btnTodasWA').onclick = (e) => { e.stopPropagation(); abrirEnvio(todas(), `Notas ${PROY} (${l.length})`, 'wa'); };
    $('btnTodasCorreo').onclick = (e) => { e.stopPropagation(); abrirEnvio(todas(), `${ASUNTO} (${l.length})`, 'correo'); };
    $('btnVaciarNotas').onclick = (e) => { e.stopPropagation(); if (confirm('¿Borrar las notas guardadas en este navegador?')) { guardar([]); pintar(); } };
  };
  const una = (via) => {
    const o = actual(); if (!o.texto) { aviso('Escribe tu comentario primero.'); $('notaTexto').focus(); return; }
    abrirEnvio(`Nota ${PROY} · ${linea(o)}${firma()}`, via === 'wa' ? `Nota ${PROY}` : `${ASUNTO} · ${o.lugar || 'recorrido'}`, via);
    $('notaTexto').value = ''; aviso('Listo: confirma el envío en la ventana que se abrió.');
  };
  if (CON_WA) $('btnNotaWA').onclick = (e) => { e.stopPropagation(); una('wa'); };
  $('btnNotaCorreo').onclick = (e) => { e.stopPropagation(); una('correo'); };
  $('btnNotaAgregar').onclick = (e) => {
    e.stopPropagation(); const o = actual(); if (!o.texto) { aviso('Escribe tu comentario primero.'); $('notaTexto').focus(); return; }
    nombre(); const l = leer(); l.push({ ...o, fecha: new Date().toISOString() }); guardar(l);
    $('notaTexto').value = ''; pintar(); aviso(`Guardada (${l.length}). Sigue recorriendo y envíalas todas al final.`);
  };
  const abrir = () => { $('notaLugar').value = espacioActual(); pintar(); panel.classList.add('visible'); $('ayuda')?.classList.remove('visible'); if (!ES_MOVIL) $('notaTexto').focus(); };
  const cerrar = () => panel.classList.remove('visible');
  $('btnCerrarNotas').onclick = (e) => { e.stopPropagation(); cerrar(); };
  const boton = (dentro, antes, id, clase) => {
    if (!dentro) return; const b = document.createElement('button'); b.id = id; b.textContent = 'Dejar nota'; if (clase) b.className = clase;
    b.onclick = (e) => { e.stopPropagation(); if (panel.classList.contains('visible')) cerrar(); else abrir(); };
    dentro.insertBefore(b, antes && antes.parentNode === dentro ? antes : null);
  };
  boton($('barraBotones'), $('btnAyuda'), 'btnNotas', 'principal');
  boton($('panelPlanos')?.querySelector('header'), $('btnCerrarPlanos'), 'btnNotasPlano');
  boton($('barra360'), $('btn360Volver'), 'btnNotas360');
  console.info('[notas]', PROY, N.whatsapp ? 'whatsapp ok' : 'sin whatsapp', N.correo ? 'correo ok' : 'sin correo');
}

// =============================================================================
// HERRAMIENTAS DEL VISOR (13 dic 2026, pedido del Arquitecto DEC). No cambian el modelo, los lightmaps ni la luz.
//  a) Medir con las manos o los controles      b) Panel de herramientas en la mano izquierda (transparente y minimizable)
//  c) Letreros de calibración a 1 m y a escala  d) Mover el mobiliario suelto (lista blanca «moviles» de escena.json)
//  e) Marcas con nota y minimapa                f) Guardar vista (JPG) y grabar el trayecto (MP4 en la PC)
//  g) PWA opcional (?pwa=1 o "pwa": true; solo con https real o localhost)
// Rendimiento (Quest 2): por cuadro, UN rayo BVH solo si hay herramienta activa, un rayo contra los ≤ 4 paneles y nada
// más; los lienzos se redibujan solo cuando cambian (el minimapa a 4 Hz mientras está abierto). Bitácora con ?debug=1.
// =============================================================================
const logH = (...a) => { if (DEBUG) console.log('[herramientas]', ...a); };
const COLOR_HERR = '#BB552F';
const HERR = {
  activa: null,          // 'medir' | 'mover' | 'marcar' | null (caminar / teletransporte)
  panelMin: false,       // panel de la mano izquierda minimizado a un ícono
  estado: '',            // renglón de estado del panel
  medA: null,            // primer punto de la medida en curso
  mapaVisible: false,
  hover: null,           // { mesh, id } del panel 3D bajo el rayo
  listo: false
};
// 14 dic 2026 (Arquitecto DEC): se quitó el botón «Grabar trayecto» de la barra (la sección «Trayecto y video» sigue para reproducir).
const LISTA_HERR = [['medir', 'Medir'], ['mover', 'Mover'], ['marcar', 'Modificar'], ['minimapa', 'Minimapa'],
  ['vista', 'Guardar vista'], ['piso', 'Calibrar altura (doble clic)'], ['material', 'Material'], ['limpieza', 'Limpieza de modelo'], ['caminar', 'Caminar']];
// 15 dic 2026 (Arquitecto DEC: «quiero que el botón de minimapa esté fuera de la ventana de herramientas»): en la PC y el celular estos van
// en la barra del menú, no en la ventana Herramientas. En los lentes no hay barra: ahí siguen en el panel DEC.
const EN_MENU = { caminar: 'Caminar', minimapa: 'Minimapa', piso: 'Calibrar altura' };

// ---------------------------------------------------------------- utilidades
const claveProy = () => normalizar(String(CONFIG.glb || CONFIG.titulo || 'recorrido').split('?')[0].split('/').pop().replace(/\.glb$/i, ''));
const LS = (n) => `dec_${n}_${claveProy()}`;
function leerLS(k, def) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : def; } catch { return def; } }
function guardarLS(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { console.warn('[herramientas] no se pudo guardar', k, e.message); return false; } }
function sello() { const d = new Date(), p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`; }
function descargar(nombre, contenido, tipo = 'application/json') {
  const blob = contenido instanceof Blob ? contenido : new Blob([contenido], { type: tipo });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = nombre;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  logH('descarga', nombre, blob.size, 'bytes');
}
const r3 = (n) => Math.round(n * 1000) / 1000;
const _qH = new THREE.Quaternion();
function rayoDe(obj, out = new THREE.Ray()) {
  obj.getWorldPosition(out.origin); obj.getWorldQuaternion(_qH);
  out.direction.set(0, 0, -1).applyQuaternion(_qH).normalize();
  return out;
}
function avisoH(texto, seg = 3) {
  UI.aviso(texto, seg * 1000);
  HERR.estado = texto;
  if (renderer.xr.isPresenting && (HERR.panelMin || !panelH.visible)) mostrarLetrero(texto, seg);
  logH('aviso:', texto);
  pintarListasHTML();
}
// Objeto y material que tocó un rayo de la colisión (los vértices de cada malla quedan juntos en geomColision)
function objetoDeGolpe(hit) {
  if (!hit?.face || !rangosColision.length) return { objeto: '', material: '' };
  const v = hit.face.a; let lo = 0, hi = rangosColision.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (rangosColision[mid].base <= v) lo = mid; else hi = mid - 1; }
  const m = rangosColision[lo].malla;
  let top = m; while (top.parent && top.parent !== modelo && top.parent !== escena) top = top.parent;
  return { objeto: top.name || m.name || '', material: materialesDe(m)[0]?.name || '' };
}
// 14 dic 2026 (Arquitecto DEC): «rayar y dictar cambios sobre lo que vea, elementos BIM y elementos creados en Blender». El horneado
// junta la geometría por zona; escena.json → "elementos": "elementos_piloto.json" (motor_dec/indice_elementos.py) da cada elemento
// con su caja y su origen (Archicad (BIM) / Blender (CEREBRO DEC)); la marca toma la caja más chica que contiene el punto.
const ELEM = { lista: null, pidiendo: false };
function cargarElementos() {
  if (ELEM.lista || ELEM.pidiendo || !CONFIG.elementos) return;
  ELEM.pidiendo = true;
  fetch(CONFIG.elementos).then((r) => r.ok ? r.json() : null).then((j) => { ELEM.lista = j?.elementos || []; console.info(`[marcar] ${ELEM.lista.length} elementos BIM/Blender indexados`); })
    .catch(() => { ELEM.lista = []; });
}
function elementoEn(p) {
  if (!ELEM.lista?.length) return null;
  let mejor = null, v0 = Infinity; const t = 0.03;
  for (const e of ELEM.lista) {
    if (p.x < e.a[0] - t || p.x > e.b[0] + t || p.y < e.a[1] - t || p.y > e.b[1] + t || p.z < e.a[2] - t || p.z > e.b[2] + t) continue;
    const v = Math.max(e.b[0] - e.a[0], 0.01) * Math.max(e.b[1] - e.a[1], 0.01) * Math.max(e.b[2] - e.a[2], 0.01);
    if (v < v0) { v0 = v; mejor = e; }
  }
  return mejor && { nombre: mejor.n, origen: mejor.o, clase: mejor.c || '', guid: mejor.g || '', zona: mejor.z, materiales: mejor.m || [] };
}
function superficieDe(normal) { if (!normal) return ''; return normal.y > 0.7 ? 'piso / superficie horizontal' : normal.y < -0.7 ? 'plafón' : 'muro / cara vertical'; }
function puntoCercano(p) {
  let mejor = '', d0 = Infinity;
  for (const q of [...(CONFIG.puntos || []), ...lista360().map((x) => ({ nombre: x.titulo, pos: x.pos }))]) {
    if (!q?.pos || !q.nombre) continue;
    const d = Math.hypot(q.pos[0] - p.x, q.pos[2] - p.z) + Math.abs(q.pos[1] - p.y) * 0.5;
    if (d < d0) { d0 = d; mejor = q.nombre; }
  }
  return mejor;
}
// Texto en varios renglones dentro de un ancho (lienzos 2D)
function escribirLineas(ctx, texto, x, y, ancho, alto, max = 4) {
  const palabras = String(texto || '').split(/\s+/); let linea = '', n = 0;
  for (let i = 0; i < palabras.length; i++) {
    const prueba = linea ? linea + ' ' + palabras[i] : palabras[i];
    if (ctx.measureText(prueba).width > ancho && linea) {
      if (n === max - 1) { ctx.fillText(linea + '…', x, y + n * alto); return n + 1; }
      ctx.fillText(linea, x, y + n * alto); n++; linea = palabras[i];
    } else linea = prueba;
  }
  if (linea) { ctx.fillText(linea, x, y + n * alto); n++; }
  return n;
}
function botonLienzo(ctx, b, texto, activo, hover, tam = 30) {
  ctx.fillStyle = activo ? COLOR_HERR : hover ? 'rgba(201,178,138,0.42)' : 'rgba(255,255,255,0.10)';
  ctx.beginPath(); ctx.roundRect(b.x, b.y, b.w, b.h, 14); ctx.fill();
  ctx.strokeStyle = hover ? '#ecebe7' : 'rgba(255,255,255,0.22)'; ctx.lineWidth = hover ? 3 : 1.5; ctx.stroke();
  ctx.fillStyle = '#f4f1ea'; ctx.font = `600 ${tam}px system-ui, sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText(texto, b.x + b.w / 2, b.y + b.h / 2 + 1, b.w - 16);
}

// ---------------------------------------------------------------- render a imagen (JPG de la vista y planta del minimapa)
// three aplica tone mapping y sRGB solo a la pantalla o a un destino XR. El destino se marca como XR para que la foto salga
// igual que la vista (misma exposición). Fuera del cuadro de VR se apaga xr.enabled, si no three usaría la cámara del visor.
const ocultosEnFoto = [];
function renderALienzo(cam, w, h, op = {}) {
  const rt = new THREE.WebGLRenderTarget(w, h, { depthBuffer: true });
  rt.isXRRenderTarget = true;
  const prevRT = renderer.getRenderTarget(), prevXR = renderer.xr.enabled, prevFondo = escena.background, prevOver = escena.overrideMaterial;
  const prevClear = renderer.getClearColor(new THREE.Color()), prevAlfa = renderer.getClearAlpha();
  const vis = ocultosEnFoto.concat(op.ocultar || []).map((o) => [o, o.visible]);
  vis.forEach(([o]) => (o.visible = false));
  const px = new Uint8Array(w * h * 4);
  try {
    renderer.xr.enabled = false;
    if (op.fondo !== undefined) escena.background = op.fondo;
    if (op.override) escena.overrideMaterial = op.override;
    renderer.setRenderTarget(rt);   // aquí se reserva el destino en RGBA8 (sin conversión sRGB del hardware)
    renderer.setClearColor(op.colorFondo ?? 0x000000, op.alfaFondo ?? 1);
    renderer.clear();
    rt.texture.colorSpace = renderer.outputColorSpace;   // ya reservado: solo le dice al shader que codifique a sRGB, como en la pantalla
    renderer.render(escena, cam);
    renderer.readRenderTargetPixels(rt, 0, 0, w, h, px);
  } finally {
    renderer.xr.enabled = prevXR;
    escena.background = prevFondo; escena.overrideMaterial = prevOver;
    renderer.setClearColor(prevClear, prevAlfa);
    renderer.setRenderTarget(prevRT);
    vis.forEach(([o, v]) => (o.visible = v));
    rt.dispose();
  }
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const ctx = c.getContext('2d'), img = ctx.createImageData(w, h);
  for (let y = 0; y < h; y++) img.data.set(px.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);   // WebGL lee de abajo arriba
  ctx.putImageData(img, 0, 0);
  return c;
}

// ---------------------------------------------------------------- objetos 3D comunes: láser, retícula, manos
const grupoH = new THREE.Group(); grupoH.name = 'herramientas_dec'; escena.add(grupoH);
const grupoUIH = new THREE.Group(); grupoUIH.name = 'herramientas_ui'; escena.add(grupoUIH);   // paneles: no salen en la foto
ocultosEnFoto.push(grupoUIH, letrero, logoVR, marcador, arco, esferaFundido, ...grips);
const laserH = new THREE.Line(new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(new Float32Array(6), 3)),
  new THREE.LineBasicMaterial({ color: 0xc9b28a, transparent: true, opacity: 0.85, depthTest: false, depthWrite: false }));
laserH.frustumCulled = false; laserH.renderOrder = 990; laserH.visible = false; grupoUIH.add(laserH);
const reticulaH = new THREE.Mesh(new THREE.RingGeometry(0.012, 0.022, 32),
  new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.95, depthTest: false, depthWrite: false, toneMapped: false, side: THREE.DoubleSide }));
reticulaH.renderOrder = 991; reticulaH.visible = false; grupoUIH.add(reticulaH);
function ponerLaser(origen, fin, color = 0xc9b28a) {
  const a = laserH.geometry.attributes.position;
  a.setXYZ(0, origen.x, origen.y, origen.z); a.setXYZ(1, fin.x, fin.y, fin.z); a.needsUpdate = true;
  laserH.material.color.setHex(color); laserH.visible = true;
}
function ponerReticula(punto, normal, color = 0xffffff) {
  reticulaH.position.copy(punto).addScaledVector(normal || ARRIBA, 0.004);
  reticulaH.lookAt(_tmpV.copy(reticulaH.position).add(normal || ARRIBA));
  reticulaH.material.color.setHex(color); reticulaH.visible = true;
}
const _tmpV = new THREE.Vector3(), _tmpV2 = new THREE.Vector3();

// Manos (hand-tracking): el navegador no las dibuja; se pintan las 25 articulaciones como esferas (1 llamada por mano)
const ARTIC = ['wrist', 'thumb-metacarpal', 'thumb-phalanx-proximal', 'thumb-phalanx-distal', 'thumb-tip',
  ...['index-finger', 'middle-finger', 'ring-finger', 'pinky-finger'].flatMap((d) => ['metacarpal', 'phalanx-proximal', 'phalanx-intermediate', 'phalanx-distal', 'tip'].map((s) => `${d}-${s}`))];
const manosXR = [0, 1].map((i) => {
  const h = renderer.xr.getHand(i); rig.add(h);
  const im = new THREE.InstancedMesh(new THREE.SphereGeometry(1, 8, 6),
    new THREE.MeshBasicMaterial({ color: 0xe9e2d4, transparent: true, opacity: 0.85, toneMapped: false }), ARTIC.length);
  im.frustumCulled = false; im.visible = false; rig.add(im);
  ocultosEnFoto.push(im);
  return { mano: h, malla: im };
});
const _mI = new THREE.Matrix4(), _escI = new THREE.Vector3();
function manoXR(lado) {
  for (let i = 0; i < 2; i++) if (controles[i].userData.mano === lado && controles[i].userData.fuente?.hand) return manosXR[i].mano;
  return null;
}
function actualizarManos() {
  for (let i = 0; i < 2; i++) {
    const { mano, malla } = manosXR[i];
    const activa = renderer.xr.isPresenting && !!controles[i].userData.fuente?.hand && !modo360;
    malla.visible = false;
    if (!activa) continue;
    let n = 0;
    for (const nombre of ARTIC) {
      const j = mano.joints?.[nombre]; if (!j || !j.visible) continue;
      const r = (j.jointRadius || 0.008) * 0.9; _escI.setScalar(r);
      _mI.copy(j.matrix).scale(_escI); malla.setMatrixAt(n++, _mI);
    }
    malla.count = n; malla.instanceMatrix.needsUpdate = true; malla.visible = n > 0;
  }
}
function puntaIndice(lado, out) {
  const m = manoXR(lado); const j = m?.joints?.['index-finger-tip'];
  if (!j || !j.visible) return null;
  return j.getWorldPosition(out);
}

// ---------------------------------------------------------------- paneles 3D con botones (rayo + gatillo, pellizco o dedo)
const UI3D = [];   // mallas con userData.botones [{id,x,y,w,h}] y userData.alClic(id, uv)
function registrarUI3D(malla, botones, alClic) { malla.userData.botones = botones; malla.userData.alClic = alClic; UI3D.push(malla); grupoUIH.add(malla); return malla; }
const _rcUI = new THREE.Raycaster();
function golpeUIDesde(ray) {
  const vis = UI3D.filter((m) => m.visible && m.parent);
  if (!vis.length) return null;
  _rcUI.set(ray.origin, ray.direction); _rcUI.far = 6;
  const h = _rcUI.intersectObjects(vis, false)[0];
  if (!h || !h.uv) return null;
  const m = h.object, L = m.userData.lienzo, px = h.uv.x * L.width, py = (1 - h.uv.y) * L.height;
  const b = (m.userData.botones || []).find((q) => px >= q.x && px <= q.x + q.w && py >= q.y && py <= q.y + q.h);
  return { mesh: m, id: b ? b.id : null, uv: h.uv.clone(), punto: h.point.clone(), distancia: h.distance };
}
function golpeUI(obj) { return golpeUIDesde(rayoDe(obj)); }
function clicUI(g) {
  if (!g) return false;
  logH('clic en panel', g.mesh.name, g.id);
  g.mesh.userData.alClic?.(g.id, g.uv);
  return true;
}

// ---- b) Panel de la mano izquierda
const PANEL_W = 600, PANEL_H = 846, Y_CTX = 534;   // 13 dic 2026: 9 herramientas (Material) = 5 renglones
const panelH = crearLetrero(0.17, 0.17 * PANEL_H / PANEL_W, PANEL_W, PANEL_H);
panelH.name = 'panel_herramientas'; panelH.visible = false; panelH.renderOrder = 995;
const iconoH = crearLetrero(0.05, 0.05, 128, 128);
iconoH.name = 'panel_minimizado'; iconoH.visible = false; iconoH.renderOrder = 995;
function botonesPanel() {
  const b = [{ id: 'minimizar', x: PANEL_W - 92, y: 14, w: 76, h: 60 }];
  LISTA_HERR.forEach(([id], i) => b.push({ id, x: 20 + (i % 2) * 288, y: 88 + Math.floor(i / 2) * 86, w: 272, h: 76 }));
  contextoPanel().forEach(([id], i, L) => {
    const ancho = L.length === 1 ? 560 : 272;
    b.push({ id, x: 20 + (i % 2) * 288, y: Y_CTX + Math.floor(i / 2) * 84, w: ancho, h: 72 });
  });
  return b;
}
function contextoPanel() {
  const t = HERR.activa;
  if (t === 'medir') return [['borrarMedida', 'Borrar última'], ['borrarMedidas', 'Borrar todas']];
  if (t === 'mover') return [['copiar', 'Copiar pieza'], ['borrarCopia', 'Borrar copia'], ['guardarCambios', 'Guardar cambios'], ['acomodo', 'Acomodo original']];
  if (t === 'marcar') return [...(renderer.xr.isPresenting ? [] : [['modoRayar', MODPC.modo === 'rayar' ? '● Rayar (arrastrar)' : 'Rayar (arrastrar)'], ['modoRect', MODPC.modo === 'rect' ? '● Rectángulo' : 'Rectángulo']]), ...(VOZ ? [['dictar', DICT.activo ? 'Escuchando…' : 'Dictar nota']] : []), ['borrarMarca', 'Borrar última marca'], ['exportarMarcas', 'Exportar marcas'], ['guardarCambios', 'Guardar cambios']];
  if (t === 'material') return [['matVentana', MAT.ventana.visible ? 'Cerrar muestras' : 'Ventana de muestras'], ['matOriginal', 'Regresar original'], ['matTodo', 'Regresar todo'], ['matExportar', 'Guardar cambios']];
  if (VISTAS.lista().length) return [['vistaSig', 'Ir a mis vistas →']];
  return [];
}
function textoEstado() {
  if (HERR.estado) return HERR.estado;
  const vr = renderer.xr.isPresenting;
  if (HERR.activa === 'medir') return HERR.medA ? (vr ? 'Ahora el 2º punto · gatillo o pellizco' : 'Clic en el 2º punto') : (vr ? 'Gatillo o pellizco en el 1er punto' : 'Clic en el 1er punto');
  if (HERR.activa === 'mover') return MOV.grupos.length ? (vr ? `Grip, gatillo o pellizco sobre la pieza · stick: girar · ${MOV.grupos.length} piezas` : `Arrastra la pieza · rueda o Q / E: girar · ${MOV.grupos.length} piezas`) : 'Este modelo no trae piezas sueltas (ver «moviles»)';
  if (HERR.activa === 'marcar') return vr ? 'Gatillo o pellizco: pin con número · sostén para rayar' : 'Clic sobre muro, piso o mueble: pin con número y nota';
  if (HERR.activa === 'material') return MAT.sel ? `Material: ${nombreLegible(MAT.sel)}${MAT.cambios[MAT.sel] ? ' (cambiado)' : ''}` : (vr ? 'Gatillo o pellizco sobre una superficie: leer su material' : 'Clic sobre una superficie: leer su material');
  return vr ? 'Gatillo: teletransporte · X: minimizar este panel' : 'Clic en el piso: ir ahí · elige una herramienta';
}
let firmaPanel = '';
function dibujarPanel(forzar = false) {
  const botones = botonesPanel();
  const firma = [HERR.activa, HERR.hover?.mesh === panelH ? HERR.hover.id : '', textoEstado(), MED.lista.length, MARCAS.lista.length,
    MOV.movidas(), MOV.copias(), HERR.mapaVisible, TRAY.grabando ? Math.floor(TRAY.t) : -1, DICT.activo, VISTAS.lista().length, PISO.ajuste, MAT.sel, MAT.ventana.visible].join('|');
  if (!forzar && firma === firmaPanel) return;
  firmaPanel = firma;
  panelH.userData.botones = botones;
  const { ctx, lienzo, tex } = panelH.userData, W = lienzo.width, H = lienzo.height;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = 'rgba(17,18,20,0.62)';   // fondo semitransparente (≈ 0.62); el texto va opaco para que se lea
  ctx.beginPath(); ctx.roundRect(2, 2, W - 4, H - 4, 30); ctx.fill();
  ctx.fillStyle = COLOR_HERR; ctx.fillRect(28, 26, 10, 36);
  ctx.fillStyle = '#f4f1ea'; ctx.font = '600 34px system-ui, sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  ctx.fillText('Herramientas DEC', 52, 45);
  const hov = HERR.hover?.mesh === panelH ? HERR.hover.id : null;
  const rot = Object.fromEntries(LISTA_HERR);
  if (TRAY.grabando) rot.trayecto = `Detener (${Math.floor(TRAY.t)} s)`;
  if (HERR.mapaVisible) rot.minimapa = 'Ocultar mapa';
  const ctxt = Object.fromEntries(contextoPanel());
  for (const b of botones) {
    if (b.id === 'minimizar') { botonLienzo(ctx, b, '—', false, hov === b.id, 40); continue; }
    const activo = b.id === HERR.activa || (b.id === 'caminar' && !HERR.activa) || (b.id === 'trayecto' && TRAY.grabando) || (b.id === 'minimapa' && HERR.mapaVisible);
    botonLienzo(ctx, b, rot[b.id] || ctxt[b.id] || b.id, activo, hov === b.id, b.y >= Y_CTX ? 27 : 31);
  }
  ctx.fillStyle = 'rgba(255,255,255,0.18)'; ctx.fillRect(20, Y_CTX + 174, W - 40, 2);
  ctx.fillStyle = '#ecebe7'; ctx.font = '500 27px system-ui, sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
  escribirLineas(ctx, textoEstado(), 24, Y_CTX + 188, W - 48, 34, 2);
  ctx.fillStyle = '#b9b3a7'; ctx.font = '400 23px system-ui, sans-serif';
  ctx.fillText(`${MED.lista.length} medidas · ${MARCAS.lista.length} marcas · ${MOV.movidas()} piezas movidas · ${MOV.copias()} copias · ${VISTAS.lista().length} vistas · ${Object.keys(MAT.cambios).length} materiales`, 24, Y_CTX + 264, W - 48);
  tex.needsUpdate = true;
}
function dibujarIcono() {
  const { ctx, lienzo, tex } = iconoH.userData, W = lienzo.width;
  ctx.clearRect(0, 0, W, W);
  ctx.fillStyle = 'rgba(187,85,47,0.85)'; ctx.beginPath(); ctx.arc(W / 2, W / 2, W / 2 - 4, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = '#fff'; ctx.font = '700 34px system-ui, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText('DEC', W / 2, W / 2 - 14);
  ctx.fillRect(W / 2 - 24, W / 2 + 14, 48, 5); ctx.fillRect(W / 2 - 24, W / 2 + 26, 48, 5);
  tex.needsUpdate = true;
  iconoH.userData.botones = [{ id: 'restaurar', x: 0, y: 0, w: W, h: W }];
}
registrarUI3D(panelH, [], (id) => ejecutarHerr(id));
registrarUI3D(iconoH, [], () => alternarPanelVR(false));
function alternarPanelVR(min) {
  HERR.panelMin = typeof min === 'boolean' ? min : !HERR.panelMin;
  HERR.estado = '';
  logH('panel', HERR.panelMin ? 'minimizado' : 'restaurado');
}
// Ancla: muñeca izquierda (manos) o el grip del control izquierdo. El panel flota arriba de la mano y mira a la cabeza.
const _ancla = new THREE.Vector3(), _cab = new THREE.Vector3();
function anclaIzquierda(out) {
  const m = manoXR('left'); const w = m?.joints?.wrist;
  if (w && w.visible) { w.getWorldPosition(out); return 'mano'; }
  const k = controles.findIndex((c) => c.userData.mano === 'left' && c.userData.fuente && !c.userData.fuente.hand);
  if (k >= 0) { grips[k].getWorldPosition(out); return 'control'; }
  return null;
}
// Gesto: palma izquierda hacia la cara 0.8 s = minimizar / restaurar (la palma es −Y de la muñeca en WebXR)
const PALMA = { t: 0, armado: true };
function revisarGestoPalma(dt) {
  const m = manoXR('left'); const w = m?.joints?.wrist;
  if (!w || !w.visible) { PALMA.t = 0; return; }
  w.getWorldPosition(_tmpV); w.getWorldQuaternion(_qH);
  const palma = _tmpV2.set(0, -1, 0).applyQuaternion(_qH);
  const haciaCara = posCabeza(_cab).sub(_tmpV).normalize();
  const d = palma.dot(haciaCara);
  if (d < 0.2) { PALMA.armado = true; PALMA.t = 0; return; }
  if (d > 0.8 && PALMA.armado) {
    PALMA.t += dt;
    if (PALMA.t > 0.8) { PALMA.armado = false; PALMA.t = 0; alternarPanelVR(); logH('gesto palma → panel', HERR.panelMin ? 'min' : 'max'); }
  } else PALMA.t = 0;
}
function actualizarPanelVR(dt) {
  const enVR = renderer.xr.isPresenting && !modo360 && !REPRO.activo;
  const tipo = enVR ? anclaIzquierda(_ancla) : null;
  panelH.visible = !!tipo && !HERR.panelMin;
  iconoH.visible = !!tipo && HERR.panelMin;
  if (!tipo) return;
  revisarGestoPalma(dt);
  const c = posCabeza(_cab);
  const obj = HERR.panelMin ? iconoH : panelH;
  const alto = HERR.panelMin ? 0.07 : 0.15;
  obj.position.copy(_ancla); obj.position.y += alto;
  _tmpV.copy(c).sub(obj.position); _tmpV.y = 0;
  if (_tmpV.lengthSq() > 1e-6) obj.position.addScaledVector(_tmpV.normalize(), 0.03);
  obj.lookAt(c);
  if (obj === panelH) dibujarPanel();
}

// ---- c) Letrero de calibración: 0.25 m de ancho, a 1.0 m de los ojos, a la altura de la vista, de frente (yaw)
const CAL_W = 640, CAL_H = 400;
const tarjetaCal = crearLetrero(0.25, 0.25 * CAL_H / CAL_W, CAL_W, CAL_H);
tarjetaCal.name = 'tarjeta_calibracion'; tarjetaCal.visible = false; tarjetaCal.renderOrder = 996;
const CAL = { t: 0, texto: '', meta: new THREE.Vector3() };
registrarUI3D(tarjetaCal, [], (id) => {
  if (id === 'borrar') { guardarAjustePiso(0); aplicarAjustePiso(); avisoCalibracion('Corrección borrada: se usa el piso del Quest', 4); }
  if (id === 'cerrar') { tarjetaCal.visible = false; CAL.t = 0; }
});
function dibujarTarjetaCal() {
  const { ctx, lienzo, tex } = tarjetaCal.userData, W = lienzo.width, H = lienzo.height;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = 'rgba(17,18,20,0.88)'; ctx.beginPath(); ctx.roundRect(2, 2, W - 4, H - 4, 26); ctx.fill();
  ctx.strokeStyle = COLOR_HERR; ctx.lineWidth = 4; ctx.stroke();
  ctx.fillStyle = '#c9b28a'; ctx.font = '600 26px system-ui, sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
  ctx.fillText('CALIBRAR PISO · ALTURA', 28, 22);
  ctx.fillStyle = '#f4f1ea'; ctx.font = '500 36px system-ui, sans-serif';
  escribirLineas(ctx, CAL.texto, 28, 66, W - 56, 44, 4);
  const ojos = renderer.xr.isPresenting ? posCabeza(_cab).y - rig.position.y : null;
  ctx.fillStyle = '#b9b3a7'; ctx.font = '400 25px system-ui, sans-serif';
  ctx.fillText(`${textoAjustePiso()}${ojos ? ` · ojos a ${ojos.toFixed(2)} m` : ''}`, 28, 252, W - 56);
  const b = [];
  if (PISO.ajuste) b.push({ id: 'borrar', x: 24, y: 300, w: 290, h: 76 });
  b.push({ id: 'cerrar', x: PISO.ajuste ? 330 : 175, y: 300, w: 290, h: 76 });
  const hov = HERR.hover?.mesh === tarjetaCal ? HERR.hover.id : null;
  b.forEach((q) => botonLienzo(ctx, q, q.id === 'borrar' ? 'Borrar corrección' : 'Cerrar', false, hov === q.id, 30));
  tarjetaCal.userData.botones = b;
  tex.needsUpdate = true;
}
function colocarTarjetaCal(inmediato) {
  const c = posCabeza(_cab), d = _tmpV; camara.getWorldDirection(d); d.y = 0;
  if (d.lengthSq() < 1e-6) d.set(0, 0, -1);
  d.normalize();
  CAL.meta.copy(c).addScaledVector(d, 1.0); CAL.meta.y = c.y;   // 1.0 m frente a los ojos, a la altura de la vista
  if (inmediato) tarjetaCal.position.copy(CAL.meta);
}
function avisoCalibracion(texto, seg = 5) {
  UI.aviso(texto, seg * 1000);
  logH('calibración:', texto);
  if (!renderer.xr.isPresenting) return;
  CAL.texto = texto; CAL.t = seg;
  if (!tarjetaCal.visible) colocarTarjetaCal(true);
  tarjetaCal.material.opacity = 1; tarjetaCal.visible = true;
  dibujarTarjetaCal();
}
function actualizarTarjetaCal(dt) {
  if (!tarjetaCal.visible) return;
  if (!renderer.xr.isPresenting) { tarjetaCal.visible = false; return; }
  const c = posCabeza(_cab);
  // Si la cabeza se voltea más de 40°, la tarjeta se vuelve a poner enfrente (suave); siempre a 1 m y de frente
  _tmpV.copy(tarjetaCal.position).sub(c); _tmpV.y = 0;
  const f = _tmpV2; camara.getWorldDirection(f); f.y = 0;
  if (_tmpV.lengthSq() > 1e-6 && f.lengthSq() > 1e-6 && _tmpV.normalize().dot(f.normalize()) < 0.77) colocarTarjetaCal(false);
  else if (Math.abs(tarjetaCal.position.distanceTo(c) - 1) > 0.25) colocarTarjetaCal(false);
  if (CAL.meta.lengthSq()) tarjetaCal.position.lerp(CAL.meta, 1 - Math.exp(-dt * 4));
  tarjetaCal.lookAt(c.x, tarjetaCal.position.y, c.z);   // billboard solo en yaw
  const sobre = HERR.hover?.mesh === tarjetaCal;
  if (!sobre) CAL.t -= dt;
  const hv = sobre ? HERR.hover.id : null;
  if (hv !== (tarjetaCal.userData.hv ?? null)) { tarjetaCal.userData.hv = hv; dibujarTarjetaCal(); }
  if (CAL.t < 0.6) tarjetaCal.material.opacity = Math.max(0, CAL.t / 0.6);
  if (CAL.t <= 0) tarjetaCal.visible = false;
}

// ---------------------------------------------------------------- a) Medir
const MED = { lista: [], grupo: new THREE.Group(), vista: [], previa: null };
MED.grupo.name = 'medidas'; grupoH.add(MED.grupo);
const MAT_COTA = new THREE.LineBasicMaterial({ color: 0xbb552f, depthTest: false, depthWrite: false, transparent: true, toneMapped: false });
const MAT_PUNTO = new THREE.MeshBasicMaterial({ color: 0xbb552f, depthTest: false, depthWrite: false, transparent: true, toneMapped: false });
const GEO_PUNTO = new THREE.SphereGeometry(0.012, 12, 8);
function etiquetaCota(texto) {
  const c = document.createElement('canvas'); c.width = 320; c.height = 96;
  const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, depthWrite: false, toneMapped: false, transparent: true }));
  s.scale.set(0.24, 0.072, 1); s.renderOrder = 980;
  s.userData = { c, tex, texto: null };
  textoCota(s, texto);
  return s;
}
function textoCota(s, texto) {
  if (s.userData.texto === texto) return;
  s.userData.texto = texto;
  const { c, tex } = s.userData, x = c.getContext('2d');
  x.clearRect(0, 0, c.width, c.height);
  x.fillStyle = 'rgba(17,18,20,0.86)'; x.beginPath(); x.roundRect(4, 4, c.width - 8, c.height - 8, 22); x.fill();
  x.strokeStyle = COLOR_HERR; x.lineWidth = 4; x.stroke();
  x.fillStyle = '#fff'; x.font = '700 54px system-ui, sans-serif'; x.textAlign = 'center'; x.textBaseline = 'middle';
  x.fillText(texto, c.width / 2, c.height / 2 + 2);
  tex.needsUpdate = true;
}
function objetosCota(a, b) {
  const g = new THREE.Group();
  const linea = new THREE.Line(new THREE.BufferGeometry().setFromPoints([a, b]), MAT_COTA); linea.renderOrder = 979; linea.frustumCulled = false;
  const pa = new THREE.Mesh(GEO_PUNTO, MAT_PUNTO), pb = new THREE.Mesh(GEO_PUNTO, MAT_PUNTO);
  pa.position.copy(a); pb.position.copy(b); pa.renderOrder = pb.renderOrder = 979;
  const et = etiquetaCota(`${a.distanceTo(b).toFixed(2)} m`);
  et.position.copy(a).add(b).multiplyScalar(0.5); et.position.y += 0.05;
  g.add(linea, pa, pb, et);
  return g;
}
// Libera lienzos y geometrías al repintar (las cotas y los pines se rehacen enteros; son pocos)
function vaciar(g) {
  for (const o of [...g.children]) {
    o.traverse((x) => {
      if (x.isSprite) { x.material.map?.dispose(); x.material.dispose(); }
      else if (x.geometry && x.geometry !== GEO_PUNTO) x.geometry.dispose();
    });
    g.remove(o);
  }
}
function pintarMedidas() {
  vaciar(MED.grupo);
  for (const m of MED.lista) MED.grupo.add(objetosCota(new THREE.Vector3().fromArray(m.a), new THREE.Vector3().fromArray(m.b)));
  if (HERR.medA) { const p = new THREE.Mesh(GEO_PUNTO, MAT_PUNTO); p.position.copy(HERR.medA); p.renderOrder = 979; MED.grupo.add(p); }
  pintarListasHTML(); pintarListaMedirT();
}
function puntoMedida(punto) {
  if (!HERR.medA) { HERR.medA = punto.clone(); HERR.estado = 'Primer punto puesto · ahora el segundo'; pintarMedidas(); logH('medir: punto A', punto.toArray().map(r3)); return; }
  const a = HERR.medA, b = punto.clone(), d = a.distanceTo(b);
  HERR.medA = null;
  if (d < 0.005) { avisoH('Los dos puntos son el mismo; vuelve a medir', 2); pintarMedidas(); return; }
  MED.lista.push({ n: MED.lista.length + 1, a: a.toArray().map(r3), b: b.toArray().map(r3), d: r3(d), fecha: new Date().toISOString(), lugar: puntoCercano(a) });
  guardarLS(LS('medidas'), MED.lista);
  quitarPrevia();
  pintarMedidas();
  avisoH(`Medida ${MED.lista.length}: ${d.toFixed(2)} m`, 3);
  logH('medir:', d.toFixed(3), 'm');
}
function borrarMedida(todas) {
  if (HERR.medA && !todas) { HERR.medA = null; quitarPrevia(); pintarMedidas(); return; }
  if (todas) MED.lista.length = 0; else MED.lista.pop();
  HERR.medA = null; quitarPrevia();
  guardarLS(LS('medidas'), MED.lista); pintarMedidas();
  avisoH(todas ? 'Medidas borradas' : `Quedan ${MED.lista.length} medidas`, 2);
}
// Cota previa (VR): del primer punto a la retícula, con su letrero; se actualiza solo si cambia el centímetro
function ponerPrevia(b) {
  if (!HERR.medA) { quitarPrevia(); return; }
  if (!MED.previa) {
    const linea = new THREE.Line(new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(new Float32Array(6), 3)), MAT_COTA);
    linea.frustumCulled = false; linea.renderOrder = 979;
    MED.previa = { linea, et: etiquetaCota('') }; grupoUIH.add(linea, MED.previa.et);
  }
  const a = HERR.medA, pos = MED.previa.linea.geometry.attributes.position;
  pos.setXYZ(0, a.x, a.y, a.z); pos.setXYZ(1, b.x, b.y, b.z); pos.needsUpdate = true;
  MED.previa.et.position.copy(a).add(b).multiplyScalar(0.5); MED.previa.et.position.y += 0.05;
  textoCota(MED.previa.et, `${a.distanceTo(b).toFixed(2)} m`);
  MED.previa.linea.visible = MED.previa.et.visible = true;
}
function quitarPrevia() { if (MED.previa) MED.previa.linea.visible = MED.previa.et.visible = false; }

// ---------------------------------------------------------------- a2) Medir práctico en todo equipo (13 dic 2026, Arquitecto DEC:
// «en el celular es difícil, por el tamaño de pantalla no se usa bien, al igual que lo de caminar»)
// Celular / tableta (pantalla táctil o ancho < 900 px): mira al centro, no al dedo. Cruz fija al centro, lupa arriba de la cruz,
// botón grande «Punto», cota previa en vivo, imán (esquina / arista / muro / piso) y enderezado a horizontal o vertical (< 5°).
// Mientras se mide no se camina por accidente: el joystick y el toque para teletransportar se apagan («Caminar / Medir» alterna).
// PC: clic directo con el mismo imán y cota previa junto al cursor. VR: igual que antes, con el imán y la cota previa.
// Rendimiento: con Medir apagado no corre nada; encendido, 1 rayo BVH por cuadro (+ hasta 3 de prueba de arista) y la lupa a 10 Hz.
const MEDT = { activo: false, caminar: false, res: null, lupaT: 0, lupaRT: null, lupaPx: null, lupaImg: null, camLupa: null, raton: null, ratonMovio: false, borrarT: 0, lista: false };
const TOL_IMAN_PX = { tactil: 22, raton: 12 };
const ANG_IMAN_VR = THREE.MathUtils.degToRad(1.6);
const ENDEREZAR = Math.sin(THREE.MathUtils.degToRad(5));
function esTactilMedir() { return !renderer.xr.isPresenting && (window.matchMedia('(pointer: coarse)').matches || innerWidth < 900); }
const _im = { a: new THREE.Vector3(), b: new THREE.Vector3(), c: new THREE.Vector3(), q: new THREE.Vector3(), w: new THREE.Vector3(), n: new THREE.Vector3(), d: new THREE.Vector3(), cen: new THREE.Vector3() };
function puntoEnSegmento(p, a, b, out) {
  const ab = _im.d.subVectors(b, a), t = THREE.MathUtils.clamp(_tmpV2.subVectors(p, a).dot(ab) / (ab.lengthSq() || 1), 0, 1);
  return out.copy(a).addScaledVector(ab, t);
}
// ¿La arista es real? Se lanza un rayo apenas del otro lado: si cambia la normal o salta la distancia, hay arista
function aristaReal(origen, q, n, cen, dist) {
  _im.w.subVectors(q, cen); _im.w.addScaledVector(n, -_im.w.dot(n));
  if (_im.w.lengthSq() < 1e-10) return false;
  _im.w.normalize();
  const sonda = _tmpV2.copy(q).addScaledVector(_im.w, Math.max(0.004, dist * 0.004));
  const dir = sonda.sub(origen);
  const h = lanzarRayo(origen, dir, dist * 3 + 1);
  if (!h) return true;
  return h.face.normal.dot(n) < 0.9 || Math.abs(h.distance - dir.length()) > 0.03;
}
// Imán: el punto se pega a la esquina o arista más cercana dentro de la tolerancia angular; si no, al muro o piso que toca el rayo
function imanMedir(origen, dir, tolAng) {
  const h = lanzarRayo(origen, dir, 200);
  if (!h) return null;
  const pos = geomColision.attributes.position, idx = geomColision.index, f = h.faceIndex;
  const ia = idx ? idx.getX(3 * f) : 3 * f, ib = idx ? idx.getX(3 * f + 1) : 3 * f + 1, ic = idx ? idx.getX(3 * f + 2) : 3 * f + 2;
  const V = [_im.a.fromBufferAttribute(pos, ia), _im.b.fromBufferAttribute(pos, ib), _im.c.fromBufferAttribute(pos, ic)];
  const n = _im.n.copy(h.face.normal), tol = Math.tan(tolAng) * h.distance;
  let punto = h.point.clone(), tipo = Math.abs(n.y) > 0.85 ? (n.y < 0 ? 'plafón' : Math.abs(h.point.y - pisoReal) < 0.12 ? 'piso' : 'cara horizontal') : Math.abs(n.y) < 0.25 ? 'muro' : 'superficie';
  // esquina: vértice del triángulo cerca del punto (en VR / celular la tolerancia es angular)
  let mejor = tol;
  for (const v of V) { const d = v.distanceTo(h.point); if (d < mejor) { mejor = d; punto = v.clone(); tipo = 'esquina'; } }
  if (tipo !== 'esquina') {
    _im.cen.copy(V[0]).add(V[1]).add(V[2]).divideScalar(3);
    let mejorA = tol, qa = null;
    for (let k = 0; k < 3; k++) {
      const q = puntoEnSegmento(h.point, V[k], V[(k + 1) % 3], new THREE.Vector3()), d = q.distanceTo(h.point);
      if (d < mejorA && aristaReal(origen, q, n, _im.cen, h.distance)) { mejorA = d; qa = q; }
    }
    if (qa) { punto = qa; tipo = 'arista'; }
  }
  // enderezar respecto al 1er punto (no en esquinas: ahí manda la esquina)
  let recto = '';
  if (HERR.medA && tipo !== 'esquina') {
    const d = _im.d.subVectors(punto, HERR.medA), L = d.length();
    if (L > 0.05) {
      const s = Math.abs(d.y) / L;
      if (s < ENDEREZAR && Math.abs(d.y) > 1e-4) { punto.y = HERR.medA.y; recto = 'horizontal'; }
      else if (s > Math.cos(THREE.MathUtils.degToRad(5)) && Math.hypot(d.x, d.z) > 1e-4) { punto.x = HERR.medA.x; punto.z = HERR.medA.z; recto = 'vertical'; }
    }
  }
  return { punto, tipo, recto, normal: n.clone(), golpe: h };
}
function tolDesdePx(px) { return THREE.MathUtils.degToRad(camara.fov) * px / innerHeight; }
function textoIman(r) { return r ? `${r.tipo}${r.recto ? ' · ' + r.recto : ''}` : 'sin superficie'; }

// ---- capa HTML: cruz, lupa, letreros y barra inferior (celular) + letrero junto al cursor (PC)
function prepararMedirTactil() {
  const css = document.createElement('style');
  css.textContent = `
  #medirT { position: absolute; inset: 0; pointer-events: none; display: none; z-index: 13; }
  body.medirTactil #medirT { display: block; }
  body.medirTactil #barraBotones, body.medirTactil #panelHerr, body.medirTactil #rotulo, body.medirTactil #titulo { display: none !important; }
  body.medirTactil:not(.medirCaminar) #stick { display: none !important; }
  body.medirTactil #stick { bottom: calc(var(--barraMedir, 150px) + 40px) !important; }
  #medirT .cruz { position: absolute; left: 50%; top: 50%; width: 44px; height: 44px; transform: translate(-50%, -50%); }
  #medirT .cruz::before, #medirT .cruz::after { content: ""; position: absolute; background: #fff; box-shadow: 0 0 0 1.5px rgba(0,0,0,.75); }
  #medirT .cruz::before { left: 21px; top: 0; width: 2px; height: 44px; }
  #medirT .cruz::after { top: 21px; left: 0; height: 2px; width: 44px; }
  #medirT .cruz i { position: absolute; left: 17px; top: 17px; width: 10px; height: 10px; border-radius: 50%; border: 2px solid var(--naranja, #bb552f); box-sizing: border-box; }
  #medirT .lupa { position: absolute; left: 50%; top: calc(50% - 196px); width: 140px; height: 140px; transform: translateX(-50%); border-radius: 50%;
    overflow: hidden; border: 3px solid #fff; box-shadow: 0 0 0 2px rgba(0,0,0,.6), 0 6px 18px rgba(0,0,0,.45); background: #222; }
  #medirT .lupa canvas { width: 100%; height: 100%; display: block; }
  #medirT .lupa::before, #medirT .lupa::after { content: ""; position: absolute; background: rgba(255,255,255,.9); }
  #medirT .lupa::before { left: 69px; top: 50px; width: 2px; height: 40px; } #medirT .lupa::after { top: 69px; left: 50px; height: 2px; width: 40px; }
  #medirT .iman { position: absolute; left: 50%; top: calc(50% + 34px); transform: translateX(-50%); font: 700 18px system-ui, sans-serif; color: #fff;
    background: rgba(17,18,20,.88); border: 2px solid var(--naranja, #bb552f); border-radius: 999px; padding: 4px 14px; white-space: nowrap; }
  #medirT .cota { position: absolute; left: 50%; top: calc(50% + 78px); transform: translateX(-50%); font: 800 30px system-ui, sans-serif; color: #fff;
    background: rgba(17,18,20,.92); border-radius: 14px; padding: 6px 16px; white-space: nowrap; display: none; }
  #medirT .barra { position: absolute; left: 0; right: 0; bottom: 0; pointer-events: auto; display: flex; align-items: center; justify-content: center; gap: 10px;
    padding: 10px max(12px, env(safe-area-inset-right)) max(12px, env(safe-area-inset-bottom)) max(12px, env(safe-area-inset-left));
    background: linear-gradient(transparent, rgba(0,0,0,.55) 40%); flex-wrap: wrap; }
  #medirT .barra button { min-height: 48px; min-width: 64px; font: 600 15px system-ui, sans-serif; border-radius: 14px; padding: 8px 12px; }
  #medirT .barra button.punto { width: 72px; height: 72px; border-radius: 50%; background: var(--naranja, #bb552f); border-color: #fff; color: #fff; font-size: 16px; }
  #medirT .barra button.activo { background: var(--naranja, #bb552f); color: #fff; }
  #medirT .listaM { position: absolute; left: max(12px, env(safe-area-inset-left)); right: max(12px, env(safe-area-inset-right)); bottom: calc(var(--barraMedir, 150px) + 8px);
    max-height: 32vh; overflow: auto; pointer-events: auto; background: rgba(17,18,20,.94); border: 1px solid var(--borde, #444); border-radius: 14px; padding: 10px 12px;
    font: 500 17px system-ui, sans-serif; color: #fff; display: none; }
  #medirT .listaM.abierta { display: block; }
  #medirT .listaM .fila { display: flex; gap: 8px; margin: 8px 0 2px; } #medirT .listaM .fila button { flex: 1; min-height: 44px; font-size: 15px; }
  #medirT .listaM div.m { padding: 4px 0; border-bottom: 1px solid rgba(255,255,255,.08); }
  #medirPC { position: absolute; pointer-events: none; display: none; z-index: 13; font: 700 18px system-ui, sans-serif; color: #fff; background: rgba(17,18,20,.9);
    border: 2px solid var(--naranja, #bb552f); border-radius: 10px; padding: 3px 10px; white-space: nowrap; transform: translate(16px, 14px); }`;
  document.head.appendChild(css);
  const d = document.createElement('div'); d.id = 'medirT';
  d.innerHTML = `<div class="lupa"><canvas width="140" height="140"></canvas></div><div class="cruz"><i></i></div>
    <div class="iman">apunta con la cruz</div><div class="cota"></div>
    <div class="listaM"><div class="lm"></div><div class="fila"><button data-mt="copiar">Copiar</button><button data-mt="compartir">Compartir</button></div></div>
    <div class="barra"><button data-mt="deshacer">Deshacer</button><button data-mt="borrar">Borrar todas</button>
      <button data-mt="punto" class="punto">Punto</button><button data-mt="lista">Medidas (0)</button><button data-mt="caminar">Caminar</button><button data-mt="listo">Listo</button></div>`;
  $('hud').appendChild(d);
  ['keydown', 'keyup', 'pointerdown', 'pointerup', 'click', 'wheel', 'touchstart'].forEach((t) => d.querySelector('.barra').addEventListener(t, (e) => e.stopPropagation(), { passive: true }));
  ['pointerdown', 'pointerup', 'click', 'wheel', 'touchstart'].forEach((t) => d.querySelector('.listaM').addEventListener(t, (e) => e.stopPropagation(), { passive: true }));
  d.querySelectorAll('[data-mt]').forEach((b) => (b.onclick = () => botonMedirT(b.dataset.mt, b)));
  MEDT.lupaImg = d.querySelector('.lupa canvas').getContext('2d');
  const pc = document.createElement('div'); pc.id = 'medirPC'; $('hud').appendChild(pc);
  lienzo.addEventListener('pointermove', (e) => {
    if (HERR.activa !== 'medir' || MEDT.activo || e.pointerType === 'touch') return;
    MEDT.raton = { x: e.clientX, y: e.clientY }; MEDT.ratonMovio = true;
  }, { passive: true });
  lienzo.addEventListener('pointerleave', () => { MEDT.raton = null; $('medirPC').style.display = 'none'; reticulaH.visible = false; quitarPrevia(); });
}
function altoBarraMedir() { const b = $('medirT')?.querySelector('.barra'); if (b) document.body.style.setProperty('--barraMedir', b.offsetHeight + 'px'); }   // la lista y el joystick quedan arriba de la barra
function textoMedidas() { return MED.lista.map((m) => `${m.n}. ${m.d.toFixed(2)} m${m.lugar ? ' · ' + m.lugar : ''}`).join('\n'); }
function pintarListaMedirT() {
  const d = $('medirT'); if (!d) return;
  d.querySelector('[data-mt="lista"]').textContent = `Medidas (${MED.lista.length})`;
  const lm = d.querySelector('.lm');
  lm.innerHTML = MED.lista.length ? '' : '<small>Sin medidas todavía.</small>';
  for (const m of MED.lista) { const x = document.createElement('div'); x.className = 'm'; x.textContent = `${m.n}. ${m.d.toFixed(2)} m${m.lugar ? ' · ' + m.lugar : ''}`; lm.appendChild(x); }
}
function botonMedirT(id, b) {
  switch (id) {
    case 'punto':
      if (!MEDT.res) { avisoH('La cruz no toca el modelo: mueve la vista', 2); return; }
      puntoMedida(MEDT.res.punto);
      if (MEDT.res.recto && !HERR.medA) avisoH(`Enderezada a ${MEDT.res.recto}`, 2);
      navigator.vibrate?.(15);
      break;
    case 'deshacer': borrarMedida(false); break;
    case 'borrar':
      if (performance.now() - MEDT.borrarT > 3000) { MEDT.borrarT = performance.now(); b.textContent = '¿Seguro? toca otra vez'; setTimeout(() => (b.textContent = 'Borrar todas'), 3000); return; }
      MEDT.borrarT = 0; b.textContent = 'Borrar todas'; borrarMedida(true); break;
    case 'lista': MEDT.lista = !MEDT.lista; $('medirT').querySelector('.listaM').classList.toggle('abierta', MEDT.lista); altoBarraMedir(); break;
    case 'caminar':
      MEDT.caminar = !MEDT.caminar; b.classList.toggle('activo', MEDT.caminar); b.textContent = MEDT.caminar ? 'Medir' : 'Caminar';
      document.body.classList.toggle('medirCaminar', MEDT.caminar);
      avisoH(MEDT.caminar ? 'Caminar: joystick y toque al piso activos' : 'Medir: el joystick no camina; arrastra para mirar', 2.5);
      break;
    case 'listo': setHerramienta(null); break;
    case 'copiar': {
      const t = textoMedidas(); if (!t) { avisoH('No hay medidas', 2); return; }
      (navigator.clipboard?.writeText(t) || Promise.reject()).then(() => avisoH('Medidas copiadas', 2), () => avisoH('No se pudo copiar', 2)); break;
    }
    case 'compartir': {
      const t = textoMedidas(); if (!t) { avisoH('No hay medidas', 2); return; }
      if (navigator.share) navigator.share({ title: `Medidas · ${CONFIG.titulo || 'recorrido'}`, text: t }).catch(() => {});
      else (navigator.clipboard?.writeText(t) || Promise.reject()).then(() => avisoH('Este equipo no comparte; se copiaron', 2.5), () => {});
      break;
    }
    default: break;
  }
  pintarListaMedirT();
}
function alCambiarHerrMedir(activa) {
  MEDT.activo = activa && esTactilMedir();
  document.body.classList.toggle('medirTactil', MEDT.activo);
  if (!MEDT.activo) { document.body.classList.remove('medirCaminar'); MEDT.caminar = false; const b = $('medirT')?.querySelector('[data-mt="caminar"]'); if (b) { b.textContent = 'Caminar'; b.classList.remove('activo'); } }
  if (MEDT.activo) { vecStick.x = vecStick.y = 0; pintarListaMedirT(); requestAnimationFrame(altoBarraMedir); }
  if (!activa) { MEDT.res = null; MEDT.raton = null; const pc = $('medirPC'); if (pc) pc.style.display = 'none'; }
  if (!MEDT.activo && MEDT.lupaRT) { MEDT.lupaRT.dispose(); MEDT.lupaRT = null; MEDT.lupaPx = null; }
}
// Lupa: render chico (140 px) a 2.5× con la misma cámara, 10 veces por segundo
function pintarLupa() {
  if (!MEDT.lupaRT) {
    MEDT.lupaRT = new THREE.WebGLRenderTarget(140, 140, { depthBuffer: true }); MEDT.lupaRT.isXRRenderTarget = true;
    MEDT.lupaPx = new Uint8Array(140 * 140 * 4); MEDT.lupaDatos = MEDT.lupaImg.createImageData(140, 140);
    MEDT.camLupa = new THREE.PerspectiveCamera(30, 1, 0.05, 400);
  }
  const cl = MEDT.camLupa; camara.getWorldPosition(cl.position); camara.getWorldQuaternion(cl.quaternion);
  cl.fov = camara.fov / 2.5; cl.updateProjectionMatrix(); cl.updateMatrixWorld();
  const rt = MEDT.lupaRT, prevRT = renderer.getRenderTarget();
  const ocultos = ocultosEnFoto.filter((o) => o !== grupoUIH).map((o) => [o, o.visible]); ocultos.forEach(([o]) => (o.visible = false));
  try {
    renderer.setRenderTarget(rt); renderer.clear(); rt.texture.colorSpace = renderer.outputColorSpace;
    renderer.render(escena, cl);
    renderer.readRenderTargetPixels(rt, 0, 0, 140, 140, MEDT.lupaPx);
  } finally { renderer.setRenderTarget(prevRT); ocultos.forEach(([o, v]) => (o.visible = v)); }
  const D = MEDT.lupaDatos.data, P = MEDT.lupaPx;
  for (let y = 0; y < 140; y++) D.set(P.subarray((139 - y) * 560, (140 - y) * 560), y * 560);
  MEDT.lupaImg.putImageData(MEDT.lupaDatos, 0, 0);
  // punto del imán dentro de la lupa
  if (MEDT.res) {
    const p = _tmpV2.copy(MEDT.res.punto).project(cl);
    if (Math.abs(p.x) < 1 && Math.abs(p.y) < 1) {
      const x = MEDT.lupaImg; x.beginPath(); x.arc((p.x + 1) * 70, (1 - p.y) * 70, 6, 0, Math.PI * 2);
      x.lineWidth = 3; x.strokeStyle = MEDT.res.tipo === 'esquina' || MEDT.res.tipo === 'arista' ? '#ffb000' : '#bb552f'; x.stroke();
    }
  }
}
const _rcM = new THREE.Raycaster(), _ndcM = new THREE.Vector2();
function cotaPreviaTexto(p) { return HERR.medA ? `${HERR.medA.distanceTo(p).toFixed(2)} m` : ''; }
// Cada cuadro, solo con Medir activo fuera de VR
function actualizarMedirPantalla(dtReal) {
  if (HERR.activa !== 'medir' || renderer.xr.isPresenting || modo360) return;
  if (MEDT.activo) {
    _rcM.setFromCamera(_ndcM.set(0, 0), camara);
    const r = MEDT.res = imanMedir(_rcM.ray.origin, _rcM.ray.direction, tolDesdePx(TOL_IMAN_PX.tactil));
    const d = $('medirT'), im = d.querySelector('.iman'), co = d.querySelector('.cota');
    const t = textoIman(r); if (im.textContent !== t) im.textContent = t;
    if (r) { ponerReticula(r.punto, r.tipo === 'esquina' || r.tipo === 'arista' ? null : r.normal, r.tipo === 'esquina' || r.tipo === 'arista' ? 0xffb000 : 0xffffff); }
    if (r && HERR.medA) { ponerPrevia(r.punto); const c = cotaPreviaTexto(r.punto); if (co.textContent !== c) co.textContent = c; co.style.display = 'block'; }
    else { quitarPrevia(); co.style.display = 'none'; }
    if ((MEDT.lupaT -= dtReal) <= 0) { MEDT.lupaT = 0.1; pintarLupa(); }
    return;
  }
  // PC: imán y cota junto al cursor (solo si el mouse se movió)
  if (!MEDT.raton) return;
  if (MEDT.ratonMovio || HERR.medA !== MEDT._a) {
    MEDT.ratonMovio = false; MEDT._a = HERR.medA;
    _rcM.setFromCamera(_ndcM.set((MEDT.raton.x / innerWidth) * 2 - 1, -(MEDT.raton.y / innerHeight) * 2 + 1), camara);
    MEDT.res = imanMedir(_rcM.ray.origin, _rcM.ray.direction, tolDesdePx(TOL_IMAN_PX.raton));
  }
  const r = MEDT.res, pc = $('medirPC');
  if (r) {
    ponerReticula(r.punto, r.tipo === 'esquina' || r.tipo === 'arista' ? null : r.normal, r.tipo === 'esquina' || r.tipo === 'arista' ? 0xffb000 : 0xffffff);
    if (HERR.medA) ponerPrevia(r.punto); else quitarPrevia();
    const t = (HERR.medA ? cotaPreviaTexto(r.punto) + ' · ' : '') + textoIman(r);
    if (pc.textContent !== t) pc.textContent = t;
    pc.style.left = MEDT.raton.x + 'px'; pc.style.top = MEDT.raton.y + 'px'; pc.style.display = 'block';
  } else { pc.style.display = 'none'; quitarPrevia(); }
}
// VR: imán y letrero del tipo junto a la retícula
function letreroImanVR(r) {
  if (!MED.etIman) { MED.etIman = etiquetaCota(''); MED.etIman.scale.multiplyScalar(0.6); grupoUIH.add(MED.etIman); }
  const e = MED.etIman;
  if (!r || HERR.medA) { e.visible = false; return; }
  textoCota(e, textoIman(r)); e.position.copy(r.punto); e.position.y += 0.06; e.visible = true;
}

// ---------------------------------------------------------------- e1) Marcas (pin numerado + nota + trazo opcional)
const MARCAS = { lista: [], grupo: new THREE.Group(), trazo: null };
MARCAS.grupo.name = 'marcas'; grupoH.add(MARCAS.grupo);
const MAT_TRAZO = new THREE.LineBasicMaterial({ color: 0xff3d8b, toneMapped: false });
function spritePin(n) {
  const c = document.createElement('canvas'); c.width = 128; c.height = 168;
  const x = c.getContext('2d');
  x.fillStyle = COLOR_HERR; x.beginPath(); x.arc(64, 60, 54, 0, Math.PI * 2); x.fill();
  x.beginPath(); x.moveTo(30, 100); x.lineTo(64, 164); x.lineTo(98, 100); x.closePath(); x.fill();
  x.strokeStyle = '#fff'; x.lineWidth = 6; x.beginPath(); x.arc(64, 60, 50, 0, Math.PI * 2); x.stroke();
  x.fillStyle = '#fff'; x.font = `700 ${n > 99 ? 40 : 58}px system-ui, sans-serif`; x.textAlign = 'center'; x.textBaseline = 'middle';
  x.fillText(String(n), 64, 63);
  const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, toneMapped: false, transparent: true, depthWrite: false }));
  s.center.set(0.5, 0); s.scale.set(0.075, 0.0985, 1); s.renderOrder = 6;
  return s;
}
function pintarMarcas() {
  vaciar(MARCAS.grupo);
  for (const m of MARCAS.lista) {
    const s = spritePin(m.n); s.position.fromArray(m.pos).addScaledVector(new THREE.Vector3().fromArray(m.normal || [0, 1, 0]), 0.01);
    MARCAS.grupo.add(s);
    if (m.trazo?.length > 1) { const l = new THREE.Line(new THREE.BufferGeometry().setFromPoints(m.trazo.map((p) => new THREE.Vector3().fromArray(p))), MAT_TRAZO); l.frustumCulled = false; MARCAS.grupo.add(l); }
  }
  pintarListasHTML();
}
function crearMarca(hit) {
  const p = hit.point, nrm = hit.face?.normal?.clone() || new THREE.Vector3(0, 1, 0);
  const info = objetoDeGolpe(hit);
  const q = new THREE.Quaternion(); camara.getWorldQuaternion(q);
  const c = posCabeza().clone();
  const n = (MARCAS.lista.reduce((m, x) => Math.max(m, x.n), 0)) + 1;
  const elemento = elementoEn(p);
  const m = { n, pos: p.toArray().map(r3), normal: nrm.toArray().map(r3), objeto: info.objeto, material: info.material, elemento, superficie: superficieDe(nrm),
    punto: puntoCercano(p), nota: '', fecha: new Date().toISOString(),
    camara: { pos: c.toArray().map(r3), quat: q.toArray().map((v) => Math.round(v * 1e5) / 1e5) }, trazo: [] };
  MARCAS.lista.push(m); guardarLS(LS('marcas'), MARCAS.lista); pintarMarcas();
  logH('marca', n, m.pos, info.objeto, info.material, elemento?.nombre, elemento?.origen);
  if (elemento) avisoH(`Marca ${n} · ${elemento.nombre} · ${elemento.origen}`, 3);
  return m;
}
function guardarMarcas() { guardarLS(LS('marcas'), MARCAS.lista); }
function borrarUltimaMarca() { const m = MARCAS.lista.pop(); guardarMarcas(); pintarMarcas(); avisoH(m ? `Marca ${m.n} borrada` : 'No hay marcas', 2); }
// Rayar (opcional): con el gatillo sostenido después de poner el pin se traza una línea 3D sobre la superficie
function seguirTrazo(ray) {
  const T = MARCAS.trazo; if (!T) return;
  const h = lanzarRayo(ray.origin, ray.direction, 30); if (!h) return;
  const p = h.point.clone().addScaledVector(h.face.normal, 0.006);
  if (T.ultimo && T.ultimo.distanceTo(p) < 0.015) return;
  if (T.marca.trazo.length >= 600) return;
  T.marca.trazo.push(p.toArray().map(r3)); T.ultimo = p;
  if (T.marca.trazo.length < 2) return;
  if (!T.linea) { T.linea = new THREE.Line(new THREE.BufferGeometry(), MAT_TRAZO); T.linea.frustumCulled = false; MARCAS.grupo.add(T.linea); }
  T.linea.geometry.dispose(); T.linea.geometry = new THREE.BufferGeometry().setFromPoints(T.marca.trazo.map((q) => new THREE.Vector3().fromArray(q)));
}
// Modificar en la PC (14 dic 2026, Arquitecto DEC: «rayar o ponerle un rectángulo encima a algo y dictar que eso se modifique»).
// Con Modificar activa: clic = pin; arrastrar = rayar a mano alzada; Mayús + arrastrar (o modo «Rectángulo») = recuadro sobre lo
// que se quiere cambiar. Al soltar se abre la nota y, si el navegador tiene dictado, empieza a escuchar.
const MODPC = { modo: 'rayar', arrastre: null };
function rayoPantalla(x, y) { const r = renderer.domElement.getBoundingClientRect(); const rc = new THREE.Raycaster(); rc.setFromCamera(new THREE.Vector2(((x - r.left) / r.width) * 2 - 1, -((y - r.top) / r.height) * 2 + 1), camara); return rc.ray; }
// Ventanas (14 dic 2026, Arquitecto DEC: «Ambientación y Herramientas no se tienen que traslapar, y las tendría que mover»):
// cada ventana se arrastra desde su borde de arriba (franja de 26 px) y recuerda su lugar; al abrirse, si pisa a otra visible, se
// recorre a su lado.
// 14 dic 2026 (Arquitecto DEC: «debería ser una herramienta aparte… que se llame Limpieza de modelo»): ventana propia del borrador
function panelLimpieza() {
  let p = document.getElementById('panelLimp'); if (p) return p;
  p = document.createElement('div'); p.id = 'panelLimp';
  p.style.cssText = 'position:absolute;right:16px;top:70px;width:min(380px,calc(100vw - 32px));box-sizing:border-box;overflow-x:hidden;overflow-y:auto;max-height:calc(100vh - 160px);background:rgba(20,21,24,.92);border:1px solid var(--borde);border-radius:14px;padding:12px;display:none;z-index:6;color:var(--texto,#eee);font-size:13px;pointer-events:auto';   // el #hud trae pointer-events:none
  p.innerHTML = '<div style="display:flex;align-items:center;gap:6px;margin-bottom:6px"><b style="flex:1;letter-spacing:.14em;font-size:12px;color:var(--acento)">LIMPIEZA DE MODELO</b><button id="limpGuardar" style="background:var(--acento);color:#fff">Guardar cambios</button><button id="limpMin" title="Minimizar">–</button><button id="limpCerrar">Cerrar</button></div><div id="limpCuerpo"></div>';
  ($('hud') || document.body).appendChild(p);
  ['keydown', 'keyup', 'pointerdown', 'click', 'wheel', 'touchstart'].forEach((t) => p.addEventListener(t, (e) => e.stopPropagation(), { passive: true }));
  p.querySelector('#limpCerrar').onclick = () => alternarLimpieza(false);
  p.querySelector('#limpGuardar').onclick = () => guardarTodo();
  p.querySelector('#limpMin').onclick = () => { const c = p.querySelector('#limpCuerpo'), min = c.style.display !== 'none'; c.style.display = min ? 'none' : ''; p.querySelector('#limpMin').textContent = min ? '+' : '–'; };
  return p;
}
function ponerEnLimpieza(el) { const c = panelLimpieza().querySelector('#limpCuerpo'); c.innerHTML = ''; c.appendChild(el); }
function alternarLimpieza(v) {
  const p = panelLimpieza(); const ver = v ?? p.style.display === 'none';
  p.style.display = ver ? 'block' : 'none';
}
// El pincel se apaga solo: al cerrar o minimizar Limpieza, con Esc, al cambiar de herramienta o tras 60 s sin pintar.
// Mientras está prendido se ve un aviso fijo abajo con su botón para apagarlo.
function apagarPincel() {
  if (!MANCHAS.activo) return; MANCHAS.activo = false; renderer.domElement.style.cursor = ''; cursorHerrMat(); guardarManchas(); avisoPincel();
}
function avisoPincel() {
  let c = document.getElementById('chipPincel');
  if (!c) { c = document.createElement('div'); c.id = 'chipPincel'; c.style.cssText = 'position:absolute;left:50%;bottom:96px;transform:translateX(-50%);z-index:7;background:rgba(187,85,47,.95);color:#fff;border-radius:999px;padding:6px 8px 6px 14px;font-size:13px;display:none;gap:8px;align-items:center';
    c.innerHTML = '<span id="chipPincelT"></span>';     ['pointerdown', 'click'].forEach((t) => c.addEventListener(t, (e) => e.stopPropagation())); ($('hud') || document.body).appendChild(c); }
  c.style.display = MANCHAS.activo ? 'flex' : 'none';
  const et = { todo: 'todo (sin muebles)', muros: 'muros', plafones: 'plafones', puertas: 'puertas', pisos: 'pisos', muebles: 'muebles' }[MANCHAS.filtro || 'todo'];
  c.querySelector('#chipPincelT').textContent = `Pincel de limpieza (barra espaciadora) · solo ${et}`;
}
function panelesMovibles() {
  const ids = ['panelIlu', 'panelHerr', 'panelMat', 'panelLimp', 'panelFOV'], pos = leerLS('dec_paneles', {});
  const visible = (el) => el && getComputedStyle(el).display !== 'none';
  const choca = (a, b) => { const r = a.getBoundingClientRect(), q = b.getBoundingClientRect(); return r.left < q.right && q.left < r.right && r.top < q.bottom && q.top < r.bottom; };
  const acomodar = (el) => {
    if (!visible(el)) return; const p = pos[el.id];
    if (p) { el.style.left = p.x + 'px'; el.style.top = p.y + 'px'; el.style.right = 'auto'; }
    for (const o of ids.map((i) => document.getElementById(i))) if (o && o !== el && visible(o) && choca(el, o)) {
      const q = o.getBoundingClientRect(), w = el.getBoundingClientRect().width;
      const x = q.right + 10 + w <= innerWidth ? q.right + 10 : Math.max(8, q.left - 10 - w);
      el.style.left = x + 'px'; el.style.right = 'auto';
    }
  };
  for (const id of ids) {
    const el = document.getElementById(id); if (!el || el.dataset.movible) continue; el.dataset.movible = '1';
    let antes = false; new MutationObserver(() => { const v = visible(el); if (v && !antes) acomodar(el); antes = v; }).observe(el, { attributes: true, attributeFilter: ['class', 'style'] });
    el.addEventListener('pointerdown', (e) => {
      const r = el.getBoundingClientRect(); if (e.clientY - r.top > 26 || e.target.closest('button,input,select,canvas')) return;
      e.preventDefault(); const dx = e.clientX - r.left, dy = e.clientY - r.top; el.style.cursor = 'grabbing';
      const mv = (ev) => { const x = Math.min(innerWidth - 60, Math.max(0, ev.clientX - dx)), y = Math.min(innerHeight - 40, Math.max(0, ev.clientY - dy)); el.style.left = x + 'px'; el.style.top = y + 'px'; el.style.right = 'auto'; pos[id] = { x, y }; };
      const up = () => { removeEventListener('pointermove', mv); removeEventListener('pointerup', up); el.style.cursor = ''; guardarLS('dec_paneles', pos); };
      addEventListener('pointermove', mv); addEventListener('pointerup', up);
    });
    el.style.borderTop = '6px solid rgba(255,255,255,.10)'; el.title = 'Arrastra desde el borde de arriba para mover la ventana';
  }
}
function prepararModificarPC() {
  const cv = renderer.domElement;
  cv.addEventListener('pointerdown', (e) => {
    if (HERR.activa !== 'marcar' || renderer.xr.isPresenting || modo360 || e.button !== 0 || e.pointerType === 'touch' || MANCHAS.activo) return;
    const ray = rayoPantalla(e.clientX, e.clientY), h = lanzarRayo(ray.origin, ray.direction, 200); if (!h) return;
    e.stopImmediatePropagation(); e.preventDefault();
    const rect = MODPC.modo === 'rect' || e.shiftKey;
    MARCAS.trazo = { marca: crearMarca(h), ultimo: null, linea: null };
    MODPC.arrastre = { x: e.clientX, y: e.clientY, rect, movio: false };
  }, true);
  cv.addEventListener('pointermove', (e) => {
    const A = MODPC.arrastre; if (!A || !MARCAS.trazo) return; e.stopImmediatePropagation();
    if (Math.hypot(e.clientX - A.x, e.clientY - A.y) > 6) A.movio = true; if (!A.movio) return;
    if (!A.rect) { seguirTrazo(rayoPantalla(e.clientX, e.clientY)); return; }
    // recuadro: las 4 esquinas en pantalla, con puntos intermedios para que siga la superficie
    const T = MARCAS.trazo, pts = [], esq = [[A.x, A.y], [e.clientX, A.y], [e.clientX, e.clientY], [A.x, e.clientY], [A.x, A.y]];
    for (let i = 0; i < 4; i++) for (let k = 0; k < 8; k++) { const f = k / 8, x = esq[i][0] + (esq[i + 1][0] - esq[i][0]) * f, y = esq[i][1] + (esq[i + 1][1] - esq[i][1]) * f;
      const r = rayoPantalla(x, y), h = lanzarRayo(r.origin, r.direction, 200); if (h) pts.push(h.point.clone().addScaledVector((h.face?.normal || ARRIBA), 0.006)); }
    if (pts.length < 3) return; pts.push(pts[0].clone());
    T.marca.trazo = pts.map((q) => q.toArray().map(r3));
    if (!T.linea) { T.linea = new THREE.Line(new THREE.BufferGeometry(), MAT_TRAZO); T.linea.frustumCulled = false; MARCAS.grupo.add(T.linea); }
    T.linea.geometry.dispose(); T.linea.geometry = new THREE.BufferGeometry().setFromPoints(pts);
  }, true);
  window.addEventListener('pointerup', () => {
    const A = MODPC.arrastre; if (!A) return; MODPC.arrastre = null;
    if (MARCAS.trazo) { if (A.rect && A.movio) MARCAS.trazo.marca.forma = 'rectangulo'; terminarTrazo(); if (VOZ) setTimeout(dictarUltimaMarca, 300); }
  }, true);
}
function terminarTrazo() {
  const T = MARCAS.trazo; MARCAS.trazo = null; if (!T) return;
  if (T.marca.trazo.length < 2) T.marca.trazo = [];
  guardarMarcas(); pintarMarcas();
  avisoH(`Marca ${T.marca.n}${T.marca.trazo.length ? ' con trazo' : ''} · ${T.marca.punto || T.marca.superficie}${VOZ ? ' · «Dictar nota» en el panel' : ' · la nota se escribe en la PC (Herramientas → Marcas)'}`, 4);
  if (!renderer.xr.isPresenting) abrirNotaMarca(T.marca.n);
}
// Dictado (si el navegador lo tiene: Chrome / Edge en la PC; el navegador del Quest normalmente no)
const VOZ = window.SpeechRecognition || window.webkitSpeechRecognition || null;
const DICT = { activo: false, rec: null };
function dictar(alTexto) {
  if (!VOZ) { avisoH('Este navegador no tiene dictado: escribe la nota', 3); return; }
  if (DICT.activo) { try { DICT.rec.stop(); } catch { /* ya */ } return; }
  const r = new VOZ(); r.lang = 'es-MX'; r.interimResults = true; r.continuous = false;
  r.onresult = (ev) => { let t = ''; for (const x of ev.results) t += x[0].transcript; alTexto(t.trim(), ev.results[ev.results.length - 1].isFinal); };
  r.onerror = (e) => { avisoH(`Dictado: ${e.error === 'not-allowed' ? 'sin permiso de micrófono' : e.error}`, 3); };
  r.onend = () => { DICT.activo = false; DICT.rec = null; pintarListasHTML(); };
  try { r.start(); DICT.activo = true; DICT.rec = r; avisoH('Escuchando… habla ahora', 3); } catch (e) { avisoH('No se pudo empezar el dictado', 3); }
}
function dictarUltimaMarca() {
  const m = MARCAS.lista[MARCAS.lista.length - 1]; if (!m) { avisoH('Primero pon una marca', 2); return; }
  dictar((t, fin) => { m.nota = t; HERR.estado = `Marca ${m.n}: «${t}»`; if (fin) { guardarMarcas(); pintarListasHTML(); } });
}
// Exportar: formato del corrector (observaciones_estado.json) + datos propios de la marca y las medidas
function exportarMarcas() {
  if (!MARCAS.lista.length && !MED.lista.length) { avisoH('No hay marcas ni medidas que exportar', 2); return; }
  const s = sello();
  const datos = {
    proyecto: CONFIG.revision?.proyecto || CONFIG.portada?.titulo || CONFIG.titulo, revision: 'MARCAS_VR', actualizado: new Date().toISOString(),
    origen: 'visor_vr · herramienta Marcar (13 dic 2026)', glb: CONFIG.glb,
    nota_formato: 'Mismo formato que corrector/ESQUEMA_observaciones_estado.md: posicion y camara en coordenadas del visor (Y arriba, m). «dijo» = nota escrita o dictada. «marca» trae objeto, material, superficie, punto cercano, coordenada de Blender [x, -z, y] y el trazo.',
    observaciones: MARCAS.lista.map((m) => ({
      id: `marca_${s}_${m.n}`, n: m.n, dijo: m.nota || '', captura: null, clip: null,
      posicion: m.pos, camara: { pos: m.camara?.pos, quat: m.camara?.quat, fov_vertical_grados: 70, aspecto: '16:9' },
      hora: m.fecha, duracion_s: 0, titulo: null, estado: null, nota: null, previo: null, final: null,
      marca: { objeto: m.objeto, material: m.material, elemento: m.elemento || null, superficie: m.superficie, punto_cercano: m.punto,
        coordenada_blender: [m.pos[0], r3(-m.pos[2]), m.pos[1]], normal: m.normal, trazo: m.trazo }
    })),
    medidas: MED.lista
  };
  descargar(`marcas_${claveProy()}_${s}.json`, JSON.stringify(datos, null, 2));
  avisoH(`Exportadas ${MARCAS.lista.length} marcas y ${MED.lista.length} medidas (JSON)`, 3);
}

// 14 dic 2026 (Arquitecto DEC): «cuando termine todos esos cambios, un botón: guardar los cambios del arquitecto». Un solo archivo
// con TODO lo que hizo: marcas rayadas y dictadas (con el elemento BIM o Blender que tocó), medidas y acomodo de muebles. El
// siguiente horneado (el final para el cliente) lo toma completo: «piezas» va directo a DEC_ACOMODO (acomodo_muebles.py) y cada
// marca dictada se cumple en Archicad o en Blender, y su patrón se anota en ESTILO_DISENO_ARQ_DEC.md con su autoría.
function guardarTodo() { guardarManchas(); guardarCambiosArquitecto(); const g = $('btnGuardarArq'); if (g) { g.textContent = 'Guardado ✓'; g.style.background = '#3f7d4e'; clearTimeout(g._t); g._t = setTimeout(() => { g.textContent = 'Guardar cambios'; g.style.background = '#BB552F'; }, 2500); } }
function guardarCambiosArquitecto() {
  const L = MOV.grupos.filter((g) => !g.copia && (g.dx || g.dz || g.rot)), cop = datosCopias(), habia = CONFIG.copias_arquitecto?.length || Object.keys(CONFIG.acomodo_arquitecto || {}).length;
  // 14 dic 2026 (Arquitecto DEC: «guardo la ambientación y me dice que no»): la ambientación, los materiales y las manchas también son cambios
  const iluCambiada = Object.keys(ILU_DEF).some((k) => k !== 'curva' && Math.abs((ILU[k] || 0) - (ILU_DEF[k] || 0)) > 1e-4) || (ILU.curva && !curvaEsId(ILU.curva));
  const nMat = Object.keys(MAT.locales || {}).length, nMan = trazosManchas().length;
  if (!MARCAS.lista.length && !MED.lista.length && !L.length && !MOV.grupos.some((g) => g.oculta) && !iluCambiada && !nMat && !nMan && !cop.length && !habia) { avisoH('Todavía no hay cambios que guardar', 2); return; }
  const s = sello();
  const datos = {
    tipo: 'CAMBIOS_DEL_ARQUITECTO', iluminacion_revelado: { ...ILU }, manchas_borradas: trazosManchas(), autoria: 'Arquitecto DEC (interiorista de DEC Arquitectos) · ver arq-maker/AUTORIA.md',
    proyecto: CONFIG.revision?.proyecto || CONFIG.portada?.titulo || CONFIG.titulo, glb: CONFIG.glb, guardado: new Date().toISOString(),
    para: 'siguiente horneado (final para el cliente): «piezas» → DEC_ACOMODO; «marcas» → cambios en Archicad (BIM) o en Blender (CEREBRO DEC)',
    nota: 'Coordenadas del visor (Y arriba, m); Blender = [x, -z, y]. dx, dz en m; rot en grados sobre el centro de la pieza.',
    marcas: MARCAS.lista.map((m) => ({ n: m.n, dijo: m.nota || '', elemento: m.elemento || null, objeto: m.objeto, material: m.material,
      superficie: m.superficie, punto_cercano: m.punto, posicion: m.pos, coordenada_blender: [m.pos[0], r3(-m.pos[2]), m.pos[1]],
      normal: m.normal, trazo: m.trazo, camara: m.camara, hora: m.fecha, fotos: m.fotos || [] })),   // fotos: textura o mueble que quiere ahí (jpg en base64)
    medidas: MED.lista,
    piezas: L.map((g) => ({ clave: g.clave, nombre: g.etiqueta, dx: r3(g.dx), dz: r3(g.dz), rot_grados: r3(g.rot * 180 / Math.PI), centro_visor: [r3(g.C.x), r3(g.C.z)], choca_con: choquesDe(g) })),
    copias: cop,   // muebles duplicados por él: centro x, z en m y giro en radianes; «de» = pieza original
    ocultas: MOV.grupos.filter((g) => g.oculta).map((g) => g.clave),
    materiales: MAT.locales || {},
    // 14 dic 2026 (Arquitecto DEC: «¿cuál de los 3 botones de guardar? ¿No sería bueno que nada más apretara uno y se guardara todo?»):
    // el mismo archivo trae también la librería de materiales para Blender (lo que antes bajaba «Exportar materiales»)
    libreria_materiales: exportarMateriales(true)
  };
  guardarLS(LS('cambios_arquitecto'), datos);   // 21 dic 2026: visor privado = guardado directo; Claude lo lee del navegador
  if (CONFIG.publica) descargar(`cambios_arquitecto_${claveProy()}_${s}.json`, JSON.stringify(datos, null, 2));
  avisoH(`Cambios del Arquitecto guardados${CONFIG.publica ? ' (archivo en Descargas)' : ' (directo, sin archivo)'}: ambientación${iluCambiada ? '' : ' sin cambios'}, ${nMat} materiales, ${nMan} trazos de manchas, ${MARCAS.lista.length} marcas, ${MED.lista.length} medidas, ${L.length} muebles movidos, ${cop.length} copias`, 5);
}

// ---------------------------------------------------------------- d) Mover el mobiliario suelto
// escena.json: "moviles": {"patrones": [{"nombre": "Aceitera", "patron": "^coc3_aceitera_\\d+"}]}. Las piezas cuyo nombre (o el
// de un padre) coincide se agrupan por el texto que coincidió (la aceitera + su aceite + su cuello = una pieza). También vale
// extras.dec_movil en el nodo del GLB. Lo fijo (cocina, closets, muros, pisos…) nunca entra: solo lo que diga la lista.
const MOV = { grupos: [], mallas: [], porMalla: new Map(), agarre: null, ultimo: null, texSombra: null, movidas() { return this.grupos.filter((g) => !g.copia && (g.dx || g.dz || g.rot)).length; }, copias() { return this.grupos.filter((g) => g.copia).length; } };
function texturaSombra() {
  if (MOV.texSombra) return MOV.texSombra;
  const c = document.createElement('canvas'); c.width = c.height = 128;
  const x = c.getContext('2d'), gr = x.createRadialGradient(64, 64, 4, 64, 64, 64);
  gr.addColorStop(0, 'rgba(0,0,0,0.62)'); gr.addColorStop(0.55, 'rgba(0,0,0,0.32)'); gr.addColorStop(1, 'rgba(0,0,0,0)');
  x.fillStyle = gr; x.fillRect(0, 0, 128, 128);
  MOV.texSombra = new THREE.CanvasTexture(c);
  return MOV.texSombra;
}
// «mov_terraza_sillon_01» → «Sillón 01 · Terraza»
function nombrePieza(n) {
  const AC = { sillon: 'sillón', sofa: 'sofá', lampara: 'lámpara', jarron: 'jarrón' }, M = (s) => s.charAt(0).toUpperCase() + s.slice(1);
  const [zona, ...r] = n.replace(/^mov_/, '').split('_'); return r.length ? `${M(r.map((w) => AC[w] || w).join(' '))} · ${M(zona)}` : M(zona);
}
function prepararMoviles(raiz) {
  const cfg = CONFIG.moviles;
  const pats = (Array.isArray(cfg) ? cfg : cfg?.patrones || []).map((p) => (typeof p === 'string' ? { patron: p } : p)).filter((p) => p && p.patron);
  const res = pats.map((p) => { try { return { ...p, re: new RegExp(p.patron, 'i') }; } catch { console.warn('[mover] patrón inválido', p.patron); return null; } }).filter(Boolean);
  const grupos = new Map();
  raiz.updateMatrixWorld(true);
  raiz.traverse((o) => {
    if (o === raiz) return;
    for (let a = o.parent; a && a !== raiz; a = a.parent) if (a.userData.__movil) return;
    let clave = null, nombre = null;
    if (o.userData?.dec_movil) { clave = o.name; nombre = typeof o.userData.dec_movil === 'string' ? o.userData.dec_movil : o.name; }
    else for (const p of res) { const m = (o.name || '').match(p.re); if (m) { clave = m[0]; nombre = p.nombre || 'Pieza'; break; } }
    if (!clave) return;
    o.userData.__movil = clave;
    if (!grupos.has(clave)) grupos.set(clave, { clave, nombre, nodos: [] });
    grupos.get(clave).nodos.push(o);
  });
  const cuenta = {};
  for (const g of grupos.values()) {
    const caja = new THREE.Box3();
    for (const n of g.nodos) { caja.expandByObject(n); n.userData.__origW = n.matrixWorld.clone(); }
    if (caja.isEmpty()) continue;
    g.C = new THREE.Vector3((caja.min.x + caja.max.x) / 2, caja.min.y, (caja.min.z + caja.max.z) / 2);
    g.tam = caja.getSize(new THREE.Vector3());
    g.dx = 0; g.dz = 0; g.rot = 0; g.sombra = null;
    cuenta[g.nombre] = (cuenta[g.nombre] || 0) + 1; g.etiqueta = /^mov_/.test(g.nombre) ? nombrePieza(g.nombre) : `${g.nombre} ${cuenta[g.nombre]}`;
    for (const n of g.nodos) n.traverse((m) => {
      if (!m.isMesh) return;
      if (!m.geometry.boundsTree) try { m.geometry.computeBoundsTree(); } catch { /* sin BVH: raycast normal */ }
      MOV.mallas.push(m); MOV.porMalla.set(m, g);
    });
    MOV.grupos.push(g);
  }
  // Acomodo guardado en este aparato
  const guardado = { ...(CONFIG.acomodo_arquitecto || {}), ...leerLS(LS('acomodo'), {}) };   // el del proyecto (Guardar cambios) y encima el de este aparato
  for (const g of MOV.grupos) { const v = guardado[g.clave]; if (Array.isArray(v)) [g.dx, g.dz, g.rot] = v.map(Number); aplicarGrupo(g); }   // también crea la sombra de contacto
  for (const k of leerLS(LS('copias'), null) || CONFIG.copias_arquitecto || []) {
    const o = MOV.grupos.find((g) => g.clave === k.de && !g.copia); if (o) clonarGrupo(o, k); else console.warn('[copiar] ya no está la pieza original', k.de);
  }
  console.info('[mover]', MOV.grupos.length, 'piezas sueltas:', MOV.grupos.map((g) => `${g.etiqueta} (${g.clave}, ${g.nodos.length} nodos)`).join(' · ') || 'ninguna', MOV.movidas() ? `· ${MOV.movidas()} con acomodo guardado` : '');
}
const _M1 = new THREE.Matrix4(), _M2 = new THREE.Matrix4(), _M3 = new THREE.Matrix4();
function aplicarGrupo(g) {
  _M1.makeTranslation(g.C.x + g.dx, 0, g.C.z + g.dz).multiply(_M2.makeRotationY(g.rot)).multiply(_M3.makeTranslation(-g.C.x, 0, -g.C.z));
  for (const n of g.nodos) {
    const w = _M2.copy(_M1).multiply(n.userData.__origW);
    n.parent.updateWorldMatrix(true, false);
    _M3.copy(n.parent.matrixWorld).invert().multiply(w).decompose(n.position, n.quaternion, n.scale);
    n.updateMatrixWorld(true);
  }
  // 13 dic 2026 (Arquitecto DEC): la sombra de contacto se ve SIEMPRE, no solo al mover. Las piezas planas (tapetes,
  // alto < 3 cm) no llevan: la sombra quedaría encima de ellas.
  const plana = g.tam.y < 0.03;
  if (!plana && !g.sombra) {
    // Sombra de contacto propia: la horneada se queda en el lugar original (está en el lightmap de la superficie)
    g.sombra = new THREE.Mesh(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ map: texturaSombra(), transparent: true, depthWrite: false, toneMapped: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
    g.sombra.renderOrder = 1; g.sombra.name = `sombra_${g.clave}`;
    g.sombra.scale.set(Math.max(0.08, g.tam.x * 1.45), 1, Math.max(0.08, g.tam.z * 1.45));
    grupoH.add(g.sombra);
  }
  if (g.sombra) {
    g.sombra.visible = true;
    g.sombra.position.set(g.C.x + g.dx, g.C.y + 0.003, g.C.z + g.dz); g.sombra.rotation.y = g.rot;
  }
}
// Copiar muebles (15 dic 2026, Arquitecto DEC: «que mis muebles yo los pueda copiar y mover»): la copia usa la misma geometría, los mismos
// materiales y la misma luz de la pieza (no pesa más), se mueve y se gira igual, y se guarda con su centro en metros. Viaja en «Guardar cambios».
function clonarGrupo(o, k) {
  const g = { clave: k.clave, nombre: o.nombre, copia: true, de: o.clave, nodos: [], C: o.C.clone(), tam: o.tam.clone(), dx: k.x - o.C.x, dz: k.z - o.C.z, rot: +k.rot || 0, sombra: null };
  g.etiqueta = `${o.etiqueta} · copia ${k.clave.split('__copia')[1] || ''}`;
  for (const n of o.nodos) {
    const A = [], B = []; n.traverse((m) => A.push(m)); const c = n.clone(true); c.traverse((m) => B.push(m));
    c.userData = { ...n.userData, __movil: k.clave, __origW: n.userData.__origW.clone() }; c.name = `${n.name}__copia${k.clave.split('__copia')[1] || ''}`; c.visible = true;
    A.forEach((m, i) => {
      if (!m.isMesh) return; const q = B[i]; q.visible = true; MOV.mallas.push(q); MOV.porMalla.set(q, g);
      for (const h of MAT?.grupos?.values?.() || []) if (h.mallas?.has(m)) h.mallas.add(q);   // un cambio de material de la pieza también llega a sus copias
      if (VT.muebles.includes(m)) VT.muebles.push(q);
    });
    n.parent.add(c); g.nodos.push(c);
  }
  MOV.grupos.push(g); aplicarGrupo(g);
  return g;
}
function copiarPieza(o = MOV.ultimo) {
  if (!o || !MOV.grupos.includes(o)) { avisoH('Primero toca la pieza que quieres copiar', 3); return null; }
  const raizG = o.copia ? MOV.grupos.find((g) => g.clave === o.de && !g.copia) : o;
  const n = 1 + Math.max(0, ...MOV.grupos.filter((g) => g.copia && g.de === raizG.clave).map((g) => +g.clave.split('__copia')[1] || 0));
  const caja = cajaGrupo(o, new THREE.Box3()), T = caja.getSize(new THREE.Vector3()), x = o.C.x + o.dx, z = o.C.z + o.dz;
  const g = clonarGrupo(raizG, { clave: `${raizG.clave}__copia${n}`, x, z, rot: o.rot });
  // Al lado de la original, en el primer lugar sin otro mueble ni muro de por medio; si no hay, se queda al lado y se avisa
  const L = [[1, 0], [-1, 0], [0, 1], [0, -1]], y = Math.max(caja.min.y + 0.25, pisoY + 0.15); let ok = false;
  for (const [a, b] of L) {
    const s = (a ? T.x : T.z) + 0.12, orilla = (a ? T.x : T.z) / 2 + 0.03; g.dx = x + a * s - g.C.x; g.dz = z + b * s - g.C.z; aplicarGrupo(g);
    if (choquesDe(g).length || lanzarRayo(new THREE.Vector3(x + a * orilla, y, z + b * orilla), new THREE.Vector3(a, 0, b), s)) continue;
    ok = true; break;
  }
  MOV.ultimo = g; guardarAcomodo();
  if (HERR.activa !== 'mover') setHerramienta('mover');
  HERR.estado = `${g.etiqueta} lista: arrástrala a su lugar`; avisoH(ok ? `${g.etiqueta}: arrástrala a su lugar` : `${g.etiqueta}: no había lugar libre al lado, arrástrala a su lugar`, 4);
  if (esGrande(g)) setTimeout(() => reconstruirColision(g.etiqueta), 30);
  pintarBarraPieza(); return g;
}
function borrarCopia(g = MOV.ultimo) {
  if (!g?.copia) { avisoH(g ? `${g.etiqueta} es la pieza original: solo se borran las copias` : 'Primero toca la copia que quieres borrar', 3); return; }
  if (MOV.agarre?.g === g) MOV.agarre = null;
  for (const n of g.nodos) {
    n.traverse((m) => { if (!m.isMesh) return; MOV.porMalla.delete(m); MOV.mallas.splice(MOV.mallas.indexOf(m), 1); const i = VT.muebles.indexOf(m); if (i >= 0) VT.muebles.splice(i, 1); for (const h of MAT?.grupos?.values?.() || []) h.mallas?.delete(m); });
    n.removeFromParent();   // geometría y materiales son de la original: no se liberan
  }
  if (g.sombra) { g.sombra.removeFromParent(); g.sombra.geometry.dispose(); g.sombra.material.dispose(); }
  MOV.grupos.splice(MOV.grupos.indexOf(g), 1); MOV.ultimo = null; guardarAcomodo();
  if (esGrande(g)) setTimeout(() => reconstruirColision('copia borrada'), 30);
  avisoH(`${g.etiqueta} borrada`, 2); pintarBarraPieza();
}
const datosCopias = () => MOV.grupos.filter((g) => g.copia).map((g) => ({ clave: g.clave, de: g.de, x: r3(g.C.x + g.dx), z: r3(g.C.z + g.dz), rot: r3(g.rot) }));
// Barra de la pieza tocada (PC y celular): nombre, copiar, girar y borrar la copia
function pintarBarraPieza() {
  let b = $('barraPieza'); const g = MOV.ultimo, ver = HERR.activa === 'mover' && !renderer.xr.isPresenting && !modo360;
  if (!ver) { if (b) b.style.display = 'none'; return; }
  if (!b) {
    b = document.createElement('div'); b.id = 'barraPieza'; b.style.cssText = 'position:absolute;left:50%;top:64px;transform:translateX(-50%);z-index:8;display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:center;max-width:calc(100vw - 32px);background:rgba(20,21,24,.94);color:#f4f1ea;border:1px solid var(--borde,#444);border-radius:14px;padding:8px 12px;font:14px system-ui,sans-serif;pointer-events:auto';
    b.innerHTML = '<span></span><button data-p="copiar">Copiar</button><button data-p="izq" title="Q">Girar ↺</button><button data-p="der" title="E">Girar ↻</button><button data-p="borrar">Borrar copia</button>';
    b.querySelectorAll('button').forEach((q) => { q.style.cssText = 'font:600 14px system-ui,sans-serif;color:#fff;background:' + (q.dataset.p === 'copiar' ? 'var(--naranja,#bb552f)' : 'rgba(255,255,255,.12)') + ';border:0;border-radius:999px;padding:8px 14px;cursor:pointer'; });
    for (const ev of ['pointerdown', 'pointerup', 'click']) b.addEventListener(ev, (e) => e.stopPropagation());
    b.addEventListener('click', (e) => { const p = e.target.dataset?.p; if (p === 'copiar') copiarPieza(); else if (p === 'borrar') borrarCopia(); else if (p) teclaHerramientas(p === 'izq' ? 'q' : 'e'); e.target.blur?.(); });
    document.body.appendChild(b);
  }
  b.style.display = 'flex'; b.firstChild.textContent = g ? g.etiqueta : 'Toca un mueble para moverlo o copiarlo';
  b.querySelectorAll('button').forEach((q) => { q.style.display = !g || (q.dataset.p === 'borrar' && !g.copia) ? 'none' : ''; });
}
window.addEventListener('keydown', (e) => {   // Ctrl + C o Ctrl + D = copiar la pieza tocada · Supr = borrar la copia
  if (HERR.activa !== 'mover' || !MOV.ultimo || renderer.xr.isPresenting || /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '')) return;
  const k = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && (k === 'c' || k === 'd')) { e.preventDefault(); e.stopImmediatePropagation(); if (!e.repeat) copiarPieza(); }
  else if (k === 'delete') { e.preventDefault(); e.stopImmediatePropagation(); borrarCopia(); }
}, true);
function guardarAcomodo() {
  const o = {}, cfg = CONFIG.acomodo_arquitecto || {}; for (const g of MOV.grupos) if (!g.copia && (g.dx || g.dz || g.rot || cfg[g.clave])) o[g.clave] = [r3(g.dx), r3(g.dz), r3(g.rot)];
  guardarLS(LS('acomodo'), o); guardarLS(LS('copias'), datosCopias()); pintarListasHTML();
  avisarChoques(MOV.ultimo);
}
// Regla del Arquitecto DEC (14 dic 2026): ningún mueble ni decoración puede encimarse con otro. Al soltar una pieza se revisa su
// caja contra las demás (1 cm de tolerancia; los tapetes, alto < 3 cm, no cuentan) y se avisa con qué choca.
const _cajaA = new THREE.Box3(), _cajaB = new THREE.Box3();
function cajaGrupo(g, caja) { caja.makeEmpty(); for (const n of g.nodos) caja.expandByObject(n); return caja.expandByScalar(-0.01); }
function choquesDe(g) {
  if (!g || g.tam.y < 0.03) return [];
  cajaGrupo(g, _cajaA);
  return MOV.grupos.filter((h) => h !== g && h.tam.y >= 0.03 && cajaGrupo(h, _cajaB).intersectsBox(_cajaA)).map((h) => h.etiqueta);
}
function avisarChoques(g) {
  const c = choquesDe(g);
  if (c.length) avisoH(`${g.etiqueta} choca con ${c.join(', ')}: muévelo hasta que no se encimen`, 4);
}
function exportarAcomodo() {
  const L = MOV.grupos.filter((g) => !g.copia && (g.dx || g.dz || g.rot)), cop = datosCopias();
  if (!L.length && !cop.length) { avisoH('No hay muebles movidos que exportar', 2); return; }
  const datos = { proyecto: CONFIG.revision?.proyecto || CONFIG.portada?.titulo || CONFIG.titulo, glb: CONFIG.glb, exportado: new Date().toISOString(),
    origen: 'visor_vr · herramienta Mover (14 dic 2026)', nota: 'dx, dz en metros (coordenadas del visor, Y arriba; Blender: x = dx, y = -dz); rot en grados alrededor del eje vertical, sobre el centro de la pieza.',
    piezas: L.map((g) => ({ clave: g.clave, nombre: g.etiqueta, dx: r3(g.dx), dz: r3(g.dz), rot_grados: r3(g.rot * 180 / Math.PI), centro_visor: [r3(g.C.x), r3(g.C.z)], choca_con: choquesDe(g) })), copias: cop };
  descargar(`acomodo_${claveProy()}_${sello()}.json`, JSON.stringify(datos, null, 2));
  avisoH(`Acomodo exportado: ${L.length} piezas`, 2);
}
const esGrande = (g) => Math.max(g.tam.x, g.tam.z) > 0.35 && g.C.y < pisoY + 1.2;   // pieza que estorba al caminar
function reconstruirColision(motivo) {
  const t0 = performance.now();
  try { geomColision.disposeBoundsTree?.(); } catch { /* nada */ }
  geomColision = construirColision(modelo);
  console.info(`[mover] colisión rehecha (${motivo}) en ${(performance.now() - t0).toFixed(0)} ms`);
}
// 14 dic 2026 (Arquitecto DEC): ocultar y mostrar muebles por pieza con la voz, solo en la PC (Chrome / Edge tienen dictado).
// «ocultar sofá», «quitar tapete», «mostrar lámpara de arco», «mostrar todo». Las ocultas salen en «Guardar cambios del Arquitecto».
const normVoz = (t) => (t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/^mov_/, '').replace(/[_\d]+/g, ' ').replace(/\s+/g, ' ').trim();
function piezaPorVoz(txt) {
  const pal = normVoz(txt).split(' ').filter((w) => w.length > 2 && !['del', 'las', 'los', 'una', 'uno', 'por', 'favor'].includes(w));
  let mejor = [], p0 = 0;
  for (const g of MOV.grupos) {
    const n = normVoz(g.clave); const p = pal.filter((w) => n.includes(w.replace(/s$/, ''))).length;
    if (p > p0) { p0 = p; mejor = [g]; } else if (p && p === p0) mejor.push(g);
  }
  // sin zona dicha («ocultar sofá») y la coincidencia cae en varias zonas: la zona de la pieza más cercana a donde está parado
  const zonaDe = (g) => normVoz(g.clave).split(' ')[0];
  if (new Set(mejor.map(zonaDe)).size > 1) {
    const c = posCabeza(); const d = (g) => Math.hypot(g.C.x + (g.dx || 0) - c.x, g.C.z + (g.dz || 0) - c.z);
    const z = zonaDe(mejor.reduce((a, g) => (d(g) < d(a) ? g : a)));
    mejor = mejor.filter((g) => zonaDe(g) === z);
  }
  return mejor;
}
function verPieza(g, ver) {
  for (const o of g.nodos) o.visible = ver;
  const s = escena.getObjectByName('sombra_' + g.clave); if (s) s.visible = ver;
  g.oculta = !ver;
}
function vozMuebles() {
  if (renderer.xr.isPresenting) { avisoH('Ocultar por voz es solo en la PC', 2); return; }
  dictar((t, fin) => {
    if (!fin) { HERR.estado = `«${t}»`; return; }
    const n = normVoz(t);
    if (/mostrar (todo|todos)|ver todo/.test(n)) { MOV.grupos.forEach((g) => verPieza(g, true)); avisoH('Todos los muebles a la vista', 2); return; }
    const ver = /mostrar|ensenar|poner|ver /.test(n); const quitar = /ocultar|quitar|esconder|desaparecer/.test(n);
    if (!ver && !quitar) { avisoH(`No entendí «${t}». Di «ocultar …» o «mostrar …»`, 3); return; }
    const L = piezaPorVoz(n.replace(/ocultar|quitar|esconder|desaparecer|mostrar|ensenar|poner|ver /g, ''));
    if (!L.length) { avisoH(`No encontré la pieza en «${t}»`, 3); return; }
    L.forEach((g) => verPieza(g, ver));
    avisoH(`${ver ? 'Visible' : 'Oculto'}: ${L.map((g) => normVoz(g.clave)).join(', ')}`, 3);
  });
}
function regresarAcomodo() {
  let grande = false;
  for (const g of MOV.grupos) { if (g.copia) continue; if ((g.dx || g.dz || g.rot) && esGrande(g)) grande = true; g.dx = g.dz = g.rot = 0; aplicarGrupo(g); }
  MOV.agarre = null; guardarAcomodo();
  if (grande) setTimeout(() => reconstruirColision('acomodo original'), 30);
  avisoH(MOV.copias() ? `Acomodo original · tus ${MOV.copias()} copias se quedan donde están` : 'Acomodo original', 3);
}
function iniciarAgarre(g, punto, obj, tipo) {
  _tmpV.set(g.C.x + g.dx - punto.x, 0, g.C.z + g.dz - punto.z);
  MOV.agarre = { g, y: punto.y, off: _tmpV.clone(), obj, tipo, rot0: g.rot, roll0: rollDe(obj) };
  MOV.ultimo = g; pintarBarraPieza();
  HERR.estado = `Moviendo ${g.etiqueta}`;
  logH('agarre', g.etiqueta, tipo);
}
function rollDe(obj) { if (!obj?.getWorldQuaternion) return 0; obj.getWorldQuaternion(_qH); return new THREE.Euler().setFromQuaternion(_qH, 'YXZ').z; }
function arrastrar(ray) {
  const A = MOV.agarre; if (!A) return;
  const dy = ray.direction.y; if (Math.abs(dy) < 1e-4) return;
  const t = (A.y - ray.origin.y) / dy; if (t <= 0 || t > 12) return;   // el rayo debe bajar hacia el plano de apoyo
  const p = _tmpV.copy(ray.origin).addScaledVector(ray.direction, t);
  A.g.dx = p.x + A.off.x - A.g.C.x; A.g.dz = p.z + A.off.z - A.g.C.z;   // solo XZ: la altura no cambia
  if (A.tipo === 'mano') A.g.rot = A.rot0 - (rollDe(A.obj) - A.roll0) * 1.5;   // con la mano: girar la muñeca gira la pieza
  aplicarGrupo(A.g);
}
function soltarAgarre() {
  const A = MOV.agarre; if (!A) return;
  MOV.agarre = null; guardarAcomodo();
  HERR.estado = `${A.g.etiqueta} en su nuevo lugar (se guarda en este aparato)`;
  logH('suelta', A.g.etiqueta, [A.g.dx, A.g.dz, A.g.rot].map(r3));
  if (esGrande(A.g)) setTimeout(() => reconstruirColision(A.g.etiqueta), 30);
}
const _rcMov = new THREE.Raycaster();
function piezaBajoRayo(ray) {
  if (!MOV.mallas.length) return null;
  _rcMov.set(ray.origin, ray.direction); _rcMov.far = 12; _rcMov.firstHitOnly = true;
  const h = _rcMov.intersectObjects(MOV.mallas, false)[0];
  if (!h) return null;
  return { g: MOV.porMalla.get(h.object), punto: h.point };
}

// ---------------------------------------------------------------- e2) Minimapa (planta generada desde arriba, una vez)
const MAPA = { base: null, lienzo: null, cam: null, malla: null, t: 0, listo: false, N: ES_VISOR_VR ? 1024 : 2048, V: 512, zoom: 1, cx: 0, cz: 0 };
function generarMinimapa() {
  if (!modelo || MAPA.listo) return;
  const t0 = performance.now();
  // REGLA 21 dic 2026 (Arquitecto DEC): «que todos los niveles de la casa aparezcan en el minimapa» (sótano, PB, PA…): una planta por nivel
  const niv = nivelesMapa();
  const caja = new THREE.Box3().setFromObject(modelo);
  const pts = [...(CONFIG.puntos || []).map((p) => p.pos), ...lista360().map((p) => p.pos)].filter(Boolean);
  let x0, x1, z0, z1;
  if (pts.length && !CONFIG.niveles) {
    x0 = Math.min(...pts.map((p) => p[0])) - 7; x1 = Math.max(...pts.map((p) => p[0])) + 7;
    z0 = Math.min(...pts.map((p) => p[2])) - 7; z1 = Math.max(...pts.map((p) => p[2])) + 7;
    x0 = Math.max(x0, caja.min.x); x1 = Math.min(x1, caja.max.x); z0 = Math.max(z0, caja.min.z); z1 = Math.min(z1, caja.max.z);
  } else { x0 = caja.min.x; x1 = caja.max.x; z0 = caja.min.z; z1 = caja.max.z; }
  const S = Math.max(x1 - x0, z1 - z0, 4), cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
  const N = MAPA.N, ocultar = [...discos360, grupoH];
  MAPA.bases = niv.map((nv) => plantaDeNivel(nv.piso, S, cx, cz, N, ocultar));
  MAPA.niveles = niv; MAPA.nivel = nivelDeAltura(posCabeza().y - 1.6); MAPA.nivCab = MAPA.nivel;
  MAPA.base = MAPA.bases[MAPA.nivel]; MAPA.cam = MAPA.camBase; MAPA.S = S; MAPA.cx0 = cx; MAPA.cz0 = cz; MAPA.listo = true;
  // 28 dic 2026 (Arquitecto DEC: «el minimapa está súper chiquito»): abre encuadrado a la casa, no a todo el terreno
  if (pts.length > 1 || PUNTOS360.lista.length > 1) {
    const en360 = PUNTOS360.lista.filter((e) => !/fachada/i.test(e.v.titulo)).map((e) => e.v.pos), Q = en360.length > 1 ? en360 : pts;
    const mm = (k) => [Math.min(...Q.map((p) => p[k])), Math.max(...Q.map((p) => p[k]))], [a, b] = mm(0), [d, e] = mm(2);
    vistaMapa(S / (Math.max(b - a, e - d) + 10), (a + b) / 2, (d + e) / 2);
  } else vistaMapa(1, cx, cz);
  console.info(`[minimapa] ${niv.length} niveles (${niv.map((n) => n.nombre).join(', ')}), ${S.toFixed(1)} m por lado, ${(performance.now() - t0).toFixed(0)} ms`);
}
// Zoom del minimapa: 1 = todo el terreno; el centro nunca se sale de lo dibujado
function vistaMapa(zoom, x, z) {
  MAPA.zoom = Math.min(8, Math.max(1, zoom)); const m = (MAPA.S - MAPA.S / MAPA.zoom) / 2, lim = (v, c0) => Math.min(c0 + m, Math.max(c0 - m, v));
  MAPA.cx = lim(x, MAPA.cx0); MAPA.cz = lim(z, MAPA.cz0);
  MAPA.cam.zoom = MAPA.zoom; MAPA.cam.position.x = MAPA.cx; MAPA.cam.position.z = MAPA.cz; MAPA.cam.updateMatrixWorld(); MAPA.cam.updateProjectionMatrix();
}
function zoomMapa(f, u = 0.5, v = 0.5) {   // acerca hacia el punto u, v: ese lugar se queda bajo el cursor
  if (!MAPA.listo) return;
  const w = mapaAMundo(u, v), k = MAPA.S / Math.min(8, Math.max(1, MAPA.zoom * f));
  vistaMapa(MAPA.zoom * f, w.x - (u - 0.5) * k, w.z - (v - 0.5) * k); dibujarMinimapa();
}
function nivelesMapa() {
  if (Array.isArray(CONFIG.niveles) && CONFIG.niveles.length) return [...CONFIG.niveles].sort((a, b) => a.piso - b.piso);
  // sin «niveles» en escena.json: los pisos distintos de los puntos (≥ 1.8 m de diferencia)
  const ys = [...(CONFIG.puntos || []), ...lista360()].map((p) => p.pos && pisoParaPunto(new THREE.Vector3().fromArray(p.pos))).filter((y) => y != null).sort((a, b) => a - b);
  if (!ys.length) ys.push(pisoParaPunto(CONFIG.inicio?.pos ? new THREE.Vector3().fromArray(CONFIG.inicio.pos) : posCabeza().clone()));
  const L = []; for (const y of ys) if (!L.length || y - L[L.length - 1].piso > 1.8) L.push({ piso: y });
  L.forEach((n, i) => { n.nombre = L.length === 1 ? 'Planta' : `Nivel ${i + 1}`; });
  return L;
}
function nivelDeAltura(y) { let k = 0; (MAPA.niveles || nivelesMapa()).forEach((n, i) => { if (y >= n.piso - 0.6) k = i; }); return k; }
function plantaDeNivel(piso, S, cx, cz, N, ocultar) {
  const corte = piso + 1.7;   // planta cortada a 1.70 m: sin plafones ni losas
  const cam = new THREE.OrthographicCamera(-S / 2, S / 2, S / 2, -S / 2, 0.01, 40);
  cam.up.set(0, 0, -1); cam.position.set(cx, corte, cz); cam.lookAt(cx, corte - 1, cz); cam.updateMatrixWorld(); cam.updateProjectionMatrix();
  MAPA.camBase = cam;
  const color = renderALienzo(cam, N, N, { fondo: null, colorFondo: 0xe9e6df, ocultar });
  // Muros: lo que cruza la franja de 1.15 a 1.70 m, en oscuro (doble cara para ver el corte)
  const camM = cam.clone(); camM.near = 0.0; camM.far = 0.55; camM.updateProjectionMatrix();
  const over = new THREE.MeshBasicMaterial({ color: 0x2b2621, side: THREE.DoubleSide, toneMapped: false });
  const muros = renderALienzo(camM, N, N, { fondo: null, colorFondo: 0x000000, alfaFondo: 0, override: over, ocultar });
  over.dispose();
  const ctx = color.getContext('2d'), dm = muros.getContext('2d').getImageData(0, 0, N, N).data, im = ctx.getImageData(0, 0, N, N);
  for (let i = 0; i < dm.length; i += 4) if (dm[i + 3] > 20) { im.data[i] = 43; im.data[i + 1] = 38; im.data[i + 2] = 33; }
  ctx.putImageData(im, 0, 0);
  return color;
}
const TAB_MAPA = 34;   // franja de pestañas de nivel arriba del minimapa
function mundoAMapa(x, z, out = { x: 0, y: 0 }) {
  _tmpV.set(x, 0, z).project(MAPA.cam);
  out.x = (_tmpV.x + 1) / 2 * MAPA.V; out.y = (1 - _tmpV.y) / 2 * MAPA.V; return out;
}
function mapaAMundo(u, v) {   // u, v en 0..1 (v hacia abajo)
  _tmpV.set(u * 2 - 1, 1 - v * 2, 0).unproject(MAPA.cam);
  return { x: _tmpV.x, z: _tmpV.z };
}
function dibujarMinimapa() {
  if (!MAPA.listo) return;
  const V = MAPA.V, x = MAPA.lienzo.getContext('2d');
  const nc = nivelDeAltura(posCabeza(_cab).y - 1.6);
  if (nc !== MAPA.nivCab) { MAPA.nivCab = nc; MAPA.nivel = nc; }   // al cambiar de nivel caminando, el mapa lo sigue
  MAPA.base = MAPA.bases[MAPA.nivel];
  const N = MAPA.N, r = N / MAPA.zoom;
  x.drawImage(MAPA.base, ((MAPA.cx - MAPA.cx0) / MAPA.S + 0.5) * N - r / 2, ((MAPA.cz - MAPA.cz0) / MAPA.S + 0.5) * N - r / 2, r, r, 0, 0, V, V);
  x.strokeStyle = 'rgba(0,0,0,0.35)'; x.lineWidth = 2; x.strokeRect(1, 1, V - 2, V - 2);
  // cotas
  x.strokeStyle = COLOR_HERR; x.lineWidth = 2;
  for (const m of MED.lista) { const a = mundoAMapa(m.a[0], m.a[2]), b = mundoAMapa(m.b[0], m.b[2], {}); x.beginPath(); x.moveTo(a.x, a.y); x.lineTo(b.x, b.y); x.stroke(); }
  // pines numerados
  x.font = '700 13px system-ui, sans-serif'; x.textAlign = 'center'; x.textBaseline = 'middle';
  for (const m of MARCAS.lista) {
    const p = mundoAMapa(m.pos[0], m.pos[2]);
    x.fillStyle = COLOR_HERR; x.beginPath(); x.arc(p.x, p.y, 10, 0, Math.PI * 2); x.fill();
    x.fillStyle = '#fff'; x.fillText(String(m.n), p.x, p.y + 1);
  }
  // estrellas 360 de este nivel
  for (const e of PUNTOS360.lista) {
    if (nivelDeAltura(e.v.pos[1]) !== MAPA.nivel) continue;
    const q = mundoAMapa(e.v.pos[0], e.v.pos[2]); x.fillStyle = '#ba552e'; x.strokeStyle = '#fff'; x.lineWidth = 1.5; x.beginPath();
    for (let k = 0; k < 10; k++) { const an = k * Math.PI / 5, r = k % 2 ? 4 : 9; x[k ? 'lineTo' : 'moveTo'](q.x + Math.sin(an) * r, q.y - Math.cos(an) * r); }
    x.closePath(); x.fill(); x.stroke();
  }
  // pestañas: todos los niveles de la casa
  const nN = MAPA.niveles.length, wT = V / nN;
  x.font = '600 13px system-ui, sans-serif'; x.textAlign = 'center'; x.textBaseline = 'middle';
  MAPA.niveles.forEach((n, i) => {
    x.fillStyle = i === MAPA.nivel ? '#BB552F' : 'rgba(17,18,20,0.78)'; x.fillRect(i * wT, 0, wT - (i < nN - 1 ? 2 : 0), TAB_MAPA);
    x.fillStyle = '#f4f1ea'; x.fillText(n.nombre + (i === MAPA.nivCab ? ' ●' : ''), i * wT + wT / 2, TAB_MAPA / 2 + 1);
  });
  // usuario: posición y hacia dónde mira (solo en el nivel donde está)
  if (MAPA.nivel !== MAPA.nivCab) { pieMapa(x, V); return; }
  const c = posCabeza(_cab), yaw = yawCabeza();
  const p = mundoAMapa(c.x, c.z), f = mundoAMapa(c.x - Math.sin(yaw), c.z - Math.cos(yaw), {});
  const ang = Math.atan2(f.y - p.y, f.x - p.x);
  x.save(); x.translate(p.x, p.y); x.rotate(ang);
  x.fillStyle = 'rgba(187,85,47,0.25)'; x.beginPath(); x.moveTo(0, 0); x.arc(0, 0, 46, -0.55, 0.55); x.closePath(); x.fill();
  x.fillStyle = '#1b6fd1'; x.strokeStyle = '#fff'; x.lineWidth = 3;
  x.beginPath(); x.moveTo(15, 0); x.lineTo(-9, 10); x.lineTo(-4, 0); x.lineTo(-9, -10); x.closePath(); x.fill(); x.stroke();
  x.restore();
  pieMapa(x, V);
}
function pieMapa(x, V) {
  x.fillStyle = 'rgba(17,18,20,0.75)'; x.fillRect(0, V - 26, V, 26);
  x.fillStyle = '#f4f1ea'; x.font = '500 14px system-ui, sans-serif'; x.textAlign = 'left';
  x.fillText(`${MAPA.niveles[MAPA.nivel].nombre} · ${(MAPA.S / MAPA.zoom).toFixed(0)} m · toca un punto para ir ahí`, 10, V - 12);
  if (MAPA.malla?.visible) MAPA.malla.material.map.needsUpdate = true;
}
function irDesdeMapa(u, v) {
  if (v * MAPA.V < TAB_MAPA) { MAPA.nivel = Math.min(MAPA.niveles.length - 1, Math.floor(u * MAPA.niveles.length)); dibujarMinimapa(); return; }
  const w = mapaAMundo(u, v);
  const desde = MAPA.niveles[MAPA.nivel].piso + 1.7;
  const hit = lanzarRayo(new THREE.Vector3(w.x, desde, w.z), ABAJO, 8);
  if (hit && destinoValido(hit)) { teletransportar(hit.point.clone(), null); avisoH(`Vas a ${puntoCercano(hit.point) || 'ese punto'}`, 2); logH('minimapa → ', hit.point.toArray().map(r3)); }
  else avisoH('Ese punto no es piso libre', 2);
}
function alternarMinimapa(ver) {
  HERR.mapaVisible = typeof ver === 'boolean' ? ver : !HERR.mapaVisible;
  if (HERR.mapaVisible && !MAPA.listo) {
    if (renderer.xr.isPresenting) { /* se genera al cargar; si no se pudo, se intenta aquí con xr apagado */ }
    try { generarMinimapa(); } catch (e) { console.warn('[minimapa]', e); HERR.mapaVisible = false; avisoH('No se pudo generar el minimapa', 3); return; }
  }
  $('minimapaDEC')?.classList.toggle('visible', HERR.mapaVisible && !renderer.xr.isPresenting);
  if (HERR.mapaVisible) { dibujarMinimapa(); if (renderer.xr.isPresenting) colocarMapaVR(); }
  if (MAPA.malla) MAPA.malla.visible = HERR.mapaVisible && renderer.xr.isPresenting;
  pintarListasHTML();
}
function colocarMapaVR() {
  if (!MAPA.malla) {
    const tex = new THREE.CanvasTexture(MAPA.lienzo); tex.colorSpace = THREE.SRGBColorSpace;
    MAPA.malla = new THREE.Mesh(new THREE.PlaneGeometry(0.42, 0.42),
      new THREE.MeshBasicMaterial({ map: tex, transparent: true, opacity: 0.96, depthTest: false, depthWrite: false, toneMapped: false }));
    MAPA.malla.name = 'minimapa'; MAPA.malla.renderOrder = 994;
    MAPA.malla.userData.lienzo = MAPA.lienzo;
    registrarUI3D(MAPA.malla, [{ id: 'mapa', x: 0, y: 0, w: MAPA.V, h: MAPA.V - 26 }], (id, uv) => { if (id === 'mapa') irDesdeMapa(uv.x, 1 - uv.y); });
  }
  const c = posCabeza(_cab), d = _tmpV2; camara.getWorldDirection(d); d.y = 0; d.normalize();
  MAPA.malla.position.copy(c).addScaledVector(d, 0.75); MAPA.malla.position.y = c.y - 0.32;   // como una tableta frente a ti
  MAPA.malla.lookAt(c);
  MAPA.malla.visible = true;
}

// ---------------------------------------------------------------- f) Guardar vista (JPG) y Mis vistas
const VISTAS = { arr: [], lista() { return this.arr; }, guardar() { guardarLS(LS('vistas'), this.arr); }, i: -1 };
function guardarVista() {
  if (modo360) { avisoH('En los 360 usa el render final; Guardar vista es para el recorrido', 3); return; }
  const c = posCabeza().clone(), q = new THREE.Quaternion(); camara.getWorldQuaternion(q);
  const e = new THREE.Euler().setFromQuaternion(q, 'YXZ');
  const W = 2048, H = 1152;
  const cam = new THREE.PerspectiveCamera(70, W / H, 0.05, 500);
  cam.position.copy(c); cam.rotation.order = 'YXZ'; cam.rotation.set(e.x, e.y, 0); cam.updateMatrixWorld(); cam.updateProjectionMatrix();
  const t0 = performance.now();
  let lienzoFoto;
  try { lienzoFoto = renderALienzo(cam, W, H, {}); } catch (err) { console.error('[vista]', err); avisoH('No se pudo tomar la vista', 3); return; }
  const L = VISTAS.arr;
  const v = { n: (L.reduce((m, x) => Math.max(m, x.n), 0)) + 1, nombre: puntoCercano(c) || 'Vista', pos: c.toArray().map(r3), piso: r3(pisoY),
    yaw: r3(e.y), pitch: r3(e.x), fecha: new Date().toISOString(), vr: renderer.xr.isPresenting };
  const nombre = `vista_${claveProy()}_${String(v.n).padStart(2, '0')}_${sello()}.jpg`;
  v.archivo = nombre;
  L.push(v); VISTAS.guardar();
  lienzoFoto.toBlob((b) => { if (b) descargar(nombre, b, 'image/jpeg'); }, 'image/jpeg', 0.92);
  avisoH(`Vista ${v.n} guardada (${W}×${H}) · ${v.nombre}`, 3);
  logH('vista', v, `${(performance.now() - t0).toFixed(0)} ms`);
  pintarListasHTML();
}
function irAVista(v) {
  if (!v) return;
  const pos = new THREE.Vector3(v.pos[0], v.piso, v.pos[2]);
  const mirar = new THREE.Vector3(v.pos[0] - Math.sin(v.yaw) * Math.cos(v.pitch) * 3, v.pos[1] + Math.sin(v.pitch) * 3, v.pos[2] - Math.cos(v.yaw) * Math.cos(v.pitch) * 3);
  if (modo360) cerrar360();
  if (renderer.xr.isPresenting) teletransportar(pos, v.yaw);
  else fundido(() => colocarUsuario(pos, v.piso, mirar), 0.18);
  avisoH(`Vista ${v.n} · ${v.nombre}`, 2);
}
function siguienteVista() { const L = VISTAS.lista(); if (!L.length) { avisoH('Aún no hay vistas guardadas', 2); return; } VISTAS.i = (VISTAS.i + 1) % L.length; irAVista(L[VISTAS.i]); }

// ---------------------------------------------------------------- f) Grabar trayecto (poses de cabeza a 30 Hz)
const TRAY = { grabando: false, t: 0, acum: 0, muestras: [], max: 30 * 60 * 10 };
function alternarTrayecto() {
  if (!TRAY.grabando) {
    TRAY.grabando = true; TRAY.t = 0; TRAY.acum = 1; TRAY.muestras = []; TRAY.vr = renderer.xr.isPresenting;
    avisoH('Grabando trayecto (30 por segundo)… vuelve a tocar para detener', 3);
    logH('trayecto: inicia');
  } else {
    TRAY.grabando = false;
    const datos = { tipo: 'trayecto_vr_dec', version: 1, proyecto: CONFIG.portada?.titulo || CONFIG.titulo, glb: CONFIG.glb, fecha: new Date().toISOString(),
      hz: 30, duracion_s: r3(TRAY.t), en_vr: TRAY.vr, fov_vertical_grados: 70,
      formato: 'muestras: [t (s), x, y, z (cabeza, m, coordenadas del visor), qx, qy, qz, qw]', muestras: TRAY.muestras };
    const texto = JSON.stringify(datos);
    if (texto.length < 2.5e6) { if (guardarLS(LS('trayecto'), datos)) { TRAY.ultimaDur = datos.duracion_s; guardarLS(LS('trayecto_dur'), datos.duracion_s); } }
    else console.warn('[trayecto] muy largo para guardarlo en el aparato; solo se descarga');
    descargar(`trayecto_${claveProy()}_${sello()}.json`, texto);
    avisoH(`Trayecto de ${TRAY.t.toFixed(0)} s (${TRAY.muestras.length} poses) descargado`, 4);
    logH('trayecto: termina', TRAY.muestras.length, 'poses');
  }
  pintarListasHTML();
}
const _qT = new THREE.Quaternion();
function muestrearTrayecto(dtReal) {
  if (!TRAY.grabando) return;
  TRAY.t += dtReal; TRAY.acum += dtReal;
  if (TRAY.acum < 1 / 30) return;
  TRAY.acum = Math.min(TRAY.acum - 1 / 30, 1 / 30);
  const c = posCabeza(_cab); camara.getWorldQuaternion(_qT);
  TRAY.muestras.push([r3(TRAY.t), r3(c.x), r3(c.y), r3(c.z), ...[_qT.x, _qT.y, _qT.z, _qT.w].map((v) => Math.round(v * 1e5) / 1e5)]);
  if (TRAY.muestras.length >= TRAY.max) { avisoH('Trayecto de 10 min: se detiene solo', 3); alternarTrayecto(); }
}

// ---- Reproducción en la PC + video webm 1920×1080 a 30 fps (canvas.captureStream + MediaRecorder)
const REPRO = { activo: false, datos: null, t: 0, i: 0, pos: new THREE.Vector3(), quat: new THREE.Quaternion(), grabador: null, trozos: [], previo: null };
async function cargarTrayectoURL(url) {
  const r = await fetch(new URL(url, location.href), { cache: 'no-cache' });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}
function reproducirTrayecto(datos, grabar = true) {
  if (renderer.xr.isPresenting) { avisoH('La reproducción es para la PC (fuera de VR)', 3); return; }
  const M = datos?.muestras; if (!Array.isArray(M) || M.length < 2) { avisoH('El trayecto no trae poses', 3); return; }
  if (modo360) cerrar360();
  const pr = renderer.getPixelRatio(), tam = renderer.getSize(new THREE.Vector2());
  REPRO.previo = { pr, w: tam.x, h: tam.y, rigP: rig.position.clone(), rigR: rig.rotation.y, camP: camara.position.clone(), camQ: camara.quaternion.clone(), fov: camara.fov,
    estilo: renderer.domElement.getAttribute('style') || '' };
  renderer.setPixelRatio(1); renderer.setSize(1920, 1080, false);
  Object.assign(renderer.domElement.style, { width: '100vw', height: '56.25vw', maxHeight: '100vh', maxWidth: '177.78vh', margin: 'auto', position: 'fixed', inset: '0' });
  camara.aspect = 16 / 9; camara.fov = datos.fov_vertical_grados || 70; camara.updateProjectionMatrix();
  rig.position.set(0, 0, 0); rig.rotation.set(0, 0, 0); rig.updateMatrixWorld(true);
  REPRO.datos = datos; REPRO.t = 0; REPRO.i = 0;
  REPRO.pos.set(M[0][1], M[0][2], M[0][3]); REPRO.quat.set(M[0][4], M[0][5], M[0][6], M[0][7]);
  sinAlabeo(REPRO.quat);
  document.body.classList.add('reproduciendo');
  REPRO.trozos = []; REPRO.grabador = null;
  if (grabar && window.MediaRecorder && renderer.domElement.captureStream) {
    const tipos = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
    const mime = tipos.find((t) => MediaRecorder.isTypeSupported(t)) || '';
    try {
      const st = renderer.domElement.captureStream(30);
      REPRO.grabador = new MediaRecorder(st, { mimeType: mime, videoBitsPerSecond: 20e6 });
      REPRO.grabador.ondataavailable = (e) => { if (e.data?.size) REPRO.trozos.push(e.data); };
      REPRO.cancelado = false;
      REPRO.grabador.onstop = () => {
        if (REPRO.cancelado) return;
        const b = new Blob(REPRO.trozos, { type: 'video/webm' });
        descargar(`trayecto_${claveProy()}_${sello()}_1920x1080.webm`, b, 'video/webm');
        UI.aviso('Video listo: conviértelo a MP4 con trayecto_a_mp4.py', 6000);
      };
      REPRO.grabador.start(1000);
      console.info('[trayecto] grabando video', mime, '1920×1080 a 30 fps');
    } catch (e) { console.warn('[trayecto] sin MediaRecorder:', e.message); REPRO.grabador = null; }
  }
  REPRO.activo = true;
  UI.aviso(`Reproduciendo trayecto de ${(datos.duracion_s || M[M.length - 1][0]).toFixed(0)} s${REPRO.grabador ? ' · grabando video' : ''} · Esc para cancelar`, 4000);
}
const _eA = new THREE.Euler(0, 0, 0, 'YXZ');
function sinAlabeo(q) { _eA.setFromQuaternion(q, 'YXZ'); _eA.z = 0; return q.setFromEuler(_eA); }
const _pM = new THREE.Vector3(), _qM = new THREE.Quaternion(), _qM2 = new THREE.Quaternion();
function actualizarReproduccion(dtReal) {
  const M = REPRO.datos.muestras, dt = Math.min(dtReal, 0.1);
  REPRO.t += dt;
  while (REPRO.i < M.length - 2 && M[REPRO.i + 1][0] <= REPRO.t) REPRO.i++;
  const a = M[REPRO.i], b = M[Math.min(REPRO.i + 1, M.length - 1)];
  const k = b[0] > a[0] ? THREE.MathUtils.clamp((REPRO.t - a[0]) / (b[0] - a[0]), 0, 1) : 0;
  _pM.set(a[1], a[2], a[3]).lerp(_tmpV.set(b[1], b[2], b[3]), k);
  _qM.set(a[4], a[5], a[6], a[7]).slerp(_qM2.set(b[4], b[5], b[6], b[7]), k);
  sinAlabeo(_qM);   // cámara suavizada: sin alabeo de la cabeza y con seguimiento amortiguado (τ ≈ 0.3 s)
  const s = 1 - Math.exp(-dt / 0.3);
  REPRO.pos.lerp(_pM, s); REPRO.quat.slerp(_qM, s);
  camara.position.copy(REPRO.pos); camara.quaternion.copy(REPRO.quat);
  if (REPRO.t > M[M.length - 1][0] + 0.8) terminarReproduccion();
}
function terminarReproduccion() {
  if (!REPRO.activo) return;
  REPRO.activo = false;
  try { if (REPRO.grabador?.state === 'recording') REPRO.grabador.stop(); } catch { /* nada */ }
  const P = REPRO.previo;
  renderer.domElement.setAttribute('style', P.estilo);
  renderer.setPixelRatio(P.pr); renderer.setSize(window.innerWidth, window.innerHeight);
  camara.aspect = window.innerWidth / window.innerHeight; camara.fov = P.fov; camara.updateProjectionMatrix();
  rig.position.copy(P.rigP); rig.rotation.set(0, P.rigR, 0); camara.position.copy(P.camP); camara.quaternion.copy(P.camQ);
  document.body.classList.remove('reproduciendo');
  console.info('[trayecto] reproducción terminada');
}

// ---------------------------------------------------------------- g) PWA (solo si se pide; nunca con el certificado autofirmado)
function prepararPWA() {
  const quiere = PARAMS.get('pwa') === '1' || CONFIG.pwa === true;
  if (!quiere) return;
  if (!('serviceWorker' in navigator) || !window.isSecureContext) { console.info('[pwa] este navegador o esta liga no permiten service worker'); return; }
  const h = location.hostname, local = h === 'localhost' || h === '127.0.0.1' || h === '[::1]';
  if (!local && /^\d+\.\d+\.\d+\.\d+$/.test(h)) { console.info('[pwa] liga por IP (certificado autofirmado): no se registra; se instala solo con https real o localhost'); return; }
  const l = document.createElement('link'); l.rel = 'manifest'; l.href = 'manifest.webmanifest'; document.head.appendChild(l);
  navigator.serviceWorker.register('sw.js').then((r) => console.info('[pwa] service worker listo', r.scope))
    .catch((e) => console.info('[pwa] no se registró el service worker:', e.message));
}

// ---------------------------------------------------------------- despachador común (panel VR, panel de la PC)
function setHerramienta(t) {
  if (t === 'caminar') t = null;
  if (HERR.activa === t && t) t = null;
  if (MOV.agarre) soltarAgarre();
  if (MARCAS.trazo) terminarTrazo();
  const habiaA = !!HERR.medA;
  HERR.activa = t; HERR.medA = null; HERR.estado = ''; quitarPrevia();
  if (habiaA) pintarMedidas();
  document.body.classList.toggle('herrActiva', !!t);
  alCambiarHerrMaterial(t === 'material');
  alCambiarHerrMedir(t === 'medir');
  if (t === 'mover' && !MOV.grupos.length) avisoH('Este modelo no trae piezas sueltas en «moviles» de escena.json', 4);
  else UI.aviso(t ? `Herramienta: ${Object.fromEntries(LISTA_HERR)[t]}${renderer.xr.isPresenting ? '' : ' · Esc para soltarla'}` : 'Caminar (sin herramienta)', 2000);
  pintarBarraPieza();
  logH('herramienta →', t);
  pintarListasHTML();
}
function ejecutarHerr(id) {
  switch (id) {
    case 'medir': case 'mover': case 'marcar': case 'material': case 'caminar': setHerramienta(id); break;
    case 'matVentana': alternarVentanaMat(); break;
    case 'matOriginal': regresarMaterial(MAT.sel); break;
    case 'matTodo': regresarTodoMaterial(); break;
    case 'matExportar': guardarTodo(); break;
    case 'minimizar': alternarPanelVR(true); break;
    case 'minimapa': alternarMinimapa(); break;
    case 'vista': guardarVista(); break;
    case 'limpieza': alternarLimpieza(); break;
    case 'trayecto': alternarTrayecto(); break;
    case 'piso':
      if (renderer.xr.isPresenting) avisoCalibracion(PISO.ajuste ? `Corrección guardada: ${textoAjustePiso()}. Para volver a calibrar: apoya un control en el piso y aprieta los dos grips 1.5 s` : 'Apoya un control en el piso y aprieta los dos grips 1.5 s (con controles, no con las manos)', 12);
      else if ($('btnPiso') && $('btnPiso').style.display !== 'none') $('btnPiso').onclick();
      else UI.aviso('Calibrar piso es en VR: un control en el piso + los dos grips 1.5 s', 4000);
      break;
    case 'borrarMedida': borrarMedida(false); break;
    case 'borrarMedidas': borrarMedida(true); break;
    case 'acomodo': regresarAcomodo(); break;
    case 'copiar': copiarPieza(); break;
    case 'borrarCopia': borrarCopia(); break;
    case 'exportarAcomodo': exportarAcomodo(); break;
    case 'dictar': dictarUltimaMarca(); break;
    case 'borrarMarca': borrarUltimaMarca(); break;
    case 'exportarMarcas': exportarMarcas(); break;
    case 'guardarCambios': guardarTodo(); break;
    case 'vozMuebles': vozMuebles(); break;
    case 'modoRayar': MODPC.modo = 'rayar'; avisoH('Modificar: arrastra para rayar · Mayús + arrastrar = rectángulo', 3); pintarListasHTML(); break;
    case 'modoRect': MODPC.modo = 'rect'; avisoH('Modificar: arrastra un rectángulo sobre lo que quieres cambiar', 3); pintarListasHTML(); break;
    case 'vistaSig': siguienteVista(); break;
    default: break;
  }
}

// ---------------------------------------------------------------- entrada en VR: control derecho, manos y cuadro a cuadro
const ENT = { g: false, s: false, dueno: null, duenoS: null, mano: null, tele: null };
function presionarHerramienta(obj, tipo) {
  const ray = rayoDe(obj);
  if (HERR.activa === 'medir') {
    const r = imanMedir(ray.origin, ray.direction, ANG_IMAN_VR);   // imán (esquina / arista / muro / piso) y enderezado
    if (r) { if (r.recto && HERR.medA) avisoH(`Enderezada a ${r.recto}`, 2); puntoMedida(r.punto); } else avisoH('Apunta a una superficie del modelo', 2);
  } else if (HERR.activa === 'marcar') {
    const h = lanzarRayoPieza(ray.origin, ray.direction, 40);
    if (h) { const m = crearMarca(h); MARCAS.trazo = { marca: m, ultimo: h.point.clone(), linea: null }; }
    else avisoH('Apunta a un muro, piso o mueble', 2);
  } else if (HERR.activa === 'material') {
    const h = rayoMaterial(ray, 40);
    if (h) elegirMaterialDeGolpe(h); else avisoH('Apunta a una superficie del modelo', 2);
  } else if (HERR.activa === 'mover') {
    const p = piezaBajoRayo(ray);
    if (p) iniciarAgarre(p.g, p.punto, obj, tipo); else avisoH(MOV.grupos.length ? 'Apunta a una pieza suelta' : 'Este modelo no trae piezas sueltas', 2);
  }
}
function sostenerHerramienta(obj) {
  if (MOV.agarre && MOV.agarre.obj === obj && MOV.agarre.tipo !== 'raton') arrastrar(rayoDe(obj));
  if (MARCAS.trazo) seguirTrazo(rayoDe(obj));
}
function soltarHerramienta() {
  if (MOV.agarre) soltarAgarre();
  if (MARCAS.trazo) terminarTrazo();
}
// Lo llama actualizarVR con el control derecho (gamepad). Devuelve si el gatillo y el stick son de las herramientas.
function controlDerechoHerramientas(der, dt) {
  const gp = der.userData.fuente.gamepad;
  const g = !!gp.buttons[0]?.pressed, s = !!gp.buttons[1]?.pressed;
  if (g && !ENT.g) {
    const ui = golpeUI(der);
    if (ui) { ENT.dueno = 'ui'; clicUI(ui); }
    else if (HERR.activa && !modo360) { ENT.dueno = 'herr'; presionarHerramienta(der, 'control'); }
    else ENT.dueno = 'tele';
  } else if (!g && ENT.g) { if (ENT.dueno === 'herr' && ENT.duenoS !== 'herr') soltarHerramienta(); ENT.dueno = null; }
  ENT.g = g;
  // Grip derecho = agarrar en Mover (si el grip izquierdo también está apretado es Calibrar piso: no se agarra)
  const gripIzq = !!control('left')?.userData.fuente.gamepad.buttons[1]?.pressed;
  if (s && !ENT.s && HERR.activa === 'mover' && !gripIzq && !MOV.agarre) {
    const p = piezaBajoRayo(rayoDe(der));
    if (p) { ENT.duenoS = 'herr'; iniciarAgarre(p.g, p.punto, der, 'control'); }
  } else if (!s && ENT.s && ENT.duenoS) { if (ENT.dueno !== 'herr') soltarHerramienta(); ENT.duenoS = null; }
  ENT.s = s;
  let stick = false;
  if (MOV.agarre && MOV.agarre.obj === der) {
    const [x] = ejes(gp); stick = true;
    if (Math.abs(x) > 0.2) { MOV.agarre.g.rot -= Math.sign(x) * (Math.abs(x) - 0.2) / 0.8 * dt * 2.0; aplicarGrupo(MOV.agarre.g); }
  }
  return { gatillo: ENT.dueno === 'ui' || ENT.dueno === 'herr', stick };
}
// Manos: el pellizco pulgar-índice llega como «selectstart/selectend» del espacio del rayo de la mano
controles.forEach((c) => {
  c.addEventListener('connected', (e) => { if (e.data?.hand) logH('mano conectada', e.data.handedness); });
  c.addEventListener('selectstart', (e) => {
    if (!e.data?.hand || !renderer.xr.isPresenting) return;
    logH('pellizco', e.data.handedness);
    const ui = golpeUI(c);
    if (ui) { clicUI(ui); return; }
    if (e.data.handedness !== 'right' || modo360) return;
    if (HERR.activa) { ENT.mano = { obj: c, dueno: 'herr' }; presionarHerramienta(c, 'mano'); }
    else ENT.mano = { obj: c, dueno: 'tele' };   // sin herramienta: pellizcar y soltar sobre el piso = teletransporte
  });
  c.addEventListener('selectend', (e) => {
    if (!e.data?.hand || !ENT.mano || ENT.mano.obj !== c) return;
    if (ENT.mano.dueno === 'herr') soltarHerramienta();
    else if (ENT.mano.dueno === 'tele' && ENT.tele?.valido) teletransportar(ENT.tele.punto.clone(), null);
    ENT.mano = null; ENT.tele = null;
  });
});
// Dedo índice derecho: tocar los botones de los paneles
const DEDO = { armado: true };
function revisarDedo() {
  const tip = puntaIndice('right', _tmpV); if (!tip) return;
  for (const m of UI3D) {
    if (!m.visible) continue;
    const local = m.worldToLocal(_tmpV2.copy(tip));
    const w = m.geometry.parameters.width, h = m.geometry.parameters.height;
    const dentro = Math.abs(local.x) <= w / 2 && Math.abs(local.y) <= h / 2;
    if (dentro && Math.abs(local.z) < 0.012) {
      if (!DEDO.armado) return;
      DEDO.armado = false;
      const L = m.userData.lienzo, px = (local.x / w + 0.5) * L.width, py = (0.5 - local.y / h) * L.height;
      const b = (m.userData.botones || []).find((q) => px >= q.x && px <= q.x + q.w && py >= q.y && py <= q.y + q.h);
      logH('dedo toca', m.name, b?.id);
      m.userData.alClic?.(b ? b.id : null, new THREE.Vector2(local.x / w + 0.5, local.y / h + 0.5));
      return;
    }
    if (dentro && Math.abs(local.z) < 0.035) return;   // sigue cerca: no se rearma
  }
  DEDO.armado = true;
}
const _rayH = new THREE.Ray();
function actualizarHerramientasVR(dt) {
  laserH.visible = false; reticulaH.visible = false;
  if (modo360) { HERR.hover = null; return; }
  const der = controles.find((c) => c.userData.mano === 'right' && c.userData.fuente);
  const esMano = !!der?.userData.fuente?.hand;
  if (esMano) revisarDedo();
  if (!der) { HERR.hover = null; return; }
  // Sostener (control: gatillo/grip; mano: pellizco): arrastrar la pieza o seguir el trazo
  const sost = (ENT.dueno === 'herr' || ENT.duenoS === 'herr') ? der : (ENT.mano?.dueno === 'herr' ? ENT.mano.obj : null);
  if (sost) sostenerHerramienta(sost);
  rayoDe(der, _rayH);
  const ui = sost ? null : golpeUIDesde(_rayH);
  HERR.hover = ui;
  if (ui && ENT.dueno === 'ui' && ui.mesh === MAT.ventana && ui.id?.startsWith('sl:')) arrastrarDeslizadorMat(ui);   // deslizador: se arrastra con el gatillo
  if (ui) { ponerLaser(_rayH.origin, ui.punto, 0xffffff); return; }
  if (HERR.activa === 'medir') {
    const r = imanMedir(_rayH.origin, _rayH.direction, ANG_IMAN_VR);
    letreroImanVR(r);
    if (r) {
      const borde = r.tipo === 'esquina' || r.tipo === 'arista';
      ponerLaser(_rayH.origin, r.punto, 0xbb552f); ponerReticula(r.punto, r.normal, borde ? 0xffb000 : 0xffffff);
      ponerPrevia(r.punto);
    } else { ponerLaser(_rayH.origin, _tmpV.copy(_rayH.origin).addScaledVector(_rayH.direction, 4), 0x888888); quitarPrevia(); }
  } else if (HERR.activa === 'marcar' || HERR.activa === 'material') {
    const h = lanzarRayoPieza(_rayH.origin, _rayH.direction, 40);   // un rayo BVH por cuadro, solo con herramienta activa
    if (h) {
      ponerLaser(_rayH.origin, h.point, 0xbb552f); ponerReticula(h.point, h.face.normal, 0xffffff);
      if (HERR.activa === 'medir') ponerPrevia(h.point);
    } else { ponerLaser(_rayH.origin, _tmpV.copy(_rayH.origin).addScaledVector(_rayH.direction, 4), 0x888888); quitarPrevia(); }
  } else if (HERR.activa === 'mover') {
    if (MOV.agarre) { ponerLaser(_rayH.origin, _tmpV.set(MOV.agarre.g.C.x + MOV.agarre.g.dx, MOV.agarre.y, MOV.agarre.g.C.z + MOV.agarre.g.dz), 0xbb552f); return; }
    const p = piezaBajoRayo(_rayH);
    ponerLaser(_rayH.origin, p ? p.punto : _tmpV.copy(_rayH.origin).addScaledVector(_rayH.direction, 4), p ? 0xbb552f : 0x888888);
    if (p) { ponerReticula(p.punto, ARRIBA, 0xbb552f); if (HERR.estado !== p.g.etiqueta) HERR.estado = p.g.etiqueta; }
  } else if (esMano && ENT.mano?.dueno === 'tele') {
    // teletransporte con la mano: rayo recto al piso
    const h = lanzarRayo(_rayH.origin, _rayH.direction, 25);
    const ok = h && destinoValido(h);
    ENT.tele = h ? { punto: h.point.clone(), valido: ok } : null;
    if (h) { ponerLaser(_rayH.origin, h.point, ok ? 0xc9b28a : 0xd0605a); ponerReticula(h.point, h.face.normal, ok ? 0xffffff : 0xd0605a); }
  }
}
function actualizarHerramientas(dt, dtReal) {
  if (!HERR.listo) return;
  if (HERR.estado !== HERR._e) { HERR._e = HERR.estado; HERR._t = 5; }   // el renglón de estado se limpia a los 5 s
  else if (HERR.estado && (HERR._t -= dtReal) <= 0) HERR.estado = '';
  muestrearTrayecto(dtReal);
  if (renderer.xr.isPresenting) {
    actualizarManos();
    actualizarHerramientasVR(dt);
    actualizarPanelVR(dt);
    actualizarTarjetaCal(dt);
    actualizarVentanaMat();
    if (MAPA.malla) MAPA.malla.visible = HERR.mapaVisible && !modo360;
  } else {
    laserH.visible = reticulaH.visible = panelH.visible = iconoH.visible = tarjetaCal.visible = MAT.ventana.visible = false;
    if (MED.etIman) MED.etIman.visible = false;
    for (const m of manosXR) m.malla.visible = false;
    actualizarMedirPantalla(dtReal);   // Medir en celular (cruz, lupa, imán) o en la PC (imán junto al cursor); nada si Medir está apagado
  }
  grupoH.visible = !modo360;
  for (const g of MOV.grupos) if (g.sombra) g.sombra.visible = g.nodos[0].visible;   // 13 dic 2026: siempre (se va solo con «sin muebles»)
  if (HERR.mapaVisible) { MAPA.t -= dtReal; if (MAPA.t <= 0) { MAPA.t = 0.25; dibujarMinimapa(); } }   // 4 Hz
  if (TRAY.grabando && !renderer.xr.isPresenting) { const b = $('btnHerrTrayecto'); if (b) b.textContent = `Detener (${Math.floor(TRAY.t)} s)`; }
}
function herramientasAlSalirVR() {
  if (MOV.agarre) soltarAgarre();
  if (MARCAS.trazo) terminarTrazo();
  ENT.g = ENT.s = false; ENT.dueno = ENT.duenoS = null; ENT.mano = null; ENT.tele = null;
  HERR.hover = null; tarjetaCal.visible = false; MAT.ventana.visible = false;
  if (MAPA.malla) MAPA.malla.visible = false;
  $('minimapaDEC')?.classList.toggle('visible', HERR.mapaVisible);
}

// ---------------------------------------------------------------- escritorio: mouse y teclas
function rayoMouse(e) {
  const ndc = new THREE.Vector2((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
  const rc = new THREE.Raycaster(); rc.setFromCamera(ndc, camara); return rc.ray;
}
function punteroHerramientas(tipo, e) {
  if (REPRO.activo) return true;
  if (renderer.xr.isPresenting || modo360) return false;
  if (tipo === 'down' && HERR.activa === 'mover') {
    const p = piezaBajoRayo(rayoMouse(e)); if (!p) return false;
    iniciarAgarre(p.g, p.punto, null, 'raton'); lienzo.setPointerCapture(e.pointerId); return true;
  }
  if (MOV.agarre?.tipo === 'raton') {
    if (tipo === 'move') { arrastrar(rayoMouse(e)); return true; }
    if (tipo === 'up') { soltarAgarre(); return true; }
  }
  return false;
}
lienzo.addEventListener('wheel', (e) => {
  if (MOV.agarre?.tipo !== 'raton') return;
  e.preventDefault(); e.stopImmediatePropagation();
  MOV.agarre.g.rot -= Math.sign(e.deltaY) * THREE.MathUtils.degToRad(7.5); aplicarGrupo(MOV.agarre.g);
}, { passive: false, capture: true });
function clicHerramienta(ray) {
  if (!HERR.activa) return false;
  if (HERR.activa === 'medir') {
    if (MEDT.activo) { if (MEDT.caminar) return false; avisoH('Apunta con la cruz y toca «Punto»', 2); return true; }   // celular: mira al centro, no el dedo
    const r = imanMedir(ray.origin, ray.direction, tolDesdePx(TOL_IMAN_PX.raton));
    if (r) { if (r.recto && HERR.medA) avisoH(`Enderezada a ${r.recto}`, 2); puntoMedida(r.punto); MEDT.ratonMovio = true; } else UI.aviso('Haz clic sobre el modelo', 1500);
  }
  else if (HERR.activa === 'marcar') { const h = lanzarRayoPieza(ray.origin, ray.direction, 200); if (h) { MARCAS.trazo = { marca: crearMarca(h), ultimo: null, linea: null }; terminarTrazo(); } else UI.aviso('Haz clic sobre el modelo', 1500); }
  else if (HERR.activa === 'material') { const h = rayoMaterial(ray, 200); if (h) elegirMaterialDeGolpe(h); else UI.aviso('Haz clic sobre el modelo', 1500); }
  return true;   // con herramienta activa el clic no teletransporta
}
function teclaHerramientas(k) {
  if (REPRO.activo) { if (k === 'escape') { REPRO.cancelado = true; terminarReproduccion(); UI.aviso('Reproducción cancelada (sin video)', 2000); } return true; }
  if (k === 'escape' && HERR.activa) { setHerramienta(null); return true; }
  // Atajos de la PC (14 dic 2026, Arquitecto DEC): C caminar, M mover, F medir, R modificar (rayar / rectángulo y dictar)
  if (!renderer.xr.isPresenting && !modo360) { const at = { c: 'caminar', m: 'mover', f: 'medir', r: 'marcar' }[k]; if (at) { setHerramienta(at === HERR.activa ? 'caminar' : at); pintarListasHTML?.(); return true; } }
  if ((k === 'q' || k === 'e') && HERR.activa === 'mover' && MOV.ultimo) {
    MOV.ultimo.rot += (k === 'q' ? 1 : -1) * THREE.MathUtils.degToRad(15); aplicarGrupo(MOV.ultimo); guardarAcomodo(); return true;
  }
  return false;
}

// ---------------------------------------------------------------- panel de la PC / celular (HTML)
function pintarListasHTML() {
  const p = $('panelHerr'); if (!p) return;
  p.querySelectorAll('[data-herr]').forEach((b) => {
    const id = b.dataset.herr;
    b.classList.toggle('activo', id === HERR.activa || (id === 'caminar' && !HERR.activa) || (id === 'minimapa' && HERR.mapaVisible) || (id === 'trayecto' && TRAY.grabando));
    if (id === 'trayecto') b.textContent = TRAY.grabando ? `Detener (${Math.floor(TRAY.t)} s)` : 'Grabar trayecto';
  });
  $('btnMenu_caminar')?.classList.toggle('principal', !HERR.activa);
  const bm = $('btnMenu_minimapa'); if (bm) { bm.textContent = HERR.mapaVisible ? 'Ocultar mapa' : 'Minimapa'; bm.classList.toggle('principal', HERR.mapaVisible); }
  $('herrInfo').textContent = textoEstado();
  { const bc = $('btnCambios'); if (bc) bc.textContent = `Cambios (${MARCAS.lista ? MARCAS.lista.length : 0})`; }
  // Medidas
  const lm = $('herrMedidas');
  lm.innerHTML = MED.lista.length ? '' : '<small>Sin medidas. Herramienta Medir: clic en el 1er punto y en el 2º.</small>';
  MED.lista.forEach((m) => { const li = document.createElement('div'); li.className = 'fila'; li.textContent = `${m.n}. ${m.d.toFixed(2)} m${m.lugar ? ' · ' + m.lugar : ''}`; lm.appendChild(li); });
  $('herrNumMed').textContent = MED.lista.length;
  // Marcas (con nota editable y dictado)
  const lk = $('herrMarcas');
  if (!lk.contains(document.activeElement)) {
    lk.innerHTML = MARCAS.lista.length ? '' : '<small>Sin cambios. Herramienta Modificar: clic sobre un muro, piso o mueble.</small>';
    MARCAS.lista.forEach((m) => {
      const d = document.createElement('div'); d.className = 'marca'; d.dataset.n = m.n;
      const t = document.createElement('b'); t.textContent = `Cambio ${m.n} · ${m.punto || ''} · ${m.superficie}`;
      const s = document.createElement('small'); s.textContent = `${m.objeto}${m.material ? ' · ' + m.material : ''} · ${m.pos.map((v) => v.toFixed(2)).join(', ')} m`;
      const ta = document.createElement('textarea'); ta.value = m.nota || ''; ta.placeholder = 'Nota de esta marca'; ta.rows = 2;
      ta.oninput = () => { m.nota = ta.value; guardarMarcas(); };
      const f = document.createElement('div'); f.className = 'botonesH';
      if (VOZ) { const b = document.createElement('button'); b.textContent = DICT.activo ? 'Escuchando…' : 'Dictar'; b.onclick = (e) => { e.stopPropagation(); dictar((tx, fin) => { ta.value = tx; m.nota = tx; if (fin) guardarMarcas(); }); }; f.appendChild(b); }
      const ir = document.createElement('button'); ir.textContent = 'Ir'; ir.onclick = (e) => { e.stopPropagation(); const v = { n: m.n, nombre: m.punto, pos: m.camara.pos, piso: pisoParaPunto(new THREE.Vector3().fromArray(m.camara.pos).setY(m.camara.pos[1] - 1.6)), yaw: new THREE.Euler().setFromQuaternion(new THREE.Quaternion().fromArray(m.camara.quat), 'YXZ').y, pitch: 0 }; irAVista(v); };
      const q = document.createElement('button'); q.textContent = 'Quitar'; q.onclick = (e) => { e.stopPropagation(); MARCAS.lista = MARCAS.lista.filter((x) => x !== m); guardarMarcas(); pintarMarcas(); };
      // 21 dic 2026 (Arquitecto DEC): «que me permita subir una foto para que veas la textura o el tipo de mueble que quiero y dónde ponerlo»
      const fo = document.createElement('button'); fo.textContent = '📷 Foto'; fo.title = 'Sube una foto de la textura o del mueble que quieres aquí';
      const fi = document.createElement('input'); fi.type = 'file'; fi.accept = 'image/*'; fi.multiple = true; fi.hidden = true;
      fo.onclick = (e) => { e.stopPropagation(); fi.click(); };
      fi.onchange = async () => {
        for (const file of fi.files) {
          const img = await createImageBitmap(file), k = Math.min(1, 900 / Math.max(img.width, img.height));
          const cv = document.createElement('canvas'); cv.width = Math.round(img.width * k); cv.height = Math.round(img.height * k);
          cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
          (m.fotos ||= []).push({ tipo: m.fotoTipo || 'textura', nombre: file.name, img: cv.toDataURL('image/jpeg', 0.8) });
        }
        try { guardarMarcas(); } catch (err) { avisoH('La foto es muy pesada para guardarse en el navegador; usa «Guardar cambios» ya', 4); }
        fi.value = ''; pintarListasHTML(); avisoH(`Foto agregada a la marca ${m.n}`, 2);
      };
      const ti = document.createElement('select'); ti.title = '¿Qué es la foto?';
      ['textura', 'mueble', 'otro'].forEach((v) => { const o = document.createElement('option'); o.value = o.textContent = v; ti.appendChild(o); });
      ti.value = m.fotoTipo || 'textura'; ti.onchange = () => { m.fotoTipo = ti.value; guardarMarcas(); };
      // 21 dic 2026 (Arquitecto DEC: «no tener que subir hasta arriba para guardar; si son 50 cambios me tardo mucho»): Guardar en cada cambio
      const gu = document.createElement('button'); gu.textContent = 'Guardar'; gu.style.cssText = 'background:#c9a227;color:#1a1a1a;font-weight:700';
      gu.onclick = (e) => { e.stopPropagation(); m.nota = ta.value; guardarMarcas(); guardarTodo(); gu.textContent = 'Guardado ✓'; setTimeout(() => (gu.textContent = 'Guardar'), 2000); };
      f.append(gu, fo, ti, fi, ir, q); d.append(t, s, ta, f);
      if (m.fotos?.length) {
        const g = document.createElement('div'); g.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;margin-top:4px';
        m.fotos.forEach((ph, i) => { const im = document.createElement('img'); im.src = ph.img; im.title = `${ph.tipo} · ${ph.nombre} (clic = quitar)`;
          im.style.cssText = 'width:72px;height:72px;object-fit:cover;border-radius:8px;border:1px solid var(--borde);cursor:pointer';
          im.onclick = (e) => { e.stopPropagation(); if (confirm('¿Quitar esta foto?')) { m.fotos.splice(i, 1); guardarMarcas(); pintarListasHTML(); } }; g.appendChild(im); });
        d.appendChild(g);
      }
      lk.appendChild(d);
    });
  }
  $('herrNumMar').textContent = MARCAS.lista.length;
  // Mover
  $('herrMov').textContent = MOV.grupos.length ? `${MOV.grupos.length} piezas sueltas (${[...new Set(MOV.grupos.map((g) => g.nombre))].join(', ')}) · ${MOV.movidas()} movidas · ${MOV.copias()} copias · arrastra la pieza; rueda o Q / E para girar; Ctrl + C para copiarla; Supr borra la copia.` : 'Este modelo no trae piezas sueltas en «moviles» de escena.json.';
  // Vistas
  const lv = $('herrVistas'), L = VISTAS.lista();
  lv.innerHTML = L.length ? '' : '<small>Sin vistas. «Guardar vista» descarga un JPG y guarda el punto aquí.</small>';
  L.forEach((v, i) => {
    const d = document.createElement('div'); d.className = 'fila';
    const s = document.createElement('span'); s.textContent = `${v.n}. ${v.nombre}${v.vr ? ' (VR)' : ''}`;
    const ir = document.createElement('button'); ir.textContent = 'Ir'; ir.onclick = (e) => { e.stopPropagation(); VISTAS.i = i; irAVista(v); };
    const q = document.createElement('button'); q.textContent = 'Quitar'; q.onclick = (e) => { e.stopPropagation(); VISTAS.arr.splice(i, 1); VISTAS.guardar(); pintarListasHTML(); };
    d.append(s, ir, q); lv.appendChild(d);
  });
  $('herrNumVis').textContent = L.length;
  const dur = TRAY.ultimaDur;
  $('btnTrayUltimo').disabled = dur == null;
  $('btnTrayUltimo').textContent = dur != null ? `Descargar el último (${Math.round(dur)} s)` : 'Sin trayecto guardado';
}
function abrirNotaMarca(n) {
  const p = $('panelCambios'); if (!p) return;   // 21 dic 2026: las marcas viven en su propio panel «Cambios»
  p.classList.add('visible');
  pintarListasHTML();
  const ta = p.querySelector(`.marca[data-n="${n}"] textarea`);
  if (ta) { ta.scrollIntoView({ block: 'nearest' }); if (!ES_MOVIL) ta.focus(); }
}
function prepararHerramientasHTML() {
  const css = document.createElement('style');
  css.textContent = `
  #panelHerr { position: absolute; left: 16px; top: 70px; width: min(330px, calc(100vw - 32px)); max-height: calc(100% - 160px); overflow: auto;
    background: rgba(20,21,24,0.9); border: 1px solid var(--borde); border-radius: 14px; padding: 12px; display: none; pointer-events: auto; z-index: 12; font-size: 13px; }
  #panelHerr.visible { display: block; }
  #panelHerr h3 { margin: 0 0 8px; font-size: 12px; letter-spacing: .14em; text-transform: uppercase; color: var(--acento); font-weight: 600; display: flex; align-items: center; gap: 8px; }
  #panelHerr h3 span { flex: 1; }
  #panelHerr .rejilla { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
  #panelHerr button { padding: 7px 10px; font-size: 13px; border-radius: 10px; }
  #panelHerr button.activo { background: var(--naranja); border-color: var(--naranja); color: #fff; }
  #herrInfo { margin: 8px 0; color: var(--acento); min-height: 1.3em; }
  #panelHerr details { border-top: 1px solid var(--borde); padding-top: 6px; margin-top: 6px; }
  #panelHerr summary { cursor: pointer; color: var(--texto); font-weight: 600; margin-bottom: 4px; }
  #panelHerr .fila { display: flex; gap: 6px; align-items: center; margin: 4px 0; }
  #panelHerr .fila span { flex: 1; }
  #panelHerr .botonesH { display: flex; gap: 6px; margin: 4px 0; flex-wrap: wrap; }
  #panelHerr .marca { border: 1px solid var(--borde); border-radius: 10px; padding: 6px 8px; margin: 6px 0; }
  #panelHerr .marca small { display: block; opacity: .65; font-size: 11px; margin: 2px 0 4px; word-break: break-all; }
  #panelHerr select { font: 13px system-ui, sans-serif; color: #f4f1ea; background: rgba(255,255,255,.07); border: 1px solid var(--borde); border-radius: 8px; padding: 4px; }
  #panelHerr textarea { width: 100%; box-sizing: border-box; font: 14px system-ui, sans-serif; color: #f4f1ea; background: rgba(255,255,255,.07);
    border: 1px solid var(--borde); border-radius: 8px; padding: 6px 8px; resize: vertical; }
  #panelHerr small { color: var(--tenue); }
  #minimapaDEC { position: absolute; right: 16px; top: 56px; width: min(560px, 60vw, 70vh); display: none; pointer-events: auto; z-index: 11;
    border-radius: 12px; overflow: hidden; border: 1px solid var(--borde); box-shadow: 0 4px 18px rgba(0,0,0,.45); background: #e9e6df; }
  #minimapaDEC.visible { display: block; }
  #minimapaDEC canvas { width: 100%; height: auto; display: block; cursor: crosshair; touch-action: none; }
  #minimapaDEC button { position: absolute; bottom: 2px; right: 6px; padding: 2px 10px; font-size: 12px; }   /* abajo: arriba van las pestañas de nivel */
  body.herrActiva canvas { cursor: crosshair; }
  #btnPiso { display: none !important; }   /* ahora es «Calibrar altura» en el menú; su función sigue aquí */
  body.reproduciendo #hud, body.reproduciendo #carga { visibility: hidden; }
  body.reproduciendo { background: #000; }`;
  css.textContent += '\n' + (css.textContent.match(/[^{}]*#panelHerr[^{}]*\{[^}]*\}/g) || []).map((r) => r.replaceAll('#panelHerr', '#panelCambios')).join('\n')
    + '\n  #panelCambios { left: auto; right: 16px; width: min(300px, calc(100vw - 32px)); max-height: 55%; }';
  document.head.appendChild(css);
  const p = document.createElement('div'); p.id = 'panelHerr';
  p.innerHTML = `<h3><span>Herramientas</span><button id="btnCerrarHerr">Cerrar</button></h3>
    <div class="rejilla">${LISTA_HERR.filter(([id]) => !EN_MENU[id]).map(([id, t]) => `<button data-herr="${id}"${id === 'trayecto' ? ' id="btnHerrTrayecto"' : ''}>${t}</button>`).join('')}</div>
    <div id="herrInfo"></div>
    <div class="botonesH"><button data-acc="guardarCambios" style="background:#c9a227;color:#1a1a1a;font-weight:700">Guardar cambios</button></div>
    <details open><summary>Medidas (<span id="herrNumMed">0</span>)</summary><div id="herrMedidas"></div>
      <div class="botonesH"><button data-acc="borrarMedida">Borrar última</button><button data-acc="borrarMedidas">Borrar todas</button></div></details>
    <details><summary>Mover muebles</summary><small id="herrMov"></small>
      ${VOZ ? '<div class="botonesH"><button data-acc="vozMuebles">Ocultar / mostrar por voz</button></div>' : ''}
      <div class="botonesH"><button data-acc="copiar">Copiar pieza tocada</button><button data-acc="borrarCopia">Borrar copia</button></div>
      <div class="botonesH"><button data-acc="exportarAcomodo">Exportar acomodo (JSON)</button><button data-acc="acomodo">Regresar acomodo original</button></div></details>
    <details><summary>Mis vistas (<span id="herrNumVis">0</span>)</summary><div id="herrVistas"></div></details>
    <details><summary>Trayecto y video</summary>
      <div class="botonesH"><button id="btnTrayUltimo">Sin trayecto guardado</button></div>
      <div class="botonesH"><button id="btnTrayCargar">Reproducir y grabar video (.json)</button><input id="archivoTray" type="file" accept=".json,application/json" hidden></div>
      <small>El video sale en webm 1920×1080 a 30 fps; trayecto_a_mp4.py lo pasa a MP4 H.264. También: ?reproducir=archivo.json</small></details>`;
  $('hud').appendChild(p);
  // 21 dic 2026 (Arquitecto DEC): «la sección Cambios debe ir afuera de la ventana flotante de Herramientas y en el menú de abajo»
  const pc = document.createElement('div'); pc.id = 'panelCambios';
  // 21 dic 2026 (Arquitecto DEC, regla de todos los proyectos): al tocar «Rayar y dictar» no aparece otra ventana de Cambios; la lista
  // (Cambio 1, Cambio 2…) y «Subir foto» viven en esta ventana flotante. En el visor privado no se exporta JSON: cada cambio queda
  // guardado directo y Claude lo lee; solo la página pública (escena.json "publica": true) descarga archivo.
  pc.innerHTML = `<h3><span>✏️ Rayar y dictar (<span id="herrNumMar">0</span>)</span><button id="btnCerrarCambios">Cerrar</button></h3>
    <small>Clic = pin · arrastra = raya · Mayús + arrastra = rectángulo · luego dicta o escribe el cambio</small>
    <div class="botonesH"><button id="btnFotoRayar">📷 Subir foto</button><input id="archFotoRayar" type="file" accept="image/*" multiple hidden>
      <button data-acc="guardarCambios" style="background:#c9a227;color:#1a1a1a;font-weight:700">Guardar cambios</button></div>
    <div id="herrMarcas"></div>
    ${CONFIG.publica ? '<div class="botonesH"><button data-acc="exportarMarcas">Exportar marcas y medidas (JSON)</button></div>' : ''}`;
  $('hud').appendChild(pc);
  ['keydown', 'keyup', 'pointerdown', 'click', 'wheel', 'touchstart'].forEach((t) => pc.addEventListener(t, (e) => e.stopPropagation(), { passive: true }));
  pc.querySelectorAll('[data-acc]').forEach((b) => (b.onclick = (e) => { e.stopPropagation(); ejecutarHerr(b.dataset.acc); }));
  $('btnCerrarCambios').onclick = (e) => { e.stopPropagation(); pc.classList.remove('visible'); if (HERR.activa === 'marcar') setHerramienta(null); };
  // «Subir foto»: va al último cambio rayado (sin cambio todavía, pide rayar primero)
  $('btnFotoRayar').onclick = (e) => { e.stopPropagation(); if (!MARCAS.lista.length) { avisoH('Primero raya o toca el lugar del cambio; luego sube la foto', 3); return; } $('archFotoRayar').click(); };
  $('archFotoRayar').onchange = async () => {
    const m = MARCAS.lista[MARCAS.lista.length - 1], fi = $('archFotoRayar'); if (!m) return;
    for (const file of fi.files) {
      const img = await createImageBitmap(file), k = Math.min(1, 900 / Math.max(img.width, img.height));
      const cv = document.createElement('canvas'); cv.width = Math.round(img.width * k); cv.height = Math.round(img.height * k);
      cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
      (m.fotos ||= []).push({ tipo: m.fotoTipo || 'textura', nombre: file.name, img: cv.toDataURL('image/jpeg', 0.8) });
    }
    try { guardarMarcas(); } catch (err) { avisoH('La foto es muy pesada para guardarse en el navegador; súbela más chica', 4); }
    fi.value = ''; pintarListasHTML(); avisoH(`Foto agregada al cambio ${m.n}`, 2);
  };
  ['keydown', 'keyup', 'pointerdown', 'click', 'wheel', 'touchstart'].forEach((t) => p.addEventListener(t, (e) => e.stopPropagation(), { passive: true }));
  p.querySelectorAll('[data-herr]').forEach((b) => (b.onclick = (e) => { e.stopPropagation(); ejecutarHerr(b.dataset.herr); }));
  p.querySelectorAll('[data-acc]').forEach((b) => (b.onclick = (e) => { e.stopPropagation(); ejecutarHerr(b.dataset.acc); }));
  $('btnCerrarHerr').onclick = (e) => { e.stopPropagation(); p.classList.remove('visible'); };
  $('btnTrayUltimo').onclick = (e) => { e.stopPropagation(); const u = leerLS(LS('trayecto'), null); if (u) descargar(`trayecto_${claveProy()}_${sello()}.json`, JSON.stringify(u)); };
  $('btnTrayCargar').onclick = (e) => { e.stopPropagation(); $('archivoTray').click(); };
  $('archivoTray').onchange = async () => {
    const f = $('archivoTray').files?.[0]; if (!f) return;
    try { const d = JSON.parse(await f.text()); p.classList.remove('visible'); reproducirTrayecto(d, true); } catch (err) { UI.aviso('Ese archivo no es un trayecto', 3000); }
    $('archivoTray').value = '';
  };
  // Botón «Herramientas» en la barra
  const b = document.createElement('button'); b.id = 'btnHerramientas'; b.textContent = 'Herramientas';
  b.onclick = (e) => { e.stopPropagation(); p.classList.toggle('visible'); pintarListasHTML(); };
  $('barraBotones').insertBefore(b, $('btnAyuda'));
  // 21 dic 2026 (Arquitecto DEC: «no veo el botón para rayar y dictar»): acceso directo en la barra, sin entrar a Herramientas
  const rd = document.createElement('button'); rd.id = 'btnRayarDictar'; rd.textContent = '✏️ Rayar y dictar';
  rd.style.cssText = 'background:#BB552F;color:#fff;font-weight:600';
  rd.onclick = (e) => { e.stopPropagation(); rd.blur(); if (HERR.activa !== 'marcar') setHerramienta('marcar'); MODPC.modo = 'rayar'; $('panelCambios').classList.add('visible'); pintarListasHTML();
    avisoH('Rayar y dictar: clic = pin · arrastra = raya · Mayús + arrastra = rectángulo · luego dicta y «Subir foto» si hace falta', 6); };
  $('barraBotones').insertBefore(rd, b);
  for (const [id, t] of Object.entries(EN_MENU)) {
    const m = document.createElement('button'); m.id = `btnMenu_${id}`; m.textContent = t; m.onclick = (e) => { e.stopPropagation(); m.blur(); ejecutarHerr(id); };
    $('barraBotones').insertBefore(m, $('btnAyuda'));
  }
  rotuloPiso();
  // Minimapa en la PC (el mismo lienzo es la textura del minimapa en VR)
  const m = document.createElement('div'); m.id = 'minimapaDEC';
  MAPA.lienzo = document.createElement('canvas'); MAPA.lienzo.width = MAPA.lienzo.height = MAPA.V;
  const cerrar = document.createElement('button'); cerrar.textContent = 'Cerrar';
  cerrar.onclick = (e) => { e.stopPropagation(); alternarMinimapa(false); };
  const bz = [['+', 1.4, 'Acercar', 78], ['−', 1 / 1.4, 'Alejar', 116]].map(([t, f, et, der]) => { const q = document.createElement('button'); q.textContent = t; q.title = et; q.setAttribute('aria-label', et);
    q.style.right = `${der}px`; q.onclick = (e) => { e.stopPropagation(); q.blur(); zoomMapa(f); }; return q; });
  m.append(MAPA.lienzo, cerrar, ...bz); $('hud').appendChild(m);
  MAPA.lienzo.addEventListener('wheel', (e) => { e.preventDefault(); const r = MAPA.lienzo.getBoundingClientRect(); zoomMapa(e.deltaY < 0 ? 1.2 : 1 / 1.2, (e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height); }, { passive: false });
  ['pointerdown', 'click', 'wheel', 'touchstart'].forEach((t) => m.addEventListener(t, (e) => e.stopPropagation(), { passive: true }));
  MAPA.lienzo.addEventListener('click', (e) => {
    const r = MAPA.lienzo.getBoundingClientRect(), u = (e.clientX - r.left) / r.width, v = (e.clientY - r.top) / r.height;
    if (v * MAPA.V > MAPA.V - 26) return;
    irDesdeMapa(u, v);
  });
  // Ayuda
  const ay = $('ayuda');
  if (ay) ay.insertAdjacentHTML('beforeend', `<h3>Herramientas (13 dic 2026)</h3><p>Quest: panel en la mano izquierda (apunta con el control derecho y gatillo, pellizca, o tócalo con el índice).
    X o palma izquierda hacia la cara: minimizar / restaurar. Medir y Modificar: gatillo o pellizco. Mover: grip, gatillo o pellizco sobre la pieza; stick derecho o girar la muñeca: girar.
    «Caminar» regresa el gatillo al teletransporte. PC: botón «Herramientas»; Esc suelta la herramienta; Q / E giran la pieza.</p>`);
}

// ---------------------------------------------------------------- h) Material (13 dic 2026, pedido del Arquitecto DEC: «mapear son los materiales PBR»)
// Apuntar a una superficie lee su material del GLB; la ventana de muestras (tableta a ~0.9 m) cambia ese material en TODAS las mallas
// que lo usan, con texturas CC0 (ambientCG / Poly Haven) en KTX2 1K que se bajan solo al elegirlas. La luz horneada se respeta: el
// lightmap y su intensidad no cambian; solo albedo, normal, rugosidad y metal (el lightmap multiplica el color base como antes).
// Tres modos: «pbr» (textura del catálogo), «cristal» (transparencia real: alfa premultiplicado + reflejo del entorno, sin
// transmission en el Quest) y «tela» (cortinas: transparencia, paso de luz, trama). Defaults del proyecto en escena.json:
//   "materiales_visor": {"por_material": {"Material_5": {"modo": "cristal", "preset": "vidrio_claro_templado"}},
//                        "ocultar_caras": [{"malla", "material", "min": [x,y,z], "max": [x,y,z]}],   (coordenadas del visor, Y arriba)
//                        "blackout": {"materiales": ["…"], "nombre": "…"}}
// Rendimiento: nada por cuadro salvo el rayo BVH de la retícula (como Medir); la tableta se redibuja solo si cambia; máximo
// MAX_MAT materiales con textura del catálogo a la vez (memoria del Quest 2); las texturas sin uso se liberan.
const MAX_MAT = ES_VISOR_VR ? 6 : Infinity;   // el tope de 6 es por la memoria del Quest; en la PC el Arquitecto DEC trabaja muchos materiales (14 dic 2026)
const MAT = {
  cat: null, catProm: null, porId: new Map(), minis: new Map(),
  grupos: null, sel: null, pagina: 'muestras', familia: 'piedras',
  cambios: {},        // nombre del material → cambio vigente (defaults del proyecto + lo de este aparato)
  locales: {},        // lo guardado en este aparato (localStorage)
  defectos: {},       // escena.json → materiales_visor.por_material
  tex: new Map(),     // id del catálogo → { prom, mapas, usos }
  avisoLuz: false, firma: '', ventana: null, blackoutAbierto: false, ocultas: 0
};
const VENT_W = 1200, VENT_H = 900;
MAT.ventana = crearLetrero(0.8, 0.8 * VENT_H / VENT_W, VENT_W, VENT_H);
MAT.ventana.name = 'ventana_materiales'; MAT.ventana.visible = false; MAT.ventana.renderOrder = 994;
registrarUI3D(MAT.ventana, [], (id, uv) => clicVentanaMat(id, uv));

const PRESETS_CRISTAL = {
  vidrio_claro_templado: { nombre: 'Vidrio claro templado', transp: 0.92, color: '#e4efec', reflejo: 0.9, rug: 0.03, doble: true },
  vidrio_esmerilado: { nombre: 'Vidrio esmerilado', transp: 0.5, color: '#f1f2f0', reflejo: 0.35, rug: 0.55, doble: true },
  vidrio_tintado_gris: { nombre: 'Vidrio tintado gris', transp: 0.72, color: '#787b7b', reflejo: 0.9, rug: 0.03, doble: true },
  espejo: { nombre: 'Espejo', transp: 0, color: '#f2f2f2', reflejo: 1, rug: 0.02, doble: false, espejo: true }
};
const TINTES_VIDRIO = [['claro', '#e4efec'], ['verde', '#a8c8b6'], ['gris', '#787b7b'], ['bronce', '#a5835f']];
const PRESETS_TELA = {
  tul_transparente: { nombre: 'Tul transparente', transp: 0.72, luz: 0.5, trama: true, rug: 0.9 },
  lino_traslucido: { nombre: 'Lino traslúcido (deja pasar luz)', transp: 0.3, luz: 0.75, trama: true, rug: 0.92 },
  lino_semiopaco: { nombre: 'Lino semi-opaco', transp: 0.1, luz: 0.35, trama: true, rug: 0.95 },
  blackout: { nombre: 'Blackout', transp: 0, luz: 0, trama: false, rug: 0.95 }
};
const COLORES_TELA = [['original', null], ['blanco', '#f3f0ea'], ['crema', '#e9dfcc'], ['arena', '#cbb89a'], ['gris', '#9c9a96'], ['grafito', '#4a4643']];
const TRAMA_ID = 'dec_lino_neutro';   // alfa de la trama (tul / lino) del catálogo

// Nombre legible: «DEC_sc15_piso_marmol_crema_60x120» → «piso marmol crema 60x120»
function nombreLegible(n) {
  const nv = MAT?.cambios?.[n]?.nombre; if (nv) return nv;   // 14 dic 2026: nombre que le puso el Arquitecto DEC («Renombrar»)
  return String(n || '').replace(/__[\w$]+$/, '').replace(/\.\d{3}$/, '').replace(/^DEC_/, '').replace(/^(sc|coc|ter|alb)\d+_/, '').replace(/_/g, ' ').trim() || String(n || '');
}
function mallaDeGolpe(hit) {
  if (hit?.piezaDEC) return hit.object;
  if (!hit?.face || !rangosColision.length) return null;
  const v = hit.face.a; let lo = 0, hi = rangosColision.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (rangosColision[mid].base <= v) lo = mid; else hi = mid - 1; }
  return rangosColision[lo].malla;
}
// Índice del material de la cara tocada dentro de su malla original (piezas con varios materiales: muro con zoclo, mueble…)
function indiceMatDeGolpe(hit) {
  if (hit?.piezaDEC) return hit.face?.materialIndex || 0;
  try {
    if (!hit?.face || !rangosColision.length || hit.faceIndex == null) return 0;
    const v = hit.face.a; let lo = 0, hi = rangosColision.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (rangosColision[mid].base <= v) lo = mid; else hi = mid - 1; }
    const R = rangosColision[lo], g = R.malla.geometry; if (!Array.isArray(R.malla.material) || !g.groups?.length) return 0;
    const porInst = g.index ? g.index.count : g.attributes.position.count;
    const loc = (hit.faceIndex * 3 - R.ibase) % porInst;
    const gr = g.groups.find((q) => loc >= q.start && loc < q.start + q.count);
    return gr ? gr.materialIndex : 0;
  } catch (e) { return 0; }
}
// Grupos por NOMBRE de material: registrarMallasLuz clona el material por objeto, así que «el mismo material» son varios clones
function gruposMat() {
  if (MAT.grupos) return MAT.grupos;
  MAT.grupos = new Map();
  modelo?.traverse((o) => {
    if (!o.isMesh) return;
    for (const m of materialesDe(o)) {
      if (!m?.isMeshStandardMaterial || !m.name) continue;
      let g = MAT.grupos.get(m.name);
      if (!g) { g = { nombre: m.name, mats: new Set(), mallas: new Set(), orig: new Map(), mpu: undefined, texs: [], token: 0 }; MAT.grupos.set(m.name, g); }
      g.mats.add(m); g.mallas.add(o);
    }
  });
  return MAT.grupos;
}
// Piezas que entran o salen sin rehornear (14 dic 2026, Arquitecto DEC: «quita las cancelerías de la IA y deja las del ArchiCAD»).
// escena.json → "agregados": ["archivo.glb", …] (en las mismas coordenadas del modelo) y "quitar": [{ material, nombre, caja: [[x,y,z],[x,y,z]] }]:
// quita las mallas con ese material y/o cuyo nombre contiene «nombre»; con «caja» solo los triángulos que caen completos adentro. Con «fuera»: true, al revés: deja solo los de adentro.
// «rectangulo»: true en «quitar» (15 dic 2026, Arquitecto DEC: «dejarla toda el agua en un solo rectángulo»): lo que quedó de la pieza, que es
// plano y horizontal, se cambia por UN rectángulo del tamaño total (2 triángulos), con la textura en metros.
function rectanguloUnico(o) {
  const b = new THREE.Box3(), v = new THREE.Vector3(), ix = o.geometry.index, p = o.geometry.attributes.position, inv = o.matrixWorld.clone().invert();
  for (let i = 0; i < ix.count; i++) b.expandByPoint(v.fromBufferAttribute(p, ix.getX(i)).applyMatrix4(o.matrixWorld));
  const y = b.max.y, E = [[b.min.x, b.max.z], [b.max.x, b.max.z], [b.max.x, b.min.z], [b.min.x, b.min.z]], g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(E.flatMap(([x, z]) => v.set(x, y, z).applyMatrix4(inv).toArray()), 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(E.flatMap(([x, z]) => [x, -z]), 2));
  g.setIndex([0, 1, 2, 0, 2, 3]); g.computeVertexNormals(); g.computeTangents?.(); o.geometry = g;
  console.info(`[rectángulo único] ${o.name}: ${(b.max.x - b.min.x).toFixed(2)} × ${(b.max.z - b.min.z).toFixed(2)} m`);
}
async function piezasSinRehornear(raiz) {
  raiz.updateMatrixWorld(true);
  for (const k of CONFIG.quitar || []) {
    const caja = k.caja && new THREE.Box3(new THREE.Vector3(...k.caja[0]), new THREE.Vector3(...k.caja[1])), L = [], v = new THREE.Vector3(); let n = 0;
    raiz.traverse((o) => { if (o.isMesh && (!k.material || o.material?.name === k.material) && (!k.nombre || o.name.includes(k.nombre))) L.push(o); });
    for (const o of L) {
      const g = o.geometry, ix = g.index, pos = g.attributes.position;
      if (!caja || !ix) { n += (ix ? ix.count : pos.count) / 3; o.removeFromParent(); continue; }
      const q = [];
      for (let t = 0; t < ix.count; t += 3) { const i = [ix.getX(t), ix.getX(t + 1), ix.getX(t + 2)]; if (i.every((j) => caja.containsPoint(v.fromBufferAttribute(pos, j).applyMatrix4(o.matrixWorld))) !== !!k.fuera) n++; else q.push(...i); }
      if (!q.length) o.removeFromParent(); else if (q.length < ix.count) g.setIndex(q);
      if (k.rectangulo && q.length) rectanguloUnico(o);
    }
    console.info(`[quitar] ${k.material || ''} ${k.nombre || ''}: ${n} triángulos`);
  }
  for (const u of CONFIG.agregados || []) {
    try { const g = await cargarGLB(new URL(u, URL_BASE).href); raiz.add(g.scene); } catch (e) { console.warn(`[agregados] no se pudo cargar ${u}:`, e?.message || e); }
  }
}
// Parches al paño (14 dic 2026, Arquitecto DEC: «tiene que estar bien ese lambrín» y «los elementos bien soldados no se les ve la junta»):
// tapa un rebaje que dejó en un muro de Archicad una pieza que ya no está. escena.json → "parches": [{ material, caja, luz_y }]: cuadros en la
// cara x máxima de la caja que suben hasta luz_y. Cada uno sigue la textura y la luz horneada del triángulo del muro que cruza a esa altura,
// así que en su orilla de arriba valen lo mismo que el muro: no hay raya. Van 1 mm al frente para tapar el borde oscuro del rebaje.
function parcharMuros(raiz) {
  raiz.updateMatrixWorld(true);
  for (const k of CONFIG.parches || []) {
    const [a, b] = k.caja, X = b[0], L = k.luz_y, tr = [];
    raiz.traverse((o) => {
      if (!o.isMesh || o.material?.name !== k.material || !o.geometry.index) return;
      const ix = o.geometry.index, p = o.geometry.attributes.position;
      for (let t = 0; t < ix.count; t += 3) {
        const i = [0, 1, 2].map((j) => ix.getX(t + j)), P = i.map((j) => new THREE.Vector3().fromBufferAttribute(p, j).applyMatrix4(o.matrixWorld));
        if (P.some((v) => Math.abs(v.x - X) > 0.003)) continue;
        const zs = []; for (let e = 0; e < 3; e++) { const A = P[e], B = P[(e + 1) % 3]; if ((A.y - L) * (B.y - L) < 0) zs.push(A.z + (B.z - A.z) * (L - A.y) / (B.y - A.y)); }
        if (zs.length === 2 && Math.abs(zs[0] - zs[1]) > 0.005) tr.push({ o, i, P, z0: Math.min(...zs), z1: Math.max(...zs) });
      }
    });
    tr.sort((x, y) => x.z0 - y.z0);
    const cols = tr.filter((t) => t.z1 > a[2] && t.z0 < b[2]);
    if (!cols.length) { console.warn('[parche] sin cara vecina:', k.material); continue; }
    cols.forEach(({ o, i, P, z1 }, n) => {
      const za = n ? cols[n - 1].z1 : a[2], zb = n === cols.length - 1 ? Math.max(b[2], Math.min(z1, b[2])) : z1, atr = o.geometry.attributes;
      const D = (P[1].y - P[0].y) * (P[2].z - P[0].z) - (P[2].y - P[0].y) * (P[1].z - P[0].z);
      const afin = (at, y, z) => { const s = ((y - P[0].y) * (P[2].z - P[0].z) - (P[2].y - P[0].y) * (z - P[0].z)) / D, r = ((P[1].y - P[0].y) * (z - P[0].z) - (y - P[0].y) * (P[1].z - P[0].z)) / D;
        return [0, 1].map((c) => at.getComponent(i[0], c) * (1 - s - r) + at.getComponent(i[1], c) * s + at.getComponent(i[2], c) * r); };
      const V = [[a[1], zb], [a[1], za], [L, za], [L, zb]], g = new THREE.BufferGeometry(), inv = o.matrixWorld.clone().invert(), pos = [], nor = [], uv = [], uv1 = [];
      const normalEn = (y, z) => { const s = ((y - P[0].y) * (P[2].z - P[0].z) - (P[2].y - P[0].y) * (z - P[0].z)) / D, r = ((P[1].y - P[0].y) * (z - P[0].z) - (y - P[0].y) * (P[1].z - P[0].z)) / D;
        return [0, 1, 2].map((c) => atr.normal.getComponent(i[0], c) * (1 - s - r) + atr.normal.getComponent(i[1], c) * s + atr.normal.getComponent(i[2], c) * r); };
      for (const [y, z] of V) { pos.push(...new THREE.Vector3(X + 0.001, y, z).applyMatrix4(inv).toArray()); nor.push(...normalEn(L, z)); if (atr.uv) uv.push(...afin(atr.uv, y, z)); if (atr.uv1) uv1.push(...afin(atr.uv1, L, z)); }
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
      if (uv.length) g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2)); if (uv1.length) g.setAttribute('uv1', new THREE.Float32BufferAttribute(uv1, 2));
      g.setIndex([0, 1, 2, 0, 2, 3]);
      const m = new THREE.Mesh(g, o.material); m.name = `${o.name}_parche_${n}`; m.position.copy(o.position); m.quaternion.copy(o.quaternion); m.scale.copy(o.scale); m.userData = { ...o.userData }; o.parent.add(m);
      console.info(`[parche] ${k.material}: z ${za.toFixed(3)} a ${zb.toFixed(3)}`);
    });
  }
}
// Caras con otro acabado (14 dic 2026, Arquitecto DEC: «aplica los mosaicos verdes al interior de la alberca»). Hay piezas de Archicad con
// un solo material en dos caras que llevan acabados distintos. escena.json → "caras_material": [{ de, a, caja: [[x,y,z],[x,y,z]], normal: [x,y,z] }]
// pasa al material «a» solo los triángulos de «de» dentro de la caja (m) que miran hacia «normal». La luz horneada (UV1) no cambia.
function aplicarCarasMaterial(raiz) {
  for (const k of CONFIG.caras_material || []) {
    const caja = new THREE.Box3(new THREE.Vector3(...k.caja[0]), new THREE.Vector3(...k.caja[1])), N = k.normal ? new THREE.Vector3(...k.normal).normalize() : null;   // sin «normal»: todas las caras dentro de la caja
    const mallas = []; let hechos = 0;
    raiz.updateMatrixWorld(true);
    raiz.traverse((o) => { if (o.isMesh && !Array.isArray(o.material) && o.material?.name === k.de && o.geometry.index) mallas.push(o); });
    for (const o of mallas) {
      let dest = null, uvD = null; o.parent.traverse((x) => { if (!dest && x.isMesh && x.material?.name === k.a) { dest = x.material; uvD = x.geometry.attributes.uv; } });   // misma zona = mismo lightmap
      if (!dest && k.nuevo) { dest = o.material.clone(); dest.name = k.a; }   // «nuevo»: pieza con material propio para elegirla aparte
      if (!dest) continue;
      const idx = o.geometry.index, pos = o.geometry.attributes.position, p = [0, 1, 2].map(() => new THREE.Vector3()), n = new THREE.Vector3(), q = new THREE.Vector3(), si = [], no = [];
      for (let t = 0; t < idx.count; t += 3) {
        const i = [idx.getX(t), idx.getX(t + 1), idx.getX(t + 2)]; i.forEach((v, j) => p[j].fromBufferAttribute(pos, v).applyMatrix4(o.matrixWorld));
        n.subVectors(p[1], p[0]).cross(q.subVectors(p[2], p[0])).normalize();
        ((!N || n.dot(N) > 0.9) && p.every((v) => caja.containsPoint(v)) ? si : no).push(...i);
      }
      if (!si.length) continue;
      const geo = o.geometry.clone(); geo.setIndex(si); o.geometry.setIndex(no);
      const uv = new THREE.Float32BufferAttribute(new Float32Array(pos.count * 2), 2), ax = Math.abs(N?.x ?? 0), ay = Math.abs(N?.y ?? 0), az = Math.abs(N?.z ?? 0);   // UV en metros
      // si el material destino tampoco trae UV, se deja en cero: uvCajaMetros proyecta TODO el grupo junto (si no, el resto queda liso)
      let conUV = false; for (let i = 1; N && uvD && !conUV && i < uvD.count; i++) conUV = uvD.getX(i) !== uvD.getX(0) || uvD.getY(i) !== uvD.getY(0);
      if (conUV) for (const i of new Set(si)) { q.fromBufferAttribute(pos, i).applyMatrix4(o.matrixWorld); if (ay >= ax && ay >= az) uv.setXY(i, q.x, q.z); else if (ax >= az) uv.setXY(i, N.x > 0 ? -q.z : q.z, q.y); else uv.setXY(i, N.z > 0 ? q.x : -q.x, q.y); }
      geo.setAttribute('uv', uv);
      const m = new THREE.Mesh(geo, dest); m.name = `${o.name}_cara`; m.position.copy(o.position); m.quaternion.copy(o.quaternion); m.scale.copy(o.scale); m.userData = { ...o.userData };
      o.parent.add(m); hechos += si.length / 3;
    }
    console.info(`[caras] ${k.de} → ${k.a}: ${hechos} triángulos`);
  }
}
// Sin azul (15 dic 2026, Arquitecto DEC: «esos reflejos azules no deben de existir en la realidad»). escena.json → "sin_azul":
// { "mallas": regex, "excepto": regex del material }. El color FINAL del sólido (textura + reflejo del cielo + luz horneada) que sale más
// azul o verde que rojo pasa a gris cálido con la misma luminosidad. Va al final, así que vale también con lo guardado en el navegador.
const SIN_AZUL = new WeakSet();
function aplicarSinAzul(raiz) {
  const k = CONFIG.sin_azul; if (!k) return;
  const si = new RegExp(k.mallas, 'i'), no = new RegExp(k.excepto || '^$', 'i'); let n = 0;
  raiz.traverse((o) => {
    if (!o.isMesh || !si.test(o.name)) return;
    for (const m of [].concat(o.material)) {
      if (!m?.isMeshStandardMaterial || SIN_AZUL.has(m) || no.test(m.name)) continue;
      SIN_AZUL.add(m); n++;
      const prev = m.onBeforeCompile;
      m.onBeforeCompile = (sh, r) => {
        prev?.call(m, sh, r);
        sh.fragmentShader = sh.fragmentShader.replace('#include <opaque_fragment>', `{ float lA = dot( outgoingLight, vec3( 0.2126, 0.7152, 0.0722 ) ), wA = smoothstep( 0.88, 1.0, max( outgoingLight.b, outgoingLight.g * 0.96 ) / max( outgoingLight.r, 1e-5 ) );
          outgoingLight = mix( outgoingLight, lA * vec3( 1.034, 1.0, 0.91 ), wA ); }
          #include <opaque_fragment>`);
      };
      claveDEC(m, '|sinAzul'); m.needsUpdate = true;
    }
  });
  console.info(`[sin azul] ${n} materiales`);
}
// Metros por unidad de UV0, medidos en la geometría (promedio ponderado por área de |dP/du| y |dP/dv| en el mundo)
function metrosPorUV(g) {
  if (g.mpu !== undefined) return g.mpu;
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), e1 = new THREE.Vector3(), e2 = new THREE.Vector3(), du = new THREE.Vector3(), dv = new THREE.Vector3();
  let sU = 0, sV = 0, sA = 0, n = 0;
  for (const o of g.mallas) {
    const geo = o.geometry, pos = geo.attributes.position, uv = geo.attributes.uv; if (!pos || !uv) continue;
    const idx = geo.index, nt = (idx ? idx.count : pos.count) / 3, paso = Math.max(1, Math.floor(nt / 20000));   // muestra ≤ 20 mil triángulos
    o.updateWorldMatrix(true, false);
    for (let t = 0; t < nt; t += paso) {
      const i0 = idx ? idx.getX(3 * t) : 3 * t, i1 = idx ? idx.getX(3 * t + 1) : 3 * t + 1, i2 = idx ? idx.getX(3 * t + 2) : 3 * t + 2;
      a.fromBufferAttribute(pos, i0).applyMatrix4(o.matrixWorld); b.fromBufferAttribute(pos, i1).applyMatrix4(o.matrixWorld); c.fromBufferAttribute(pos, i2).applyMatrix4(o.matrixWorld);
      const u0 = uv.getX(i0), v0 = uv.getY(i0), u1 = uv.getX(i1) - u0, v1 = uv.getY(i1) - v0, u2 = uv.getX(i2) - u0, v2 = uv.getY(i2) - v0;
      const det = u1 * v2 - u2 * v1; if (Math.abs(det) < 1e-12) continue;
      e1.subVectors(b, a); e2.subVectors(c, a);
      const area = e1.clone().cross(e2).length() / 2; if (area < 1e-8) continue;
      du.copy(e1).multiplyScalar(v2).addScaledVector(e2, -v1).divideScalar(det);
      dv.copy(e2).multiplyScalar(u1).addScaledVector(e1, -u2).divideScalar(det);
      sU += du.length() * area; sV += dv.length() * area; sA += area; n++;
    }
  }
  g.mpu = n && sA > 1e-6 ? { u: sU / sA, v: sV / sA, triangulos: n } : null;
  logH('metros por UV', g.nombre, g.mpu);
  return g.mpu;
}
// 14 dic 2026 (Arquitecto DEC, muro de la chimenea «UV0 sin medida»): piezas de Archicad sin UV útil no respetaban la escala por pieza.
// Al ponerles una muestra se les da una proyección de caja en METROS (solo a los vértices de ese material; el lightmap usa UV1, no cambia).
function verticesDeGrupo(o, g) {
  const geo = o.geometry, idx = geo.index, mats = Array.isArray(o.material) ? o.material : [o.material], set = new Set();
  const rangos = geo.groups.length ? geo.groups.filter((r) => g.mats.has(mats[r.materialIndex ?? 0])) : (g.mats.has(mats[0]) ? [{ start: 0, count: idx ? idx.count : geo.attributes.position.count }] : []);
  for (const r of rangos) for (let i = r.start; i < r.start + r.count; i++) set.add(idx ? idx.getX(i) : i);
  return set;
}
function uvCajaMetros(g) {
  const p = new THREE.Vector3(), n = new THREE.Vector3(), nm = new THREE.Matrix3();
  for (const o of g.mallas) {
    const geo = o.geometry, pos = geo.attributes.position; if (!pos) continue;
    if (!geo.attributes.normal) geo.computeVertexNormals();
    const nor = geo.attributes.normal;
    if (!geo.userData.uvOrigDEC) geo.userData.uvOrigDEC = geo.attributes.uv ? geo.attributes.uv.array.slice() : new Float32Array(pos.count * 2);
    let uv = geo.attributes.uv;
    if (!uv) { uv = new THREE.Float32BufferAttribute(new Float32Array(pos.count * 2), 2); geo.setAttribute('uv', uv); }
    o.updateWorldMatrix(true, false); nm.getNormalMatrix(o.matrixWorld);
    const vs = verticesDeGrupo(o, g); (g.vertCaja ||= new Map()).set(o, vs);
    for (const i of vs) {
      p.fromBufferAttribute(pos, i).applyMatrix4(o.matrixWorld); n.fromBufferAttribute(nor, i).applyMatrix3(nm);
      const ax = Math.abs(n.x), ay = Math.abs(n.y), az = Math.abs(n.z);
      if (ay >= ax && ay >= az) uv.setXY(i, p.x, p.z);
      else if (ax >= az) uv.setXY(i, n.x > 0 ? -p.z : p.z, p.y);
      else uv.setXY(i, n.z > 0 ? p.x : -p.x, p.y);
    }
    uv.needsUpdate = true;
  }
  g.mpu = { u: 1, v: 1, triangulos: 0, caja: true };
}
function quitarUVCaja(g) {
  if (!g.vertCaja) return;
  for (const [o, vs] of g.vertCaja) { const geo = o.geometry, uv = geo.attributes.uv, or = geo.userData.uvOrigDEC; if (!uv || !or) continue; for (const i of vs) uv.setXY(i, or[2 * i], or[2 * i + 1]); uv.needsUpdate = true; }
  g.vertCaja = null; g.mpu = undefined;
}
const PROPS_MAT = ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'alphaMap', 'emissiveMap', 'lightMap', 'envMap', 'roughness', 'metalness', 'opacity',
  'transparent', 'depthWrite', 'side', 'envMapIntensity', 'emissiveIntensity', 'lightMapIntensity', 'premultipliedAlpha', 'transmission', 'ior', 'thickness', 'alphaTest'];
function fotoMat(g) {
  for (const m of g.mats) if (!g.orig.has(m)) {
    const f = {}; for (const k of PROPS_MAT) f[k] = m[k];
    f.color = m.color.clone(); f.emissive = m.emissive.clone(); f.normalScale = m.normalScale.clone(); f.vidrio = m.userData.vidrioDEC;
    g.orig.set(m, f);
  }
  for (const o of g.mallas) if (o.userData.renderOrderDEC === undefined) o.userData.renderOrderDEC = o.renderOrder;
}
function restaurarMat(g) {
  for (const [m, f] of g.orig) {
    for (const k of PROPS_MAT) if (m[k] !== undefined || f[k] !== undefined) m[k] = f[k];
    m.color.copy(f.color); m.emissive.copy(f.emissive); m.normalScale.copy(f.normalScale); m.userData.vidrioDEC = f.vidrio;
    m.needsUpdate = true;
  }
  for (const o of g.mallas) if (o.userData.renderOrderDEC !== undefined) o.renderOrder = o.userData.renderOrderDEC;
  for (const t of g.texs) t.dispose();
  g.texs = [];
  if (g.texId) { soltarTexturas(g.texId); g.texId = null; }
  if (g.tramaId) { soltarTexturas(g.tramaId); g.tramaId = null; }
}
// ---- texturas del catálogo (KTX2): se bajan al elegirlas, se comparten entre grupos y se liberan sin uso
function ktx2DEC() { return (cargarJuegoLM.ktx2 ||= new KTX2Loader().setTranscoderPath('https://cdn.jsdelivr.net/npm/three@0.170.0/examples/jsm/libs/basis/').detectSupport(renderer)); }
function carpetaMat() { return new URL(CONFIG.materiales_visor?.carpeta || 'materiales_cc0/', URL_BASE).href; }
// 14 dic 2026 (Arquitecto DEC: «en Cristales me borraste todos mis cristales, nada más está el del fuego»). La familia 04 de la
// Librería DEC solo trae el fuego; los vidrios vivían como botones de tinte. Se agregan como muestras de «04 · Cristal».
const VIDRIOS_DEC = [
  ['vidrio_claro_templado', 'Vidrio claro templado', null], ['vidrio_esmerilado', 'Vidrio esmerilado', null],
  ['vidrio_tintado_gris', 'Vidrio tintado gris', null], ['vidrio_claro_templado', 'Vidrio tintado verde', '#a8c8b6'],
  ['vidrio_claro_templado', 'Vidrio tintado bronce', '#a5835f'], ['vidrio_claro_templado', 'Vidrio tintado azul', '#9fb6c8'],
  ['espejo', 'Espejo (preset)', null]];
// 14 dic 2026 (Arquitecto DEC: «en las familias de agua debe haber agua de piscina, de jacuzzi, de lago, agua normal»; «agua de
// piscina con un poco de ondas»). Modo Agua: color, transparencia, reflejo del entorno y ondas animadas (mapa normal que se desliza).
// Ondas: waternormals.jpg de three.js (licencia MIT, uso libre) en materiales_dec/_agua/ondas_n.jpg.
const PRESETS_AGUA = {
  piscina: { nombre: 'Agua de piscina', color: '#5fc3c8', transp: 0.72, ondas: 0.55, escala: 1.6, vel: 0.022, rug: 0.03, reflejo: 1.0 },
  jacuzzi: { nombre: 'Agua de jacuzzi', color: '#86cfcd', transp: 0.6, ondas: 0.95, escala: 0.55, vel: 0.09, rug: 0.08, reflejo: 0.9 },
  lago: { nombre: 'Agua de lago', color: '#3e5848', transp: 0.25, ondas: 0.45, escala: 3.5, vel: 0.012, rug: 0.06, reflejo: 1.2 },
  normal: { nombre: 'Agua normal', color: '#cfe2e4', transp: 0.88, ondas: 0.12, escala: 1.2, vel: 0.008, rug: 0.02, reflejo: 0.8 },
};
function agregarAguasDEC(c) {
  c.familias ||= [];
  if (!c.familias.some((f) => f.id === 'agua')) { c.familias.push({ id: 'agua', num: 12, nombre: '12 · Agua' }); c.familias.sort((a, b) => (a.num ?? 99) - (b.num ?? 99)); }
  for (const [k, q] of Object.entries(PRESETS_AGUA)) {
    const id = `agua_dec_${k}`; if (c.materiales.some((m) => m.id === id)) continue;
    const cv = document.createElement('canvas'); cv.width = cv.height = 96; const x = cv.getContext('2d');
    const g = x.createLinearGradient(0, 0, 0, 96); g.addColorStop(0, '#e9f2f2'); g.addColorStop(0.35, q.color); g.addColorStop(1, '#23383c'); x.fillStyle = g; x.fillRect(0, 0, 96, 96);
    x.strokeStyle = 'rgba(240,248,248,0.55)'; x.lineWidth = 1.6;
    for (let y = 18; y < 96; y += 12) { x.beginPath(); for (let i = 0; i <= 96; i += 4) x.lineTo(i, y + Math.sin(i / (6 + q.escala * 3) + y) * (1 + q.ondas * 3)); x.stroke(); }
    c.materiales.push({ id, nombre: q.nombre, familia: 'agua', fuente: 'Aguas DEC', licencia: 'propia DEC (ondas three.js, MIT)', tam_m: [q.escala, q.escala], medida: 'preset', rug: q.rug, metal: 0,
      giro: 0, pieza: null, especial: { agua: k }, repeticion: 'mosaico', mapas: {}, mini: '', miniURL: cv.toDataURL('image/jpeg', 0.8) });
  }
}
let _ondasAgua = null;
function texturaOndas() {
  _ondasAgua ||= new Promise((ok) => new THREE.TextureLoader().load(carpetaMat() + '_agua/ondas_n.jpg', (t) => { t.wrapS = t.wrapT = THREE.RepeatWrapping; ok(t); }, undefined, () => { console.warn('[agua] sin ondas_n.jpg'); ok(null); }));
  return _ondasAgua;
}
const AGUAS = new Map();   // nombre del material → texturas de ondas que se deslizan cada cuadro
function animarAguas(dt) { for (const L of AGUAS.values()) for (const a of L) { a.t.offset.x += a.vel * dt; a.t.offset.y += a.vel * 0.62 * dt; } }
function agregarVidriosDEC(c) {
  const fam = (c.familias || []).find((f) => f.id === 'cristal'); if (!fam) return;
  VIDRIOS_DEC.forEach(([preset, nombre, color], i) => {
    const id = `vidrio_dec_${i}`; if (c.materiales.some((m) => m.id === id)) return;
    const col = color || PRESETS_CRISTAL[preset].color, cv = document.createElement('canvas'); cv.width = cv.height = 96; const x = cv.getContext('2d');
    const g = x.createLinearGradient(0, 0, 96, 96); g.addColorStop(0, col); g.addColorStop(0.55, '#3a4446'); g.addColorStop(1, col); x.fillStyle = g; x.fillRect(0, 0, 96, 96);
    x.globalAlpha = 0.35; x.fillStyle = '#eef3f2'; x.beginPath(); x.moveTo(10, 86); x.lineTo(40, 10); x.lineTo(52, 10); x.lineTo(22, 86); x.fill();
    c.materiales.push({ id, nombre, familia: 'cristal', fuente: 'Vidrios DEC', licencia: 'propia DEC', tam_m: [1, 1], medida: 'preset', rug: PRESETS_CRISTAL[preset].rug, metal: 0, giro: 0, pieza: null,
      especial: { preset, color: col }, repeticion: 'una', mapas: {}, mini: '', miniURL: cv.toDataURL('image/jpeg', 0.8) });
  });
}
async function cargarCatalogoMat() {
  if (MAT.cat) return MAT.cat;
  MAT.catProm ||= fetch(carpetaMat() + 'catalogo_cc0.json').then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); }).then((c) => {
    agregarVidriosDEC(c); agregarAguasDEC(c); MAT.cat = c; for (const m of c.materiales) MAT.porId.set(m.id, m);
    console.info(`[material] catálogo CC0: ${c.materiales.length} materiales`); return c;
  }).catch((e) => { MAT.catProm = null; console.warn('[material] sin catálogo', e.message); avisoH('No se encontró el catálogo de materiales (materiales_cc0/)', 4); return null; });
  return MAT.catProm;
}
function texturasDe(id) {
  let e = MAT.tex.get(id);
  if (!e) {
    const P = MAT.porId.get(id); if (!P) return Promise.resolve(null);
    const anis = Math.min(4, renderer.capabilities.getMaxAnisotropy());
    const cargar = (k) => new Promise((ok) => {
      if (!P.mapas?.[k]) { ok(null); return; }
      ktx2DEC().load(carpetaMat() + `${id}/${P.mapas[k]}`, (t) => {
        t.colorSpace = k === 'c' ? THREE.SRGBColorSpace : THREE.NoColorSpace;
        t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = anis; t.channel = 0; t.needsUpdate = true; ok(t);
      }, undefined, () => { console.warn('[material] no se pudo cargar', id, k); ok(null); });
    });
    e = { usos: 0, mapas: null };
    e.prom = Promise.all(['c', 'n', 'r', 'a'].map(cargar)).then(([c, n, r, a]) => (e.mapas = { c, n, r, a }));
    MAT.tex.set(id, e);
    logH('texturas', id, 'cargando');
  }
  e.usos++;
  return e.prom;
}
function soltarTexturas(id) {
  const e = MAT.tex.get(id); if (!e) return;
  if (--e.usos > 0) return;
  e.prom.then((m) => { if (e.usos > 0) return; for (const t of Object.values(m || {})) t?.dispose(); });
  MAT.tex.delete(id);
  logH('texturas liberadas', id);
}
function copiaTex(t, g, rep, ofs, giro) {
  if (!t) return null;
  const c = t.clone(); c.channel = 0; c.wrapS = c.wrapT = THREE.RepeatWrapping;
  c.repeat.set(rep.x, rep.y); c.offset.set(ofs.x, ofs.y); c.center.set(0.5, 0.5); c.rotation = giro; c.needsUpdate = true;
  g.texs.push(c); return c;
}
// ---- vidrio: alfa premultiplicado. El cuerpo se mezcla con lo de atrás según la transparencia y el reflejo del entorno (con su
// fresnel, que ya trae el BRDF de three) se SUMA sin apagarse: así un vidrio muy transparente sigue leyéndose como vidrio.
function claveDEC(m, extra) { const prev = m.customProgramCacheKey; m.customProgramCacheKey = function () { return prev.call(this) + extra; }; }
function parcheVidrio(m) {
  if (m.userData.parcheVidrioDEC) return;
  m.userData.parcheVidrioDEC = true; m.userData.uReflejoDEC = { value: 1 }; m.userData.uGrisRefDEC = { value: 0 };
  const prev = m.onBeforeCompile;
  m.onBeforeCompile = (sh, r) => {
    prev.call(m, sh, r);
    sh.uniforms.uReflejoDEC = m.userData.uReflejoDEC; sh.uniforms.uGrisRefDEC = m.userData.uGrisRefDEC;
    sh.fragmentShader = 'uniform float uReflejoDEC; uniform float uGrisRefDEC;' + String.fromCharCode(10) + sh.fragmentShader
      .replace('#include <lights_fragment_end>', '#if defined( USE_ENVMAP ) && defined( RE_IndirectSpecular )\n  radiance = mix( radiance, vec3( dot( radiance, vec3( 0.2126, 0.7152, 0.0722 ) ) ), uGrisRefDEC );\n#endif\n#include <lights_fragment_end>')
      .replace('#include <opaque_fragment>', `#ifdef PREMULTIPLIED_ALPHA
        gl_FragColor = vec4( ( outgoingLight - totalSpecular ) * diffuseColor.a + totalSpecular * uReflejoDEC, diffuseColor.a );
      #else
        #include <opaque_fragment>
      #endif`)
      .replace('#include <premultiplied_alpha_fragment>', '');
  };
  claveDEC(m, '|vidrioDEC');
  m.needsUpdate = true;
}
function relieveSiHace(m) {
  const il = CONFIG.iluminacion;
  if (m.lightMap && m.normalMap && !m.userData.relieveDEC && (il.relieve_lightmap ?? 0) > 0) {
    const vid = m.userData.parcheVidrioDEC;
    relieveLightmap(m, il.relieve_lightmap, il.tinte_lightmap);
    if (vid) claveDEC(m, '|vidrioDEC');   // relieveLightmap reescribe la clave del programa: se le vuelve a sumar la del vidrio
  }
}
// ---- Seamless (14 dic 2026, Arquitecto DEC: «en los ajustes de materiales falta el seamless»). Mismo método que el Material PBR
// Maker: cada zona toma otro pedazo de la textura y se funden entre sí, así no se ve el mosaico en muros y pisos grandes.
// 0 = mosaico normal; más alto = más mezcla. Afecta color, normal y rugosidad. Sin descarga extra.
const SEA_GLSL = `uniform float uSeaDEC;
float dHsDEC(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float dVNsDEC(vec2 p){ vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(dHsDEC(i), dHsDEC(i + vec2(1.0, 0.0)), f.x), mix(dHsDEC(i + vec2(0.0, 1.0)), dHsDEC(i + vec2(1.0, 1.0)), f.x), f.y); }
vec4 seaDEC(sampler2D t, vec2 uv){
  if (uSeaDEC < 0.005) return texture2D(t, uv);
  vec2 gx = dFdx(uv), gy = dFdy(uv);
  float l = (dVNsDEC(uv * 0.45) * 0.6 + dVNsDEC(uv * 1.3 + 7.1) * 0.4) * 8.0, ia = floor(l), f = fract(l);
  vec2 oA = fract(sin(vec2(3.0, 7.0) * ia) * 43.17) * uSeaDEC, oB = fract(sin(vec2(3.0, 7.0) * (ia + 1.0)) * 43.17) * uSeaDEC;
  return mix(textureGrad(t, uv + oA, gx, gy), textureGrad(t, uv + oB, gx, gy), smoothstep(0.25, 0.75, f));
}
`;
function parcheSeamless(m) {
  if (m.userData.uSeaDEC) return m.userData.uSeaDEC;
  const u = m.userData.uSeaDEC = { value: 0 };
  const prev = m.onBeforeCompile;
  m.onBeforeCompile = (sh, r) => {
    prev?.call(m, sh, r);
    sh.uniforms.uSeaDEC = u;
    sh.fragmentShader = SEA_GLSL + sh.fragmentShader
      .replace('#include <map_fragment>', THREE.ShaderChunk.map_fragment.replace('texture2D( map, vMapUv )', 'seaDEC( map, vMapUv )'))
      .replace('#include <roughnessmap_fragment>', THREE.ShaderChunk.roughnessmap_fragment.replace('texture2D( roughnessMap, vRoughnessMapUv )', 'seaDEC( roughnessMap, vRoughnessMapUv )'))
      .replace('#include <normal_fragment_maps>', THREE.ShaderChunk.normal_fragment_maps.replace('texture2D( normalMap, vNormalMapUv )', 'seaDEC( normalMap, vNormalMapUv )'));
  };
  claveDEC(m, '|seaDEC');
  m.needsUpdate = true;
  return u;
}
// ---- Saturación y especular (14 dic 2026, Arquitecto DEC: «en las puertas no hay un roughness y un specular» y «la barra de
// saturación por si no quiero tanto color»). Saturación: 1 = original, 0 = gris. Especular: multiplica el brillo de los reflejos
// (luz directa y entorno). Con lightmap el reflejo sale del entorno del cuarto (sondas) y solo se suma el especular.
function parcheAjustes(m) {
  if (m.userData.uAjDEC) return m.userData.uAjDEC;
  const u = m.userData.uAjDEC = { sat: { value: 1 }, esp: { value: 1 }, alt: { value: 0 } };
  const prev = m.onBeforeCompile;
  m.onBeforeCompile = (sh, r) => {
    prev?.call(m, sh, r);
    sh.uniforms.uSatDEC = u.sat; sh.uniforms.uEspDEC = u.esp; sh.uniforms.uAltDEC = u.alt;
    sh.fragmentShader = 'uniform float uSatDEC; uniform float uEspDEC; uniform float uAltDEC;\n' + sh.fragmentShader
      .replace('#include <color_fragment>', '#include <color_fragment>\n  { float lumH = dot( diffuseColor.rgb, vec3( 0.2126, 0.7152, 0.0722 ) ); diffuseColor.rgb *= mix( 1.0, 0.55 + 0.45 * smoothstep( 0.05, 0.6, lumH ), uAltDEC ); }\n  diffuseColor.rgb = mix( vec3( dot( diffuseColor.rgb, vec3( 0.2126, 0.7152, 0.0722 ) ) ), diffuseColor.rgb, uSatDEC );')
      .replace('#include <lights_fragment_end>', '#include <lights_fragment_end>\n  reflectedLight.directSpecular *= uEspDEC; reflectedLight.indirectSpecular *= uEspDEC;');
  };
  claveDEC(m, '|ajDEC');
  m.needsUpdate = true;
  return u;
}
// Definición en la GPU (14 dic 2026, Arquitecto DEC: «ya hace lags como de un minuto»): el filtro SVG de nitidez (feConvolveMatrix)
// sobre el lienzo se calcula en el procesador cada cuadro y congelaba la vista. Ahora la escena se pinta a una textura y un
// sombreador hace la máscara de enfoque (unsharp) antes del tone mapping: costo casi nulo.
const ILU_VIVO = { definicion: 0 };
const DEF = { rt: null, esc: null, cam: null, mat: null };
function renderDefinicion() {
  const tam = renderer.getDrawingBufferSize(new THREE.Vector2());
  if (!DEF.rt) {
    DEF.rt = new THREE.WebGLRenderTarget(tam.x, tam.y, { type: THREE.HalfFloatType, samples: 4 });
    DEF.mat = new THREE.ShaderMaterial({
      uniforms: { tDiffuse: { value: DEF.rt.texture }, uPaso: { value: new THREE.Vector2() }, uK: { value: 0 } },
      vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: `uniform sampler2D tDiffuse; uniform vec2 uPaso; uniform float uK; varying vec2 vUv;
        void main(){ vec4 c = texture2D(tDiffuse, vUv);
          vec3 v = texture2D(tDiffuse, vUv + vec2(uPaso.x, 0.)).rgb + texture2D(tDiffuse, vUv - vec2(uPaso.x, 0.)).rgb
                 + texture2D(tDiffuse, vUv + vec2(0., uPaso.y)).rgb + texture2D(tDiffuse, vUv - vec2(0., uPaso.y)).rgb;
          gl_FragColor = vec4(max(c.rgb + (c.rgb - v * 0.25) * uK, 0.0), 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
      depthTest: false, depthWrite: false });
    DEF.mat.toneMapped = true;
    DEF.esc = new THREE.Scene(); DEF.esc.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), DEF.mat)); DEF.cam = new THREE.Camera();
  }
  if (DEF.rt.width !== tam.x || DEF.rt.height !== tam.y) DEF.rt.setSize(tam.x, tam.y);
  DEF.mat.uniforms.uPaso.value.set(1 / tam.x, 1 / tam.y); DEF.mat.uniforms.uK.value = ILU_VIVO.definicion * 2.4;
  PIVOTE_U.value = 0.171 / Math.max(renderer.toneMappingExposure, 0.01);   // 0.45 de pantalla llevado a luz lineal
  renderer.setRenderTarget(DEF.rt); renderer.render(escena, camara); PIVOTE_U.value = 0.45;
  renderer.setRenderTarget(null); renderer.render(DEF.esc, DEF.cam);
}
function sondaDe(g) {   // reflejo del cuarto de la primera malla del grupo (sondas por zona)
  for (const o of g.mallas) for (let q = o; q; q = q.parent) { const z = /^LUZ_(.+?)(_\d+)?$/.exec(q.name || ''); if (z && SONDAS.porZona.get(z[1])) return SONDAS.porZona.get(z[1]); }
  // 14 dic 2026 (jeringa en el piso del vestíbulo salía BLANCO): la zona «resto» no tiene sonda y caía al entorno general, que va
  // calibrado para exposición 1 y con la exposición del horneado (≈ 4.6) se quema. Ahora toma la sonda del cuarto más cercano.
  const o = [...g.mallas][0]; if (o && SONDAS.centros?.size) {
    const c = new THREE.Box3().setFromObject(o).getCenter(new THREE.Vector3()); let mejor = null, dm = Infinity;
    for (const [zn, p] of SONDAS.centros) { const d = p.distanceToSquared(c); if (d < dm) { dm = d; mejor = zn; } }
    if (mejor) return SONDAS.porZona.get(mejor);
  }
  return texEntorno;
}
const hexA = (h) => new THREE.Color(h || '#ffffff');
function colorTinte(c) {   // tono −1 (frío) … +1 (cálido) y brillo
  const t = c.tono || 0, k = c.brillo ?? 1;
  const base = t >= 0 ? new THREE.Color(1, 0.93, 0.82) : new THREE.Color(0.86, 0.94, 1);
  return new THREE.Color(1, 1, 1).lerp(base, Math.abs(t)).multiplyScalar(k);
}
// Aplica el cambio de un grupo (asíncrono: puede bajar texturas). Siempre parte del original.
async function aplicarCambioMat(nombre) {
  const g = gruposMat().get(nombre); if (!g) return false;
  const c = MAT.cambios[nombre];
  const tok = ++g.token;
  fotoMat(g);
  let mapas = null, trama = null;
  if (c?.id && c.modo !== 'cristal') { mapas = await texturasDe(c.id); }
  const fotoT = c?.foto ? await texturaFoto(c.foto) : null;
  const ondas = c?.modo === 'agua' ? await texturaOndas() : null;
  if (c?.modo === 'tela' && c.tela?.trama) { trama = await texturasDe(TRAMA_ID); }
  if (tok !== g.token) { if (c?.id && c.modo !== 'cristal') soltarTexturas(c.id); if (trama) soltarTexturas(TRAMA_ID); return false; }   // llegó otro cambio
  restaurarMat(g); quitarUVCaja(g); AGUAS.delete(nombre);
  // 14 dic 2026 (Arquitecto DEC: «la cubierta circular de la mesa lateral, sus mapeos de textura son puros triángulos; debería ser
  // un solo cuadro»): «Mapeo plano» fuerza la proyección en metros aunque la pieza traiga UV propias (trianguladas o en abanico)
  if (c?.uvCaja || ((mapas || fotoT || ondas) && !metrosPorUV(g))) uvCajaMetros(g);
  for (const m of g.mats) { if (m.userData.uSeaDEC) m.userData.uSeaDEC.value = RE_MURO_LISO.test(nombre) ? 1 : 0; if (m.userData.uAjDEC) { m.userData.uAjDEC.sat.value = 1; m.userData.uAjDEC.esp.value = 1; m.userData.uAjDEC.alt.value = 0; } }
  if (!c) { logH('material original', nombre); return true; }
  if (c.id && c.modo !== 'cristal') g.texId = c.id;
  if (trama) g.tramaId = TRAMA_ID;
  const il = CONFIG.iluminacion, mpu = metrosPorUV(g);
  const P = c.id ? MAT.porId.get(c.id) : null;
  const tamU = c.tamU || P?.tam_m?.[0] || 1, tamV = c.tamV || P?.tam_m?.[1] || tamU;
  const rep = new THREE.Vector2(mpu ? mpu.u / tamU : 1 / tamU, mpu ? mpu.v / tamV : 1 / tamV);
  const ofs = new THREE.Vector2(c.offU || 0, c.offV || 0), giro = THREE.MathUtils.degToRad(c.giro || 0);
  const tC = mapas && copiaTex(mapas.c, g, rep, ofs, giro), tN = mapas && copiaTex(mapas.n, g, rep, ofs, giro), tR = mapas && copiaTex(mapas.r, g, rep, ofs, giro);
  let tA = null;
  if (trama?.a) { const ts = c.tela.escala || 0.27; tA = copiaTex(trama.a, g, new THREE.Vector2(mpu ? mpu.u / ts : 1 / ts, mpu ? mpu.v / ts : 1 / ts), new THREE.Vector2(), giro); }
  for (const m of g.mats) {
    const f = g.orig.get(m);
    if (c.modo === 'agua') {
      const k = { ...PRESETS_AGUA.piscina, ...(c.agua || {}) };
      parcheVidrio(m);
      m.lightMap = null; m.map = null; m.alphaMap = null; m.roughnessMap = null; m.metalnessMap = null; m.emissiveMap = null;
      m.color.copy(hexA(k.color)); m.roughness = k.rug; m.metalness = 0;
      // ×3 sobre el vidrio: sin ese reflejo las ondas no se leen (prueba en la alberca, 14 dic)
      m.envMap = texEntorno; m.envMapIntensity = 3 * (CONFIG.materiales_visor?.vidrio_entorno ?? 0.45) / (il.exposicion || 1);
      if (SONDAS.agua) { m.envMap = SONDAS.agua; m.envMapIntensity = SONDAS.aguaK; }
      m.userData.uGrisRefDEC.value = SONDAS.agua ? 0.8 : 0;   // el cielo se refleja casi sin teñir: el color lo da el agua (turquesa), no el azul del cielo
      m.userData.uReflejoDEC.value = k.reflejo; m.userData.vidrioDEC = true;
      if (m.isMeshPhysicalMaterial) m.transmission = 0;
      if (ondas) {
        const t = ondas.clone(); t.wrapS = t.wrapT = THREE.RepeatWrapping;
        const e = Math.max(0.05, k.escala); t.repeat.set(mpu ? mpu.u / e : 1 / e, mpu ? mpu.v / e : 1 / e); t.needsUpdate = true;
        m.normalMap = t; m.normalScale.set(k.ondas, k.ondas);
        const L = AGUAS.get(nombre) || []; L.push({ t, vel: k.vel }); AGUAS.set(nombre, L);
      } else m.normalMap = null;
      const op = THREE.MathUtils.clamp(1 - k.transp, 0.05, 1);
      m.opacity = op; m.transparent = op < 0.999; m.premultipliedAlpha = false; m.depthWrite = !m.transparent; m.side = THREE.DoubleSide;
    } else if (c.modo === 'cristal') {
      const k = c.cristal || PRESETS_CRISTAL.vidrio_claro_templado;
      parcheVidrio(m);
      m.lightMap = null;                  // el vidrio no multiplica el lightmap como un sólido (si no, sale gris opaco)
      m.map = null; m.alphaMap = null; m.roughnessMap = null; m.metalnessMap = null;
      m.color.copy(hexA(k.color)); m.roughness = k.rug ?? 0.03; m.metalness = k.espejo ? 1 : 0;
      // el entorno (RoomEnvironment) va calibrado para exposición 1; con la exposición alta de los recorridos horneados (≈ 4.6) el vidrio
      // salía BLANCO opaco: se compensa dividiendo entre la exposición (13 dic 2026, vitrina de la cocina del piloto)
      m.envMap = texEntorno; m.envMapIntensity = (CONFIG.materiales_visor?.vidrio_entorno ?? 0.45) / (il.exposicion || 1);
      m.userData.uReflejoDEC.value = k.reflejo ?? 0.9;
      m.side = k.doble === false ? THREE.FrontSide : THREE.DoubleSide;
      m.userData.vidrioDEC = true;
      const trans = k.transmision && !ES_VISOR_VR && m.isMeshPhysicalMaterial && !k.espejo;
      if (trans) {   // calidad PC: transmisión real (una pasada extra; nunca en el Quest)
        m.premultipliedAlpha = false; m.transparent = false; m.depthWrite = true; m.opacity = 1;
        m.transmission = k.transp; m.ior = 1.5; m.thickness = 0.008;
      } else {
        if (m.isMeshPhysicalMaterial) m.transmission = 0;
        const op = k.espejo ? 1 : THREE.MathUtils.clamp(1 - k.transp, 0.02, 1);
        m.opacity = op; m.transparent = op < 0.999; m.premultipliedAlpha = m.transparent; m.depthWrite = !m.transparent;
      }
    } else {
      // pbr o tela: el lightmap, su intensidad y el relieve se conservan; cambian albedo, normal, rugosidad y metal
      const fuenteG = c.copiaDe && c.copiaDe !== nombre && !c.id && !c.foto ? gruposMat().get(c.copiaDe) : null;
      if (fuenteG) { fotoMat(fuenteG); const f2 = fuenteG.orig.get([...fuenteG.mats][0]);
        if (f2) { m.map = f2.map; m.normalMap = f2.normalMap; m.roughnessMap = f2.roughnessMap; m.metalnessMap = f2.metalnessMap; m.color.copy(f2.color);
          if (c.rug == null) m.roughness = f2.roughness; if (c.met == null) m.metalness = f2.metalness; if (f2.normalScale) m.normalScale.copy(f2.normalScale); } }
      // Escala / giro / desplazamiento sobre la textura ORIGINAL (propia o absorbida con el gotero), 14 dic 2026: antes solo
      // escalaba las texturas del catálogo y la foto. Aquí la escala es relativa: 1 = como venía; 0.5 = piezas de la mitad.
      if (!mapas && !fotoT && (c.tamU || c.tamV || c.offU || c.offV || c.giro)) {
        const fuente = fuenteG ? fuenteG.orig.get([...fuenteG.mats][0]) : f;
        const su = c.tamU || 1, sv = c.tamV || su;
        for (const k of ['map', 'normalMap', 'roughnessMap', 'metalnessMap']) {
          const t0 = fuente?.[k]; if (!t0) continue;
          const t = t0.clone(); t.wrapS = t.wrapT = THREE.RepeatWrapping;
          t.repeat.set(t0.repeat.x / su, t0.repeat.y / sv); t.offset.set(t0.offset.x + (c.offU || 0), t0.offset.y + (c.offV || 0));
          t.center.set(0.5, 0.5); t.rotation = t0.rotation + giro; t.needsUpdate = true; m[k] = t;
        }
      }
      const unica = fotoT && fotoUnica(nombre, c);
      const tF = fotoT && (unica ? copiaTex(fotoT, g, new THREE.Vector2(1, 1), new THREE.Vector2(), 0) : copiaTex(fotoT, g, rep, ofs, giro));
      if (tF && unica) { tF.wrapS = tF.wrapT = THREE.ClampToEdgeWrapping; tF.needsUpdate = true; }
      if (tF && (m.userData.pantallaDEC || m.emissiveMap)) m.emissiveMap = tF;   // pantalla: la imagen nueva también es la que brilla
      if (tF) { m.map = tF; if (!P) { m.color.set(1, 1, 1); } } else if (tC) m.map = tC; else if (P && !P.mapas?.c) m.map = null;
      if (tN) { m.normalMap = tN; const s = c.normal ?? 1; m.normalScale.set(s, f.normalMap ? Math.sign(f.normalScale.y || 1) * s : s); }
      else if (P) m.normalMap = null;
      else if (m.normalMap) m.normalScale.copy(f.normalScale).multiplyScalar(c.normal ?? 1);
      if (tR) m.roughnessMap = tR; else if (P) m.roughnessMap = null;
      if (P) m.metalnessMap = null;
      // hueco calado (woven abiertos, rejilla de Viena…): el mapa alfa del material recorta sin transparencia (alphaTest, barato en el Quest)
      const tCal = mapas?.a && c.modo !== 'tela' ? copiaTex(mapas.a, g, rep, ofs, giro) : null;
      if (tCal && P?.emi > 0) {   // calcomanía que brilla (fuego): alfa suave con mezcla, no recorte duro
        m.alphaMap = tCal; m.alphaTest = 0.02; m.transparent = true; m.depthWrite = false; m.premultipliedAlpha = false; m.side = THREE.DoubleSide;
        m.opacity = 1;   // la opacidad la da el mapa alfa (si el material original era un visillo semitransparente, salía como fantasma)
      } else if (tCal) { m.alphaMap = tCal; m.alphaTest = 0.5; m.transparent = false; m.depthWrite = true; m.side = THREE.DoubleSide; }
      else if (P && c.modo !== 'tela') { m.alphaMap = null; m.alphaTest = f.alphaTest; }
      const f2c = fuenteG && fuenteG.orig.get([...fuenteG.mats][0]);
      const col = P?.color ? hexA(P.color) : (P || fotoT ? new THREE.Color(1, 1, 1) : (f2c ? f2c.color.clone() : f.color.clone()));
      if (c.modo === 'tela' && c.tela?.color) col.copy(hexA(c.tela.color));
      m.color.copy(col.multiply(colorTinte(c)));
      m.roughness = c.rug ?? P?.rug ?? (f2c ? f2c.roughness : f.roughness);
      if (f2c && c.met == null && !P) m.metalness = f2c.metalness;
      if (P) {
        const metal = P.metal || 0;
        if (m.lightMap) {
          const tope = il.metal_max_con_lightmap ?? 1;
          m.metalness = Math.min(metal, tope);
          if (metal > tope) { m.envMap = texEntorno; m.envMapIntensity = il.reflejos_metal_con_lightmap ?? 0; }
        } else m.metalness = metal;
      }
      if (c.modo === 'tela') {
        const t = c.tela || PRESETS_TELA.tul_transparente;
        m.side = THREE.DoubleSide;
        m.alphaMap = tA || null;
        m.opacity = THREE.MathUtils.clamp(1 - (t.transp || 0), 0.03, 1);
        m.transparent = m.opacity < 0.999 || !!tA; m.depthWrite = !m.transparent; m.premultipliedAlpha = false;
        // paso de luz barato (sin pasadas extra): la tela se ilumina por detrás con un emisivo tenue de su propio color y trama
        const luz = t.luz || 0;
        m.emissive.copy(m.color).multiplyScalar(luz * (CONFIG.materiales_visor?.paso_luz_k ?? 0.06)); m.emissiveMap = luz > 0 ? m.map : null; m.emissiveIntensity = 1;
      }
      if (P?.emi > 0 && c.modo !== 'tela') {
        // emisión (14 dic 2026, fuego de la familia 04): brilla con su propio color (mapa c) sin depender de la luz ni del lightmap;
        // se divide entre la exposición para que en los recorridos horneados (exposición ≈ 4.6) no salga quemado en blanco
        m.emissive.setRGB(1, 1, 1); m.emissiveMap = m.map;
        m.emissiveIntensity = P.emi * (CONFIG.materiales_visor?.emi_k ?? 1.5) / (il.exposicion || 1);
      }
      relieveSiHace(m);
      if (m.lightMap && (c.rug != null || c.esp != null)) {   // que la rugosidad y el especular se vean sobre la luz horneada
        m.envMap = sondaDe(g); m.envMapIntensity = 0.7 * (c.esp ?? 1); soloEspecular(m);
      }
    }
    // ---- herramientas comunes a TODO material, sin importar su nombre o tipo (14 dic 2026, Arquitecto DEC): seamless, saturación,
    // especular, filtro de color y emisión. El vidrio, la tela, el fuego y las pantallas también las reciben.
    { const sea = c.sea ?? (RE_MURO_LISO.test(nombre) ? 1 : 0); if (sea > 0.005 || m.userData.uSeaDEC) parcheSeamless(m).value = sea; }
    if ((c.sat ?? 1) !== 1 || (c.esp ?? 1) !== 1 || (c.alt || 0) > 0) { const u = parcheAjustes(m); u.sat.value = c.sat ?? 1; u.esp.value = c.esp ?? 1; u.alt.value = c.alt || 0; }
    if ((c.alt || 0) > 0 && m.normalMap) m.normalScale.multiplyScalar(1 + c.alt * 1.5);   // la altura también refuerza el relieve del normal
    if (c.filtro && c.filtro.toLowerCase() !== '#ffffff') m.color.multiply(hexA(c.filtro));
    if (c.rug != null && c.modo === 'cristal') m.roughness = c.rug;
    if (c.met != null) {   // metalicidad para cualquier material; sobre luz horneada el metal se ve por su reflejo del cuarto
      m.metalness = c.met;
      if (m.lightMap && c.met > 0.05) { m.envMap = sondaDe(g); m.envMapIntensity = 0.9 * (c.esp ?? 1); soloEspecular(m); }
    }
    if (c.opac != null) {   // opacidad / transparencia para cualquier material (14 dic 2026)
      const op = THREE.MathUtils.clamp(c.opac, 0.02, 1);
      m.opacity = op; m.transparent = op < 0.999 || m.transparent && c.modo === 'tela'; m.depthWrite = !m.transparent; if (m.transparent) m.side = THREE.DoubleSide;
      if (m.transparent) for (const o of g.mallas) o.renderOrder = Math.max(o.renderOrder, 2);
    }
    // tela calada y translúcida (14 dic 2026, Arquitecto DEC: «me quitaste las cortinas, no las veo»): el recorte alphaTest 0.5 compara
    // opacidad × trama, así que con opacidad < 50 % borraba TODA la tela. Translúcida = mezcla suave con su trama, no recorte
    if (m.alphaMap && m.alphaTest === 0.5 && m.opacity < 0.999) { m.alphaTest = 0.02; m.transparent = true; m.depthWrite = false; m.premultipliedAlpha = false; for (const o of g.mallas) o.renderOrder = Math.max(o.renderOrder, 2); }
    if (c.emi != null) {
      m.emissive.copy(hexA(c.emiColor || '#ffffff')); m.emissiveMap = m.map || null;
      m.emissiveIntensity = c.emi / (il.exposicion || 1);
    }
    m.needsUpdate = true;
  }
  const orden = (c.modo === 'cristal' || c.modo === 'agua') ? 3 : (c.modo === 'tela' || P?.emi > 0) ? 2 : null;
  if (orden !== null) for (const o of g.mallas) o.renderOrder = Math.max(o.userData.renderOrderDEC || 0, orden);   // después de los opacos
  logH('material aplicado', nombre, c.modo, c.id || '', mpu ? `mpu ${mpu.u.toFixed(3)} × ${mpu.v.toFixed(3)}` : 'sin UV medible');
  return true;
}
function reaplicarCambiosMat() { for (const n of Object.keys(MAT.cambios)) aplicarCambioMat(n); }
function cuentaConTextura(excepto) { return Object.entries(MAT.cambios).filter(([n, c]) => n !== excepto && c?.id && c.modo !== 'cristal').length; }
function guardarCambiosMat() { guardarLS(LS('materiales'), MAT.locales); }
// Pone (o mezcla) el cambio de un material; guarda en este aparato
// Foto propia como color del material: se reduce a 1024 px (JPEG) para que quepa en el guardado del navegador y en la exportación
async function subirFotoMat(nombre, archivo) {
  const url = URL.createObjectURL(archivo);
  const im = await new Promise((ok, mal) => { const i = new Image(); i.onload = () => ok(i); i.onerror = mal; i.src = url; });
  const k = Math.min(1, 1024 / Math.max(im.width, im.height)), cv = document.createElement('canvas');
  cv.width = Math.round(im.width * k); cv.height = Math.round(im.height * k); cv.getContext('2d').drawImage(im, 0, 0, cv.width, cv.height);
  URL.revokeObjectURL(url);
  const foto = cv.toDataURL('image/jpeg', 0.88);
  const ok = await ponerCambioMat(nombre, { modo: 'pbr', foto, fotoNombre: archivo.name, id: null, tamU: MAT.cambios[nombre]?.tamU ?? 1, tamV: MAT.cambios[nombre]?.tamV ?? 1 });
  if (ok) avisoH(`Foto aplicada a ${nombreLegible(nombre)} · ajusta la escala y el seamless en «Ajustar»`, 4);
}
// cuadros, arte y pantallas: la foto ocupa la superficie una sola vez (sus UV originales), no se repite como mosaico
const fotoUnica = (n, c) => c.fotoUnica ?? /pantalla|tv_imagen|arte|cuadro|lienzo|poster|imagen/i.test(n || '');
const _fotosTex = new Map();
function texturaFoto(dataURL) {
  if (_fotosTex.has(dataURL)) return _fotosTex.get(dataURL);
  const p = new Promise((ok) => new THREE.TextureLoader().load(dataURL, (t) => { t.colorSpace = THREE.SRGBColorSpace; t.flipY = false; ok(t); }, undefined, () => ok(null)));
  _fotosTex.set(dataURL, p); return p;
}
async function ponerCambioMat(nombre, parcial, { guardar = true } = {}) {
  if (!nombre) { avisoH('Primero apunta a una superficie para leer su material', 3); return false; }
  const prev = MAT.cambios[nombre];
  const c = { ...(prev || {}), ...parcial, fecha: new Date().toISOString() };
  if (c.id && c.modo !== 'cristal' && !(prev?.id && prev.modo !== 'cristal') && cuentaConTextura(nombre) >= MAX_MAT) {
    avisoH(`Máximo ${MAX_MAT} materiales con textura a la vez (memoria del Quest). Regresa uno al original primero.`, 5); return false;
  }
  MAT.cambios[nombre] = c;
  if (guardar) { MAT.locales[nombre] = c; guardarCambiosMat(); }
  if (!MAT.avisoLuz) { MAT.avisoLuz = true; avisoH('La luz horneada no cambia; el rebote será el del material anterior hasta hornear el cambio aprobado', 6); }
  await aplicarCambioMat(nombre);
  if (c.modo === 'cristal' && !parcial.hermanaDe) await cristalEnTodasLasCaras(nombre, c, guardar);
  pintarMatHTML(); dibujarVentanaMat(true);
  return true;
}
// Regla del Arquitecto DEC (14 dic 2026): «lo que sea cristal es para todas sus caras». Una pieza de cristal llega del modelo partida
// en varios materiales (frente, cara de atrás, cantos); si solo el frente es cristal, a través se ve la cara opaca de atrás. Se buscan
// las caras HERMANAS: materiales cuyas mallas son láminas delgadas (≤ 3 cm), paralelas al cristal, a ≤ 60 cm detrás o delante, que
// cubren ≥ 70 % de su huella y no son mucho mayores (≤ 1.45×; un muro o el fondo largo de un mueble no entra). Llevan el mismo cristal.
function cajasMallas(g) {
  const r = [];
  for (const o of g.mallas) { if (!o.geometry) continue; o.geometry.computeBoundingBox?.(); if (!o.geometry.boundingBox) continue; r.push(o.geometry.boundingBox.clone().applyMatrix4(o.matrixWorld)); }
  return r;
}
async function cristalEnTodasLasCaras(nombre, c, guardar) {
  const grupos = gruposMat(), g = grupos.get(nombre); if (!g) return;
  const vidrios = cajasMallas(g).map((b) => ({ b, s: b.getSize(new THREE.Vector3()).toArray() })).filter((x) => Math.min(...x.s) <= 0.05);   // solo hojas, puertas, paneles
  if (!vidrios.length) return;
  const hermanas = [];
  for (const [n, h] of grupos) {
    if (n === nombre) continue;
    const ch = MAT.cambios[n]; if (ch?.modo === 'cristal' && !ch.hermanaDe) continue;   // ya es cristal suyo
    let es = false;
    for (const H of cajasMallas(h)) {
      const l = H.min.toArray(), m = H.max.toArray(), s = H.getSize(new THREE.Vector3()).toArray();
      for (const ax of [0, 1, 2]) {
        if (s[ax] > 0.03) continue;
        const [u, v] = [0, 1, 2].filter((i) => i !== ax), cm = (l[ax] + m[ax]) / 2;
        // los vidrios paralelos, a ≤ 60 cm, que se enciman con esta lámina: su huella junta
        const cerca = vidrios.filter(({ b, s: sv }) => sv[ax] <= 0.05 && Math.abs((b.min.getComponent(ax) + b.max.getComponent(ax)) / 2 - cm) <= 0.6 &&
          Math.min(m[u], b.max.getComponent(u)) > Math.max(l[u], b.min.getComponent(u)) && Math.min(m[v], b.max.getComponent(v)) > Math.max(l[v], b.min.getComponent(v)));
        if (!cerca.length) continue;
        const U = new THREE.Box3(); for (const x of cerca) U.union(x.b);
        const lo = U.min.toArray(), hi = U.max.toArray(), area = (hi[u] - lo[u]) * (hi[v] - lo[v]); if (area < 0.01) continue;
        const iu = Math.max(0, Math.min(m[u], hi[u]) - Math.max(l[u], lo[u])), iv = Math.max(0, Math.min(m[v], hi[v]) - Math.max(l[v], lo[v]));
        if (iu * iv >= 0.7 * area && s[u] * s[v] <= 1.45 * area) { es = true; break; }
      }
      if (es) break;
    }
    if (es) hermanas.push(n);
  }
  for (const n of hermanas) await ponerCambioMat(n, { modo: 'cristal', cristal: { ...(c.cristal || {}) }, opac: c.opac, filtro: c.filtro, rug: c.rug, id: null, hermanaDe: nombre }, { guardar });
  if (hermanas.length) avisoH(`Cristal en todas las caras: también ${hermanas.map(nombreLegible).join(', ')}`, 5);
}
function regresarMaterial(nombre) {
  if (!nombre) { avisoH('Elige primero un material', 2); return; }
  delete MAT.locales[nombre]; guardarCambiosMat();
  if (MAT.defectos[nombre]) MAT.cambios[nombre] = MAT.defectos[nombre]; else delete MAT.cambios[nombre];
  aplicarCambioMat(nombre);
  avisoH(`${nombreLegible(nombre)}: original${MAT.defectos[nombre] ? ' del proyecto (escena.json)' : ''}`, 3);
  pintarMatHTML(); dibujarVentanaMat(true);
}
function regresarTodoMaterial() {
  const n = Object.keys(MAT.locales).length;
  MAT.locales = {}; guardarCambiosMat();
  for (const k of Object.keys(MAT.cambios)) { if (MAT.defectos[k]) MAT.cambios[k] = MAT.defectos[k]; else delete MAT.cambios[k]; aplicarCambioMat(k); }
  avisoH(`Todos los materiales al original (${n} cambios quitados)`, 3);
  pintarMatHTML(); dibujarVentanaMat(true);
}
// ---- Gotero y jeringa (14 dic 2026, Arquitecto DEC): «absorber un material que ya está bien configurado con un gotero y luego
// inyectarlo con una jeringa a otro material». El gotero copia TODO el ajuste del material elegido (su textura original o la de la
// librería, foto, escala, giro, seamless, color, rugosidad, especular, metal, emisión, opacidad, altura…). Con la jeringa activa,
// cada superficie que toques recibe ese material, hasta apagarla. Cada inyección queda guardada como cualquier cambio.
// 14 dic 2026 (Arquitecto DEC: «cuando presione el gotero, que salga en mi mouse la herramienta de gotero… ya que absorba, que se
// borre y se apague; luego la jeringa con su icono y cuando lo inyecte que vuelva a desaparecer»). Cada herramienta es de un solo uso.
const CURSOR_SVG = (cuerpo) => `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' width='32' height='32' viewBox='0 0 32 32'>${cuerpo}</svg>`)}") 2 30, crosshair`;
const CURSOR_GOTERO = CURSOR_SVG(`<g stroke='#2a2a2a' stroke-width='1.6' stroke-linejoin='round'><path d='M21 4l7 7-3 3-7-7z' fill='#e8730c'/><path d='M18 7l7 7-12 12-4 1-4 3-1-1 3-4 1-4z' fill='#f4f1ea'/></g><path d='M7 24l9-9' stroke='#e8730c' stroke-width='2.4'/>`);
const CURSOR_JERINGA = CURSOR_SVG(`<g stroke='#2a2a2a' stroke-width='1.6' stroke-linejoin='round'><path d='M2 30l6-6' stroke-width='1.4'/><path d='M8 24l3-3 0 0 2 2-3 3z' fill='#cfcfcf'/><path d='M11 21l11-11 4 4-11 11z' fill='#f4f1ea'/><path d='M20 8l6 6M24 6l2-2 2 2-2 2M25 7l-2 2' fill='none'/></g><path d='M13 21l8-8' stroke='#e8730c' stroke-width='2.6'/>`);
const CURSOR_GOMA = CURSOR_SVG(`<g stroke='#2a2a2a' stroke-width='1.6' stroke-linejoin='round'><path d='M4 22l12-12 10 10-8 8H10z' fill='#f4f1ea'/><path d='M4 22l6-6 10 10-2 2H10z' fill='#e8730c'/></g><path d='M10 28h16' stroke='#2a2a2a' stroke-width='1.4'/>`);
function cursorHerrMat() {
  const cv = renderer.domElement; if (MANCHAS?.activo) return;
  cv.style.cursor = MAT.chupar ? CURSOR_GOTERO : MAT.jeringa ? CURSOR_JERINGA : MANCHAS.goma ? CURSOR_GOMA : '';
}
// «me equivoqué y para volverla a inyectar me costó mucho»: Ctrl+Z regresa la última inyección tal como estaba
function deshacerInyeccion() {
  const d = MAT.deshacerIny; if (!d) { avisoH('No hay inyección que deshacer', 2); return; }
  MAT.deshacerIny = null;
  if (d.local) MAT.locales[d.n] = d.local; else delete MAT.locales[d.n];
  if (d.prev) MAT.cambios[d.n] = d.prev; else delete MAT.cambios[d.n];
  guardarCambiosMat(); aplicarCambioMat(d.n); pintarMatHTML(true); dibujarVentanaMat(true);
  avisoH(`Deshecho: «${nombreLegible(d.n)}» regresó a como estaba. Toca la jeringa para inyectar otra vez`, 4);
}
// 14 dic 2026 (Arquitecto DEC: «un atajo: el gotero en mi teclado va a ser J y la jeringa K»)
function atajoGoteroJeringa(h) {
  if (renderer.xr.isPresenting) return;
  if (HERR.activa !== 'material') setHerramienta('material');   // el clic sobre el modelo solo elige material con esta herramienta
  if (h === 'gotero') { MAT.jeringa = false; MAT.chupar = !MAT.chupar; cursorHerrMat(); avisoH(MAT.chupar ? 'Gotero (J): toca la superficie que quieres absorber (Esc para cancelar)' : 'Gotero apagado', 3); }
  else { if (!MAT.gotero) { avisoH('Primero absorbe un material con el gotero (J)', 3); return; } MAT.chupar = false; MAT.jeringa = !MAT.jeringa; cursorHerrMat(); avisoH(MAT.jeringa ? `Jeringa (K): toca la superficie que recibe «${nombreLegible(MAT.gotero.copiaDe)}» (Esc para cancelar)` : 'Jeringa apagada', 3); }
  pintarMatHTML(true);
}
function apagarGoteroJeringa() { if (!MAT.chupar && !MAT.jeringa) return; MAT.chupar = false; MAT.jeringa = false; cursorHerrMat(); pintarMatHTML(true); }
function absorberMat() {
  const n = MAT.sel; if (!n) { avisoH('Primero toca la superficie del material bien configurado', 3); return; }
  const { fecha, ...c } = MAT.cambios[n] || {};
  MAT.gotero = { modo: 'pbr', ...c, copiaDe: n, luzFuente: luzHorneadaEn(MAT.golpe) };
  MAT.chupar = false; cursorHerrMat();
  avisoH(`Gotero: absorbido «${nombreLegible(n)}». Ahora toca la jeringa y luego la superficie`, 4); pintarMatHTML(true);
}
function inyectarMat(n) {
  if (!MAT.gotero) { avisoH('Primero absorbe un material con el gotero', 3); return; }
  // 14 dic 2026 (Arquitecto DEC: «lo inyecté en el vestíbulo y quedó más oscuro»): iguala la luz horneada de los dos puntos
  // subiendo o bajando el brillo, para que se vea igual que donde se absorbió
  const { luzFuente, ...g } = MAT.gotero; const dst = luzHorneadaEn(MAT.golpe);
  let nota = '';
  if (luzFuente && dst) { const k = THREE.MathUtils.clamp(luzFuente / dst, 0.3, 3); g.brillo = +((g.brillo ?? 1) * k).toFixed(3); if (Math.abs(k - 1) > 0.05) nota = ` · luz igualada (brillo ×${k.toFixed(2)})`; }
  MAT.deshacerIny = { n, prev: MAT.cambios[n] ? { ...MAT.cambios[n] } : null, local: MAT.locales[n] ? { ...MAT.locales[n] } : null };
  // la jeringa reemplaza el ajuste completo (14 dic 2026): antes la pieza conservaba su tela, transparencia o foto anterior debajo del absorbido
  const borra = Object.fromEntries(Object.keys(MAT.cambios[n] || {}).filter((k) => k !== 'nombre' && k !== 'fecha').map((k) => [k, undefined]));
  // y la transparencia también es la del absorbido: una cortina (10 % de origen) con tela de silla quedaba casi invisible
  if (g.modo === 'pbr' && g.opac == null) { const o1 = [...(gruposMat().get(g.copiaDe)?.mats || [])][0]?.opacity, gd = gruposMat().get(n); if (gd && o1 != null) { fotoMat(gd); if ((gd.orig.get([...gd.mats][0])?.opacity ?? 1) < 0.999) g.opac = +o1.toFixed(3); } }
  ponerCambioMat(n, { ...borra, ...g }); MAT.jeringa = false; cursorHerrMat(); avisoH(`Jeringa: «${nombreLegible(n)}» ahora es como «${nombreLegible(MAT.gotero.copiaDe)}»${nota}`, 4);
}
// Luminancia promedio de la luz horneada alrededor del punto tocado (9 × 9 px del mapa de luz)
function luzHorneadaEn(gp) {
  try {
    if (!gp?.o || !gp.uv1) return null; const e = mallasConLuz().find((x) => x.malla === gp.o); if (!e) return null;
    const L = lienzoLM(texturasLM[modoLuz].get(e.clave)); if (!L) return null;
    const x = Math.round(gp.uv1.x * L.c.width) - 4, y = Math.round(gp.uv1.y * L.c.height) - 4, d = L.x.getImageData(Math.max(0, x), Math.max(0, y), 9, 9).data;
    let s = 0; for (let i = 0; i < d.length; i += 4) s += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    const m = materialesDe(gp.o).find((q) => q?.lightMap) || {}, v = s / (d.length / 4);
    return v > 2 ? v * (m.lightMapIntensity ?? 1) : null;   // cada zona trae su propia intensidad de lightmap
  } catch (e) { return null; }
}
// ---- Iluminación (14 dic 2026, Arquitecto DEC: «un botón que diga Iluminación, con barras de exposición, contraste… lo que hace el
// Camera Raw»). Revela la imagen en la PC: exposición real del render y un revelado sobre el lienzo (contraste, altas luces, sombras,
// temperatura, tinte, saturación, viñeta). No cambia la luz horneada; se guarda en este navegador y sale en «Guardar cambios del
// Arquitecto» para llevarlo al horneado final. Solo PC (las herramientas de revisión no van a los lentes).
const ILU_DEF = { exposicion: 0, contraste: 0, altas: 0, sombras: 0, temperatura: 0, tinte: 0, saturacion: 0, vineta: 0, vineta_extra: 0, niebla: 0, desenfoque: 0, fov: 0, definicion: 0, bloom: 0, slope: 0, curva: null };
// Slope (14 dic 2026, Arquitecto DEC): «contraste personalizado para el mobiliario sin generalizarlo a toda la ambientación».
const SLOPE_U = { value: 0 }; const PIVOTE_U = { value: 0.45 }; let SLOPE_LISTO = false;
function prepararSlope() {
  if (SLOPE_LISTO) return; SLOPE_LISTO = true;
  const usos = new Map();
  escena.traverse((o) => { if (!o.isMesh) return; for (const m of materialesDe(o)) if (m) { if (!usos.has(m)) usos.set(m, { mueble: 0, otro: 0 }); usos.get(m)[/^mov_/.test(o.name) ? 'mueble' : 'otro']++; } });
  let n = 0;
  for (const [m, u] of usos) {
    if (!u.mueble || u.otro || !m.isMeshStandardMaterial) continue;   // solo materiales exclusivos del mobiliario
    const prev = m.onBeforeCompile;
    m.onBeforeCompile = (sh, r) => { prev?.call(m, sh, r); sh.uniforms.uSlopeDEC = SLOPE_U; sh.uniforms.uPivoteDEC = PIVOTE_U;
      // 14 dic 2026: sin tope arriba y nada si el slope está en 0 (con «Definición» la escena va en luz lineal a una textura y el
      // tope en 1 quemaba los muebles en blanco); el pivote se ajusta al espacio en que se pinta.
      sh.fragmentShader = 'uniform float uSlopeDEC; uniform float uPivoteDEC;\n' + sh.fragmentShader.replace('#include <dithering_fragment>', 'if (abs(uSlopeDEC) > 0.001) gl_FragColor.rgb = max((gl_FragColor.rgb - uPivoteDEC) * (1.0 + uSlopeDEC) + uPivoteDEC, 0.0);\n#include <dithering_fragment>'); };
    const ck = m.customProgramCacheKey?.bind(m); m.customProgramCacheKey = () => (ck ? ck() : '') + '|slope'; m.needsUpdate = true; n++;
  }
  logH('slope: materiales del mobiliario', n);
}
const CURVA_ID = () => ({ rgb: [0, 0.25, 0.5, 0.75, 1], r: [0, 0.25, 0.5, 0.75, 1], g: [0, 0.25, 0.5, 0.75, 1], b: [0, 0.25, 0.5, 0.75, 1] });
function tablaCurva(pts) { const t = []; for (let i = 0; i <= 16; i++) { const x = i / 16 * 4, k = Math.min(3, Math.floor(x)), f = x - k; t.push(Math.min(1, Math.max(0, pts[k] + (pts[k + 1] - pts[k]) * f)).toFixed(3)); } return t.join(' '); }
function curvaEsId(c) { return !c || ['rgb', 'r', 'g', 'b'].every((k) => c[k].every((v, i) => Math.abs(v - i / 4) < 0.002)); }
let ILU = { ...ILU_DEF };
function aplicarIluminacionPC() {
  ILU_VIVO.definicion = ILU?.definicion || 0;
  const il = CONFIG.iluminacion || {};
  renderer.toneMappingExposure = (il.exposicion ?? 1) * Math.pow(2, ILU.exposicion);
  const cv = renderer.domElement;
  // curva de tono: sombras levanta/baja el tercio oscuro, altas luces el tercio claro, contraste la pendiente central
  const N = 9, tabla = [];
  for (let i = 0; i < N; i++) {
    const x = i / (N - 1); let y = 0.5 + (x - 0.5) * (1 + ILU.contraste * 0.8);
    y += ILU.sombras * 0.18 * Math.max(0, 1 - x * 2.2) + ILU.altas * 0.18 * Math.max(0, x * 2.2 - 1.2);
    tabla.push(Math.min(1, Math.max(0, y)).toFixed(3));
  }
  const t = ILU.temperatura * 0.12, ti = ILU.tinte * 0.08, sat = 1 + ILU.saturacion;
  let svg = document.getElementById('filtroIluDEC');
  if (!svg) { svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); svg.id = 'filtroIluDEC'; svg.setAttribute('style', 'position:absolute;width:0;height:0'); document.body.appendChild(svg); }
  svg.innerHTML = `<filter id="iluDEC" color-interpolation-filters="sRGB">
    <feColorMatrix type="matrix" values="${1 + t} 0 0 0 0  0 ${1 - ti} 0 0 0  0 0 ${1 - t} 0 0  0 0 0 1 0"/>
    <feColorMatrix type="saturate" values="${sat.toFixed(3)}"/>
    <feComponentTransfer><feFuncR type="table" tableValues="${tabla.join(' ')}"/><feFuncG type="table" tableValues="${tabla.join(' ')}"/><feFuncB type="table" tableValues="${tabla.join(' ')}"/></feComponentTransfer>${!curvaEsId(ILU.curva) ? `<feComponentTransfer><feFuncR type="table" tableValues="${tablaCurva(ILU.curva.rgb)}"/><feFuncG type="table" tableValues="${tablaCurva(ILU.curva.rgb)}"/><feFuncB type="table" tableValues="${tablaCurva(ILU.curva.rgb)}"/></feComponentTransfer><feComponentTransfer><feFuncR type="table" tableValues="${tablaCurva(ILU.curva.r)}"/><feFuncG type="table" tableValues="${tablaCurva(ILU.curva.g)}"/><feFuncB type="table" tableValues="${tablaCurva(ILU.curva.b)}"/></feComponentTransfer>` : ''}${ILU.bloom > 0.001 ? `<feComponentTransfer in="SourceGraphic" result="altasB"><feFuncR type="linear" slope="3" intercept="-2"/><feFuncG type="linear" slope="3" intercept="-2"/><feFuncB type="linear" slope="3" intercept="-2"/></feComponentTransfer><feGaussianBlur in="altasB" stdDeviation="${(4 + ILU.bloom * 14).toFixed(1)}" result="halo"/><feComponentTransfer in="halo" result="halo2"><feFuncR type="linear" slope="${(ILU.bloom * 1.4).toFixed(2)}"/><feFuncG type="linear" slope="${(ILU.bloom * 1.4).toFixed(2)}"/><feFuncB type="linear" slope="${(ILU.bloom * 1.4).toFixed(2)}"/></feComponentTransfer><feBlend in2="halo2" mode="screen"/>` : ''}</filter>`;
  const neutro = Object.entries(ILU).every(([k, v]) => ['exposicion', 'vineta', 'vineta_extra', 'niebla', 'fov', 'desenfoque', 'slope', '_fovPuesto'].includes(k) || (k === 'curva' ? curvaEsId(v) : typeof v !== 'number' || Math.abs(v) < 0.001));
  const blur = ILU.desenfoque > 0.001 ? ` blur(${(ILU.desenfoque * 6).toFixed(2)}px)` : '';
  cv.style.filter = ((neutro ? '' : 'url(#iluDEC)') + blur).trim();
  // niebla (fog): exponencial, del tono cálido del ambiente; la escena la trae siempre (densidad 0) para no recompilar al moverla
  if (escena.fog) escena.fog.density = ILU.niebla * ILU.niebla * 0.12;
  if (CIELO.tex && escena.background === CIELO.tex) cieloAzul();   // el cielo se queda azul aunque cambie la ambientación
  if (Math.abs(ILU.slope) > 0.001) prepararSlope(); SLOPE_U.value = ILU.slope * 0.8;
  // FOV: campo de visión de la cámara de la PC (en los lentes lo da el visor)

  if (!renderer.xr.isPresenting) { if (ILU.fov) { camara.fov = ILU.fov; camara.updateProjectionMatrix(); ILU._fovPuesto = true; } else if (ILU._fovPuesto) { fijarFov(FOV_BASE); ILU._fovPuesto = false; } }
  let vi = document.getElementById('vinetaIluDEC');
  if (!vi) { vi = document.createElement('div'); vi.id = 'vinetaIluDEC'; vi.style.cssText = 'position:absolute;inset:0;pointer-events:none;z-index:2'; cv.parentElement.appendChild(vi); }
  // 14 dic 2026 (Arquitecto DEC: «un botón de efecto extra viñeta; me gustan esas sombras, como si fuera un ojo humano»): una segunda
  // viñeta más cerrada y profunda, que empieza cerca del centro y cae suave como la visión periférica (sepia muy oscuro, sin negro puro)
  const capas = [];
  if (ILU.vineta_extra > 0.001) { const e = ILU.vineta_extra, ini = Math.round(38 - 22 * e); capas.push(`radial-gradient(ellipse 75% 70% at center, rgba(22,17,12,0) ${ini}%, rgba(22,17,12,${(0.35 * e).toFixed(2)}) ${ini + 24}%, rgba(22,17,12,${(0.93 * e).toFixed(2)}) 100%)`); }
  if (ILU.vineta > 0.001) capas.push(`radial-gradient(ellipse at center, rgba(0,0,0,0) 45%, rgba(0,0,0,${(ILU.vineta * 0.65).toFixed(2)}) 100%)`);
  vi.style.background = capas.length ? capas.join(', ') : 'none';
  try { localStorage.setItem(LS('iluminacion'), JSON.stringify(ILU)); } catch (e) {}
}
// FOV en el menú principal (15 dic 2026, Arquitecto DEC: «el botón de FOV que está dentro de Ambientación debe de estar en el menú principal»):
// botón junto a «Caminar» con su ventana chica. El valor sigue en ILU.fov: se guarda en el navegador y sale en «Guardar cambios».
function botonFOV() {
  if ($('btnMenu_fov')) return;
  const b = document.createElement('button'); b.id = 'btnMenu_fov'; b.title = 'Campo de visión: qué tan abierta se ve la cámara';
  $('barraBotones').insertBefore(b, $('btnMenu_minimapa') || $('btnAyuda'));
  const p = document.createElement('div'); p.id = 'panelFOV';
  p.style.cssText = 'position:absolute;left:16px;top:70px;width:min(300px,calc(100vw - 32px));box-sizing:border-box;background:rgba(20,21,24,.92);border:1px solid var(--borde);border-radius:14px;padding:12px;display:none;pointer-events:auto;z-index:12;font-size:13px';
  p.innerHTML = `<div style="display:flex;align-items:center;gap:6px"><b style="flex:1;letter-spacing:.14em;font-size:12px;color:var(--acento)">CAMPO DE VISIÓN</b><button id="fovNormal">Normal</button><button id="fovCerrar">Cerrar</button></div>
    <input id="fovBarra" type="range" min="30" max="110" step="1" style="width:100%;margin:12px 0 4px" aria-label="Campo de visión en grados">
    <div style="display:flex;color:var(--tenue);font-size:11px"><span style="flex:1">Más cerca</span><b id="fovValor" style="color:var(--texto,#eee);font-size:13px"></b><span style="flex:1;text-align:right">Más abierto</span></div>`;
  const i = p.querySelector('#fovBarra');
  const pinta = () => { const g = Math.round(ILU.fov || FOV_BASE); i.value = g; p.querySelector('#fovValor').textContent = g + '°'; b.textContent = `FOV ${g}°`; };
  const pon = (g) => { ILU.fov = g === FOV_BASE ? 0 : g; aplicarIluminacionPC(); pinta(); };
  i.oninput = () => pon(+i.value);
  p.querySelector('#fovNormal').onclick = () => pon(FOV_BASE);
  p.querySelector('#fovCerrar').onclick = () => { p.style.display = 'none'; b.classList.remove('activo'); };
  ['keydown', 'keyup', 'pointerdown', 'click', 'wheel', 'touchstart'].forEach((t) => p.addEventListener(t, (e) => e.stopPropagation(), { passive: true }));
  b.onclick = (e) => { e.stopPropagation(); b.blur(); const ver = p.style.display === 'none'; pinta(); p.style.display = ver ? 'block' : 'none'; b.classList.toggle('activo', ver); };
  $('hud').appendChild(p); pinta();
}
function prepararIluminacionPC() {
  if (ES_VISOR_VR || document.getElementById('btnIluminacion')) return;
  // 14 dic 2026 (Arquitecto DEC: «guardé la ambientación y no la toma»): la ambientación aprobada viaja en escena.json
  // («ambientacion»), así la ve cualquiera que abra la liga; lo que él mueva en este navegador va encima.
  ILU = { ...ILU_DEF, ...(CONFIG.ambientacion || {}), ...leerLS(LS('iluminacion'), {}) };
  if (!escena.fog) escena.fog = new THREE.FogExp2(new THREE.Color('#d9d2c7'), 0);
  const ref = $('btnMuebles'); const b = document.createElement('button'); b.id = 'btnIluminacion'; b.textContent = 'Ambientación';
  ref.parentElement.insertBefore(b, ref.nextSibling);
  const p = document.createElement('div'); p.id = 'panelIlu';
  p.style.cssText = 'position:absolute;left:16px;top:70px;width:min(400px,calc(100vw - 32px));box-sizing:border-box;overflow-x:hidden;background:rgba(20,21,24,.92);border:1px solid var(--borde);border-radius:14px;padding:12px;display:none;max-height:calc(100vh - 150px);overflow-y:auto;overflow-x:hidden;pointer-events:auto;z-index:12;font-size:13px';
  const barras = [['exposicion', 'Exposición (pasos)', -2, 2], ['contraste', 'Contraste', -1, 1], ['altas', 'Altas luces', -1, 1], ['sombras', 'Sombras', -1, 1],
    ['temperatura', 'Temperatura (frío ↔ cálido)', -1, 1], ['tinte', 'Tinte (verde ↔ magenta)', -1, 1], ['saturacion', 'Saturación', -1, 1], ['vineta', 'Viñeta', 0, 1], ['vineta_extra', 'Viñeta extra (ojo humano)', 0, 1],
    ['definicion', 'Definición (nitidez)', 0, 1], ['slope', 'Slope (contraste solo del mobiliario)', -1, 1], ['niebla', 'Niebla (fog)', 0, 1], ['desenfoque', 'Desenfoque (blur)', 0, 1]];   // el FOV va en la barra del menú (botonFOV)
  const pintar = () => {
    p.innerHTML = '<div style="display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-bottom:6px"><b style="flex:1 1 100%;letter-spacing:.14em;font-size:12px;color:var(--acento)">AMBIENTACIÓN</b><button id="iluGuardar" style="background:var(--acento);color:#111">Guardar cambios</button><button id="iluRestablecer">Restablecer</button><button id="iluCerrar">Cerrar</button></div>';
    for (const [k, et, mn, mx] of barras) {
      const l = document.createElement('label'); l.style.cssText = 'display:grid;grid-template-columns:1fr 48px;gap:2px 8px;margin:6px 0';
      const v = document.createElement('b'); v.textContent = ILU[k].toFixed(2);
      const i = document.createElement('input'); i.type = 'range'; i.min = mn; i.max = mx; i.step = 0.01; i.value = ILU[k]; i.style.gridColumn = '1 / 3';
      i.oninput = () => { ILU[k] = +i.value; v.textContent = ILU[k].toFixed(2); aplicarIluminacionPC(); };
      l.append(document.createTextNode(et), v, i); p.appendChild(l);
    }
    const bm = document.createElement('div'); bm.style.cssText = 'margin:8px 0;padding:8px;border:1px solid var(--borde);border-radius:10px';
    bm.innerHTML = '<div style="margin-bottom:4px;color:var(--tenue);font-size:11px">Borra manchas de la luz horneada. El pincel solo pinta en la familia elegida y nunca en muebles; se apaga al cerrar esta ventana.</div>';
    const fil = document.createElement('div'); fil.style.cssText = 'display:flex;flex-wrap:wrap;gap:4px';
    const bt = (t, fn, act) => { const b = document.createElement('button'); b.textContent = t; b.classList.toggle('activo', !!act); b.onclick = fn; fil.appendChild(b); return b; };
    { const ay = document.createElement('div'); ay.style.cssText = 'width:100%;color:var(--acento);margin:2px 0 4px'; ay.textContent = 'Pincel: mantén la BARRA ESPACIADORA y da clic o arrastra. Al soltarla se apaga.'; fil.appendChild(ay); }
    const fil2 = document.createElement('div'); fil2.style.cssText = 'display:flex;flex-wrap:wrap;gap:4px;margin:4px 0'; fil2.innerHTML = '<span style="width:100%;color:var(--acento)">Borrador de manchas automático (un clic):</span>';
    for (const [cat, et] of [['todo', 'Todo'], ['muros', 'Muros'], ['plafones', 'Plafones'], ['puertas', 'Puertas'], ['pisos', 'Pisos']]) {
      const b = document.createElement('button'); b.textContent = et; fil2.appendChild(b);
      b.onclick = async () => { if (MANCHAS.limpiando) { avisoH('Ya estoy limpiando; espera a que termine', 2); return; } MANCHAS.limpiando = true; avisoH(`Limpiando ${et.toLowerCase()}…`, 2); MANCHAS.trazo++; const zs = trazosManchas().filter((z) => !(z.auto && z.j === modoLuz && (z.cat || 'todo') === cat)); zs.push({ j: modoLuz, auto: 1, cat, f: MANCHAS.fuerza, s: MANCHAS.trazo }); MANCHAS.trazos = zs; const t0 = performance.now(); await repetirManchas(true); guardarManchas(); MANCHAS.limpiando = false; avisoH(`Listo: ${et.toLowerCase()} limpios (${((performance.now() - t0) / 1000).toFixed(1)} s). «Fuerza» = cuánto limpia; «Deshacer» lo quita`, 5); };
    }
    bm.appendChild(fil2);
    { const lg = document.createElement('label'); lg.style.cssText = 'display:flex;gap:6px;align-items:center;margin:6px 0;color:var(--acento)';
      const ck = document.createElement('input'); ck.type = 'checkbox'; ck.checked = !!MANCHAS.goma;
      ck.onchange = () => { MANCHAS.goma = ck.checked; cursorHerrMat(); avisoH(ck.checked ? 'Goma activa: da clic a la pieza que quieres limpiar (muebles incluidos)' : 'Goma apagada', 3); };
      lg.append(ck, document.createTextNode('Goma: da clic a una pieza y le borro solo sus sombras horneadas feas')); bm.appendChild(lg); }
    // 14 dic 2026 (Arquitecto DEC: «el pincel sí sirve, pero ¿cómo le digo que nada más a los plafones?»): a qué superficies pinta el pincel
    const fil3 = document.createElement('div'); fil3.style.cssText = 'display:flex;flex-wrap:wrap;gap:4px;margin:4px 0'; fil3.innerHTML = '<span style="width:100%;color:var(--acento)">El pincel pinta solo en:</span>';
    for (const [cat, et] of [['todo', 'Todo (sin muebles)'], ['muros', 'Muros'], ['plafones', 'Plafones'], ['puertas', 'Puertas'], ['pisos', 'Pisos'], ['muebles', 'Muebles']]) {
      const b = document.createElement('button'); b.textContent = et; b.classList.toggle('activo', (MANCHAS.filtro || 'todo') === cat); fil3.appendChild(b);
      b.onclick = () => { MANCHAS.filtro = cat; avisoH(`El pincel pintará solo en ${et.toLowerCase()} (barra espaciadora + clic)`, 4); pintar(); };
    }
    bm.appendChild(fil3);
    bt('Deshacer', () => { const zs = trazosManchas(); if (!zs.length) return; const s0 = zs[zs.length - 1].s; while (zs.length && zs[zs.length - 1].s === s0) zs.pop(); repetirManchas(true); guardarManchas(); });
    bt('Borrar todo', () => { MANCHAS.trazos = []; repetirManchas(true); guardarManchas(); });
    bt('Descargar mapas corregidos', descargarMapasCorregidos);
    bm.appendChild(fil);
    for (const [k, et, mn, mx, st] of [['radio', 'Tamaño del pincel (m)', 0.05, 1.5, 0.01], ['fuerza', 'Fuerza', 0.1, 1, 0.01]]) {
      const l = document.createElement('label'); l.style.cssText = 'display:grid;grid-template-columns:1fr 48px;gap:2px 8px;margin:6px 0 0';
      const v = document.createElement('b'); v.textContent = MANCHAS[k].toFixed(2); const i = document.createElement('input'); i.type = 'range'; i.min = mn; i.max = mx; i.step = st; i.value = MANCHAS[k]; i.style.gridColumn = '1 / 3';
      i.oninput = () => { MANCHAS[k] = +i.value; v.textContent = MANCHAS[k].toFixed(2); }; l.append(document.createTextNode(et), v, i); bm.appendChild(l);
    }
    bm.style.border = 'none'; bm.style.padding = '0'; ponerEnLimpieza(bm);
    // Curvas (14 dic 2026): 5 puntos por canal (RGB, R, G, B); se arrastran en vertical, como la curva de Camera Raw.
    if (!ILU.curva) ILU.curva = CURVA_ID();
    const cw = document.createElement('div'); cw.style.cssText = 'margin:8px 0 4px';
    const cab = document.createElement('div'); cab.style.cssText = 'display:flex;gap:4px;align-items:center;margin-bottom:4px'; cab.innerHTML = '<span style="flex:1">Curvas</span>';
    let canal = 'rgb'; const cv2 = document.createElement('canvas'); cv2.width = 280; cv2.height = 160; cv2.style.cssText = 'width:100%;background:#111;border-radius:8px;touch-action:none;cursor:ns-resize';
    const dib = () => { const c = cv2.getContext('2d'), W = cv2.width, Hh = cv2.height; c.clearRect(0, 0, W, Hh); c.strokeStyle = '#333'; for (let i = 1; i < 4; i++) { c.beginPath(); c.moveTo(W * i / 4, 0); c.lineTo(W * i / 4, Hh); c.moveTo(0, Hh * i / 4); c.lineTo(W, Hh * i / 4); c.stroke(); }
      const col = { rgb: '#eee', r: '#e66', g: '#6d6', b: '#69f' }; for (const k of ['rgb', 'r', 'g', 'b']) { const pts = ILU.curva[k]; c.strokeStyle = col[k]; c.globalAlpha = k === canal ? 1 : 0.3; c.beginPath(); pts.forEach((v, i) => { const x = W * i / 4, y = Hh * (1 - v); i ? c.lineTo(x, y) : c.moveTo(x, y); }); c.stroke(); if (k === canal) pts.forEach((v, i) => { c.fillStyle = col[k]; c.beginPath(); c.arc(W * i / 4, Hh * (1 - v), 4, 0, 7); c.fill(); }); } c.globalAlpha = 1; };
    for (const k of ['rgb', 'r', 'g', 'b']) { const bt = document.createElement('button'); bt.textContent = k.toUpperCase(); bt.onclick = () => { canal = k; dib(); }; cab.appendChild(bt); }
    const rc = document.createElement('button'); rc.textContent = 'Recta'; rc.onclick = () => { ILU.curva[canal] = [0, 0.25, 0.5, 0.75, 1]; aplicarIluminacionPC(); dib(); }; cab.appendChild(rc);
    let arr = -1; const pto = (e) => { const r = cv2.getBoundingClientRect(); return [(e.clientX - r.left) / r.width, 1 - (e.clientY - r.top) / r.height]; };
    cv2.onpointerdown = (e) => { const [x] = pto(e); arr = Math.round(x * 4); cv2.setPointerCapture(e.pointerId); cv2.onpointermove(e); };
    cv2.onpointermove = (e) => { if (arr < 0) return; const [, y] = pto(e); ILU.curva[canal][arr] = Math.min(1, Math.max(0, y)); aplicarIluminacionPC(); dib(); };
    cv2.onpointerup = () => { arr = -1; };
    cw.append(cab, cv2); p.appendChild(cw); dib();
    const n = document.createElement('div'); n.style.cssText = 'color:var(--tenue);font-size:11px;margin-top:6px'; n.textContent = 'Revelado en la PC, como Camera Raw. La luz horneada no cambia; el ajuste se guarda en este navegador y va en «Guardar cambios del Arquitecto».'; p.appendChild(n);
    const pre = document.createElement('div'); pre.style.cssText = 'display:flex;gap:6px;margin:4px 0 8px';
    // Preajustes (14 dic 2026): «Diurno neutro» acerca la lectura a la de Shapespark (blancos neutros, más contraste y sombra);
    // «Cálido DEC» es la luz de la norma DEC tal cual se horneó. El Arquitecto DEC decide cuál queda como base.
    const PRE = { 'Cálido DEC': {}, 'Diurno neutro': { temperatura: -0.35, tinte: 0.04, contraste: 0.28, sombras: -0.25, altas: -0.12, saturacion: -0.06, exposicion: -0.15 } };
    for (const [nom, v] of Object.entries(PRE)) { const bt = document.createElement('button'); bt.textContent = nom; bt.onclick = () => { ILU = { ...ILU_DEF, curva: CURVA_ID(), fov: ILU.fov, ...v }; aplicarIluminacionPC(); pintar(); }; pre.appendChild(bt); }
    p.insertBefore(pre, p.children[1]);
    p.querySelector('#iluCerrar').onclick = () => (p.style.display = 'none');
    p.querySelector('#iluGuardar').onclick = () => guardarTodo();
    p.querySelector('#iluRestablecer').onclick = () => { ILU = { ...ILU_DEF, curva: CURVA_ID(), fov: ILU.fov }; aplicarIluminacionPC(); pintar(); };
  };
  pintar(); $('hud').appendChild(p); botonFOV(); prepararPincelManchas(); prepararModificarPC(); panelesMovibles();
  // 14 dic 2026 (Arquitecto DEC): «Guardar cambios» siempre a la vista, debajo del logo, sin abrir ventanas; guarda TODO
  // (ambientación, materiales, limpieza, muebles movidos u ocultos, marcas y medidas) para los renders y los horneados finales
  if (!$('btnGuardarArq')) {
    const g = document.createElement('button'); g.id = 'btnGuardarArq'; g.textContent = 'Guardar cambios'; g.title = 'Guarda todo lo que cambiaste para los renders y el horneado final';
    g.style.cssText = 'position:absolute;top:calc(max(16px, env(safe-area-inset-top)) + 26px);right:max(16px, env(safe-area-inset-right));z-index:8;font-size:11px;padding:4px 10px;border-radius:999px;background:#BB552F;color:#fff;border:0;cursor:pointer;opacity:.92;pointer-events:auto';   // el #hud trae pointer-events:none: sin esto el clic atravesaba el botón
    ['pointerdown', 'keydown'].forEach((t) => g.addEventListener(t, (e) => e.stopPropagation()));
    g.onclick = (e) => { e.stopPropagation(); guardarTodo(); return; g.textContent = 'Guardado ✓'; g.style.background = '#3f7d4e'; clearTimeout(g._t); g._t = setTimeout(() => { g.textContent = 'Guardar cambios'; g.style.background = '#BB552F'; }, 2500); };
    ($('hud') || document.body).appendChild(g);
    // 21 dic 2026 (Arquitecto DEC): las pestañas VR · Kit · Panoramas · Maqueta viva NO van dentro del VR: son pestañas del navegador de la sesión
    const lg = $('logoEsquina'); if (lg) { const pon = () => { const r = lg.getBoundingClientRect(); if (r.height) g.style.top = Math.round(r.bottom + 6) + 'px'; }; lg.complete ? pon() : lg.addEventListener('load', pon); addEventListener('resize', pon); }
  }
  ['keydown', 'keyup', 'pointerdown', 'click', 'wheel', 'touchstart'].forEach((t) => p.addEventListener(t, (e) => e.stopPropagation(), { passive: true }));
  b.onclick = (e) => { e.stopPropagation(); p.style.display = p.style.display === 'none' ? 'block' : 'none'; };
  aplicarIluminacionPC();
}
function seleccionarMaterial(nombre) {
  const g = gruposMat().get(nombre);
  if (!g) { avisoH(`El material «${nombre}» no se puede cambiar aquí (no es PBR)`, 3); return; }
  MAT.sel = nombre;
  if (MAT.chupar) { MAT.chupar = false; absorberMat(); }
  else if (MAT.jeringa && MAT.gotero) { if (MAT.gotero.copiaDe !== nombre) inyectarMat(nombre); else avisoH(`Esa superficie ya es «${nombreLegible(nombre)}», el mismo material absorbido`, 3); }
  // 14 dic 2026 (Arquitecto DEC: «en mi barra de materiales no puedo ajustar la brillantez, solo transparencia, reflejo y rugosidad»):
  // la pestaña sigue al material elegido; un piso no se queda en la página Cristal o Tela del material anterior
  { const md = MAT.cambios[nombre]?.modo; const esVidrio = md === 'cristal' || [...g.mats].some((m) => m.userData.vidrioDEC || esVidrioOpaco(m));
    if (md === 'tela') MAT.pagina = 'tela'; else if (esVidrio) { if (MAT.pagina === 'tela') MAT.pagina = 'cristal'; } else if (MAT.pagina === 'cristal' || MAT.pagina === 'tela') MAT.pagina = 'ajustar'; }
  const mpu = metrosPorUV(g);
  HERR.estado = `Material: ${nombreLegible(nombre)} · ${g.mallas.size} malla${g.mallas.size === 1 ? '' : 's'}${mpu ? '' : ' · UV sin medida: escala relativa'}`;
  logH('material elegido', nombre, g.mallas.size, 'mallas');
  if (renderer.xr.isPresenting && !MAT.ventana.visible) alternarVentanaMat(true);
  pintarMatHTML(); dibujarVentanaMat(true);
}
// Elegir lo que está DETRÁS del agua o de un vidrio (14 dic 2026, Arquitecto DEC: «¿cómo puedo elegir las escaleras dentro del agua?»).
// Primer clic: lo de enfrente. Otro clic en el mismo punto: lo que sigue detrás, hasta la primera superficie opaca, y vuelve a empezar.
const ATRAS = { punto: null, i: 0 };
function materialDelGolpe(h) { const o = mallaDeGolpe(h); if (!o) return null; return (Array.isArray(o.material) ? o.material[indiceMatDeGolpe(h)] : null) || materialesDe(o)[0]; }
function rayoMaterial(ray, lejos) {
  const L = []; let cerca = 0;
  for (let k = 0; k < 24; k++) {
    const h = lanzarRayoPieza(ray.origin, ray.direction, lejos, cerca); if (!h) break;
    cerca = h.distance + 0.003;
    const m = materialDelGolpe(h); if (!m?.name) continue;
    if (!L.some((x) => x.m.name === m.name)) L.push({ h, m, agua: MAT.cambios[m.name]?.modo === 'agua' });
    if (!(m.transparent && m.opacity < 0.6) && !(m.transmission > 0)) break;
  }
  if (!L.length) return null;
  if (MAT.chupar || MAT.jeringa) return (L.find((x) => !x.agua) || L[0]).h;   // gotero y jeringa nunca se quedan en el agua
  const otra = ATRAS.punto && ATRAS.punto.distanceTo(L[0].h.point) < 0.15;
  ATRAS.i = otra ? (ATRAS.i + 1) % L.length : 0; ATRAS.punto = L[0].h.point.clone();
  if (L.length > 1) avisoH(`${nombreLegible(L[ATRAS.i].m.name)} · otro clic ahí mismo elige: ${nombreLegible(L[(ATRAS.i + 1) % L.length].m.name)}`, 4);
  return L[ATRAS.i].h;
}
function elegirMaterialDeGolpe(hit) {
  // 14 dic 2026 (Arquitecto DEC: «hay superficies que aunque les ponga jeringa no las inyecta»): en piezas con varios materiales se
  // tomaba siempre el primero; ahora se toma el de la cara tocada
  const o = mallaDeGolpe(hit); const ms = o ? materialesDe(o) : [];
  const m = (Array.isArray(o?.material) ? o.material[indiceMatDeGolpe(hit)] : null) || ms[0];
  if (!m?.name) { avisoH('No se pudo leer el material de esa superficie', 2); return; }
  MAT.golpe = { o, uv1: hit.uv1 ? hit.uv1.clone() : null };
  cargarCatalogoMat();
  seleccionarMaterial(m.name);
}
// Partir de una muestra del catálogo: escala de la fuente, sin giro
function elegirMuestra(id) {
  const P = MAT.porId.get(id); if (!P || !MAT.sel) { if (!MAT.sel) avisoH('Primero apunta a una superficie', 2); return; }
  const prev = MAT.cambios[MAT.sel];
  if (P.especial?.agua && PRESETS_AGUA[P.especial.agua]) {
    ponerCambioMat(MAT.sel, { modo: 'agua', id: null, foto: null, agua: { ...PRESETS_AGUA[P.especial.agua], preset: P.especial.agua } });
    avisoH(`${nombreLegible(MAT.sel)} → ${P.nombre}`, 3); return;
  }
  if (P.especial?.preset && PRESETS_CRISTAL[P.especial.preset]) {   // paleta del proyecto (Material PBR Maker): espejo claro, humo o bronce
    ponerCambioMat(MAT.sel, { modo: 'cristal', id, cristal: { ...PRESETS_CRISTAL[P.especial.preset], preset: P.especial.preset, color: P.especial.color || PRESETS_CRISTAL[P.especial.preset].color } });
    avisoH(`${nombreLegible(MAT.sel)} → ${P.nombre}`, 3); return;
  }
  const modo = prev?.modo === 'tela' ? 'tela' : 'pbr';
  const sel = MAT.sel;   // solo avisa «→ muestra» si de verdad se aplicó (14 dic 2026: el tope rechazaba y el aviso decía que sí)
  // 14 dic 2026 (Arquitecto DEC: «al utilizar el gotero y la jeringa se desprogramó el uso de los materiales»): una muestra nueva empieza
  // limpia; la jeringa deja en la pieza la transparencia, la foto, la saturación o el metal de lo absorbido y la muestra salía invisible
  const limpio = modo === 'tela' ? { foto: null } : { foto: null, copiaDe: undefined, opac: undefined, sat: undefined, esp: undefined, alt: undefined, met: undefined, emi: undefined, filtro: undefined, sea: undefined, nota: undefined };
  ponerCambioMat(sel, { ...limpio, modo, id, tamU: P.tam_m[0], tamV: P.tam_m[1], giro: 0, offU: 0, offV: 0, tono: 0, brillo: 1, rug: P.rug, normal: 1 }).then((ok) => { if (ok) avisoH(`${nombreLegible(sel)} → ${P.nombre}`, 3); });
}
// ---- blackout (segunda cortina paralela, si el modelo la trae)
function mallasBlackout() {
  const L = CONFIG.materiales_visor?.blackout?.materiales || []; const r = [];
  if (L.length) modelo?.traverse((o) => { if (o.isMesh && materialesDe(o).some((m) => L.includes(m?.name))) r.push(o); });
  return r;
}
function alternarBlackout() {
  const M = mallasBlackout(); if (!M.length) { avisoH('Este modelo no trae cortina blackout', 3); return; }
  MAT.blackoutAbierto = !MAT.blackoutAbierto;
  for (const o of M) o.visible = !MAT.blackoutAbierto;
  avisoH(MAT.blackoutAbierto ? 'Blackout abierto' : 'Blackout cerrado', 2);
  pintarMatHTML(); dibujarVentanaMat(true);
}
// ---- escena.json: caras que tapan un vidrio (sin tocar el GLB). Se quitan del dibujo los triángulos de esa malla y material que
// caen enteros dentro de la caja (coordenadas del visor, Y arriba). La colisión no cambia.
function ocultarCarasConfig() {
  for (const q of CONFIG.materiales_visor?.ocultar_caras || []) {
    const caja = new THREE.Box3(new THREE.Vector3().fromArray(q.min), new THREE.Vector3().fromArray(q.max));
    const objetivos = [];   // por nombre de malla (si viene) o todas las mallas con ese material que toquen la caja
    modelo?.traverse((o) => {
      if (!o.isMesh || !o.geometry.index) return;
      if (q.malla && o.name !== q.malla) return;
      if (q.material && materialesDe(o)[0]?.name !== q.material) return;
      objetivos.push(o);
    });
    if (!objetivos.length) { console.warn('[material] ocultar_caras: no hay mallas para', q.malla || '', q.material || ''); continue; }
    const v = new THREE.Vector3();
    for (const o of objetivos) {
      o.updateWorldMatrix(true, false);
      const pos = o.geometry.attributes.position, idx = o.geometry.index, quedan = [];
      let fuera = 0;
      for (let t = 0; t < idx.count; t += 3) {
        let dentro = true;
        for (let k = 0; k < 3; k++) if (!caja.containsPoint(v.fromBufferAttribute(pos, idx.getX(t + k)).applyMatrix4(o.matrixWorld))) { dentro = false; break; }
        if (dentro) fuera++; else quedan.push(idx.getX(t), idx.getX(t + 1), idx.getX(t + 2));
      }
      if (!fuera) continue;
      const g = o.geometry.clone(); g.setIndex(quedan); o.geometry = g; MAT.ocultas += fuera;   // copia: la geometría del GLB no se toca
      console.info(`[material] ocultar_caras «${q.nota || q.material}»: ${fuera} triángulos de ${o.name} (${q.material || ''}) fuera del dibujo`);
    }
  }
}
// ---- exportar
function nombreFamiliaMat(id) { return (MAT.cat?.familias || []).find((f) => f.id === id)?.nombre || id || null; }
function exportarMateriales(soloDatos = false) {
  const L = Object.entries(MAT.cambios);
  if (!L.length) { if (!soloDatos) avisoH('No hay materiales cambiados que exportar', 2); return null; }
  const datos = {
    proyecto: CONFIG.revision?.proyecto || CONFIG.portada?.titulo || CONFIG.titulo, glb: CONFIG.glb, exportado: new Date().toISOString(),
    origen: 'visor_vr · herramienta Material (13 dic 2026)', catalogo: (CONFIG.materiales_visor?.carpeta || 'materiales_cc0/') + 'catalogo_cc0.json' + (MAT.cat?.proyecto ? ` (paleta del proyecto ${MAT.cat.proyecto})` : ' (CC0: ambientCG y Poly Haven)'),
    nota: 'Escala = metros por repetición (tam_u × tam_v); metros_por_uv = lo que mide 1 unidad de UV0 en el modelo (medido en la geometría del visor). Giro en grados, desplazamiento en fracciones de la repetición. Coordenadas del visor con Y arriba. La luz horneada NO cambió en el visor.',
    cambios: L.map(([nombre, c]) => {
      const g = gruposMat().get(nombre), P = c.id ? MAT.porId.get(c.id) : null, mpu = g ? metrosPorUV(g) : null;
      return {
        material_original: nombre, nombre_legible: nombreLegible(nombre), nombre_arquitecto: c.nombre || null, mallas: g ? [...g.mallas].map((o) => o.name) : [],
        de_proyecto: !MAT.locales[nombre] && !!MAT.defectos[nombre], modo: c.modo || 'pbr',
        material_nuevo: P ? { id: P.id, nombre: P.nombre, familia: P.familia, fuente: P.fuente, url: P.url, licencia: P.licencia, tam_fuente_m: P.tam_m, medida: P.medida, pieza: P.pieza || null, giro: P.giro || 0, especial: P.especial || null, repeticion: P.repeticion || 'mosaico' } : null,
        escala: { tam_u_m: c.tamU ?? P?.tam_m?.[0] ?? null, tam_v_m: c.tamV ?? P?.tam_m?.[1] ?? null, medida: mpu ? 'medida en la geometría' : 'relativa (UV sin medida)' },
        metros_por_uv: mpu ? { u: r3(mpu.u), v: r3(mpu.v) } : null,
        giro_grados: c.giro || 0, desplazamiento_uv: [c.offU || 0, c.offV || 0],
        tinte: colorTinte(c).toArray().map(r3), tono: c.tono || 0, brillo: c.brillo ?? 1, saturacion: c.sat ?? 1, rugosidad: c.rug ?? null, especular: c.esp ?? 1, metalicidad: c.met ?? null, altura: c.alt || 0, foto_propia: c.foto ? { nombre: c.fotoNombre || null, jpeg_base64: c.foto } : null, filtro_color: c.filtro || '#ffffff', opacidad: c.opac ?? 1, emision: c.emi ?? 0, color_emision: c.emiColor || '#ffffff', fuerza_normal: c.normal ?? 1, seamless: c.sea || 0,
        familia: P?.familia || MAT.familia || null, familia_nombre: nombreFamiliaMat(P?.familia || MAT.familia),
        cristal: c.modo === 'cristal' ? { ...(c.cristal || {}), opacidad: r3(1 - (c.cristal?.transp ?? 0)) } : null,
        tela: c.modo === 'tela' ? { ...(c.tela || {}), opacidad: r3(1 - (c.tela?.transp ?? 0)), trama_id: c.tela?.trama ? TRAMA_ID : null } : null,
        fecha: c.fecha || null
      };
    }),
    ocultar_caras: CONFIG.materiales_visor?.ocultar_caras || [],
    blackout: CONFIG.materiales_visor?.blackout || null
  };
  // 14 dic 2026 (Arquitecto DEC): exportar = librería nueva con el nombre del proyecto y la familia en que trabaja. El instalador
  // motor_dec/instalar_libreria_proyecto.py la da de alta en LIBRERIA_PBR_DEC/proyectos/<proyecto>/<familia>/ con sus mapas.
  const fam = nombreFamiliaMat(MAT.familia) || 'sin familia';
  datos.tipo = 'LIBRERIA_DE_PROYECTO_DEC'; datos.autoria = 'Arq. Ricardo Amán Medina Velázquez (Arquitecto DEC)';
  datos.libreria = { nombre: `${datos.proyecto} · ${fam}`, proyecto: datos.proyecto, clave: claveProy(), familia_actual: { id: MAT.familia || null, nombre: fam } };
  if (soloDatos) return datos;
  descargar(`libreria_${claveProy()}_${fam.replace(/[^\wáéíóúñÁÉÍÓÚÑ]+/g, '_')}_${sello()}.json`, JSON.stringify(datos, null, 2));
  avisoH(`Librería «${datos.libreria.nombre}»: ${L.length} materiales exportados`, 3);
}
// ---- ventana de muestras (VR): tableta a ~0.9 m, de frente, quieta mientras se usa
const _vm = new THREE.Vector3();
function alternarVentanaMat(ver) {
  const v = typeof ver === 'boolean' ? ver : !MAT.ventana.visible;
  if (v && !renderer.xr.isPresenting) { $('panelMat')?.classList.add('visible'); return; }
  MAT.ventana.visible = v;
  if (v) {
    cargarCatalogoMat().then(() => dibujarVentanaMat(true));
    const c = posCabeza(_cab), d = _vm; camara.getWorldDirection(d); d.y = 0; if (d.lengthSq() < 1e-6) d.set(0, 0, -1); d.normalize();
    MAT.ventana.position.copy(c).addScaledVector(d, 0.9); MAT.ventana.position.y = c.y - 0.12;
    MAT.ventana.lookAt(c.x, MAT.ventana.position.y, c.z);
    dibujarVentanaMat(true);
  }
}
function actualizarVentanaMat() {
  if (!MAT.ventana.visible) return;
  if (modo360 || HERR.activa !== 'material') { MAT.ventana.visible = false; return; }
  const hv = HERR.hover?.mesh === MAT.ventana ? HERR.hover.id : null;
  if (hv !== (MAT.ventana.userData.hv ?? null)) { MAT.ventana.userData.hv = hv; dibujarVentanaMat(true); }
}
function opacOrigMat(n) { const m = gruposMat().get(n) ? [...gruposMat().get(n).mats][0] : null; if (!m) return 1; if (m.userData.opacOrigDEC == null) m.userData.opacOrigDEC = m.transparent ? m.opacity : 1; return m.userData.opacOrigDEC; }
// Deslizadores: {campo, etiqueta, min, max, paso, fmt, leer, poner}
function deslizadoresMat() {
  const n = MAT.sel, c = MAT.cambios[n] || {}, P = c.id ? MAT.porId.get(c.id) : null;
  const tela = c.tela || {}, cr = c.cristal || {};
  const fmt2 = (v) => v.toFixed(2), pct = (v) => `${Math.round(v * 100)} %`;
  if (MAT.pagina === 'ajustar') return [
    { campo: 'tamU', et: 'Escala (m por pieza)', min: 0.05, max: 40, log: true, v: c.tamU ?? P?.tam_m?.[0] ?? 1, fmt: (v) => `${v.toFixed(2)} × ${((c.tamV ?? v) * (1)).toFixed(2)}` },
    { campo: 'giro', et: 'Giro (°)', min: -180, max: 180, paso: 15, v: c.giro || 0, fmt: (v) => `${Math.round(v)}°` },
    { campo: 'sea', et: 'Seamless (sin efecto mosaico)', min: 0, max: 1, v: c.sea ?? (RE_MURO_LISO.test(n || '') ? 1 : 0), fmt: (v) => (v < 0.01 ? 'mosaico' : `${Math.round(v * 100)} %`) },
    { campo: 'offU', et: 'Desplazamiento U', min: -0.5, max: 0.5, v: c.offU || 0, fmt: fmt2 },
    { campo: 'offV', et: 'Desplazamiento V', min: -0.5, max: 0.5, v: c.offV || 0, fmt: fmt2 },
    { campo: 'tono', et: 'Tono (frío ↔ cálido)', min: -1, max: 1, v: c.tono || 0, fmt: fmt2 },
    { campo: 'brillo', et: 'Brillo', min: 0.3, max: 3, log: true, v: c.brillo ?? 1, fmt: fmt2 },
    { campo: 'sat', et: 'Saturación (menos ↔ más color)', min: 0, max: 1.5, v: c.sat ?? 1, fmt: pct },
    { campo: 'rug', et: 'Rugosidad (roughness)', min: 0, max: 1, v: c.rug ?? P?.rug ?? (gruposMat().get(n) ? [...gruposMat().get(n).mats][0]?.roughness : null) ?? 0.6, fmt: fmt2 },
    { campo: 'esp', et: 'Especular (specular)', min: 0, max: 2, v: c.esp ?? 1, fmt: fmt2 },
    { campo: 'met', et: 'Metalicidad (metalness)', min: 0, max: 1, v: c.met ?? P?.metal ?? (gruposMat().get(n) ? [...gruposMat().get(n).mats][0]?.userData.metalOrigDEC ?? [...gruposMat().get(n).mats][0]?.metalness : null) ?? 0, fmt: fmt2 },
    { campo: 'emi', et: 'Emisión (brillo propio)', min: 0, max: 3, v: c.emi ?? 0, fmt: fmt2 },
    { campo: 'opac', et: 'Opacidad (← transparente · opaco →)', min: 0.02, max: 1, v: c.opac ?? opacOrigMat(n), fmt: pct },   // arranca en la opacidad real (visillo 10 %), no en 100 %: si no, al tocarlo se borraba (14 dic 2026)
    { campo: 'normal', et: 'Fuerza del normal', min: 0, max: 2.5, v: c.normal ?? 1, fmt: fmt2 },
    { campo: 'alt', et: 'Altura (height): profundidad de juntas y relieve', min: 0, max: 1, v: c.alt || 0, fmt: pct }];
  if (MAT.pagina === 'cristal') return [
    { campo: 'cristal.transp', et: 'Transparencia', min: 0, max: 1, v: cr.transp ?? 0.9, fmt: pct },
    { campo: 'cristal.reflejo', et: 'Reflejo', min: 0, max: 1.5, v: cr.reflejo ?? 0.9, fmt: fmt2 },
    { campo: 'cristal.rug', et: 'Rugosidad (esmerilado)', min: 0, max: 1, v: cr.rug ?? 0.03, fmt: fmt2 }];
  if (MAT.pagina === 'tela') return [
    { campo: 'tela.transp', et: 'Transparencia (ver a través)', min: 0, max: 0.95, v: tela.transp ?? 0.7, fmt: pct },
    { campo: 'tela.luz', et: 'Paso de luz (translucidez)', min: 0, max: 1, v: tela.luz ?? 0.5, fmt: pct },
    { campo: 'tela.escala', et: 'Escala de la trama (m)', min: 0.05, max: 1, log: true, v: tela.escala ?? 0.27, fmt: fmt2 },
    { campo: 'rug', et: 'Rugosidad', min: 0, max: 1, v: c.rug ?? 0.9, fmt: fmt2 }];
  return [];
}
function valorDeslizador(d, f) {
  f = THREE.MathUtils.clamp(f, 0, 1);
  let v = d.log ? Math.exp(Math.log(d.min) + f * (Math.log(d.max) - Math.log(d.min))) : d.min + f * (d.max - d.min);
  if (d.campo === 'giro') v = Math.round(v);   // fino: de grado en grado (los botones ± saltan 15°)
  return v;
}
function fraccionDeslizador(d) { return d.log ? (Math.log(d.v) - Math.log(d.min)) / (Math.log(d.max) - Math.log(d.min)) : (d.v - d.min) / (d.max - d.min); }
function ponerCampoMat(campo, v) {
  const n = MAT.sel; if (!n) return;
  const c = MAT.cambios[n] || { modo: MAT.pagina === 'cristal' ? 'cristal' : MAT.pagina === 'tela' ? 'tela' : 'pbr' };
  if (campo.startsWith('cristal.')) return ponerCambioMat(n, { modo: 'cristal', cristal: { ...PRESETS_CRISTAL.vidrio_claro_templado, ...(c.cristal || {}), [campo.slice(8)]: v } });
  if (campo.startsWith('tela.')) return ponerCambioMat(n, { modo: 'tela', tela: { ...PRESETS_TELA.tul_transparente, ...(c.tela || {}), [campo.slice(5)]: v } });
  const parcial = { [campo]: v };
  if (campo === 'tamU') { const P = c.id ? MAT.porId.get(c.id) : null; const r = (c.tamV ?? P?.tam_m?.[1] ?? v) / (c.tamU ?? P?.tam_m?.[0] ?? v); parcial.tamV = v * (r || 1); }
  if (!c.modo) parcial.modo = 'pbr';
  return ponerCambioMat(n, parcial);
}
// Lienzo de la tableta
function botonesVentanaMat() {
  const b = [{ id: 'cerrar', x: VENT_W - 110, y: 18, w: 90, h: 64 }];
  ['muestras', 'ajustar', 'cristal', 'tela'].forEach((p, i) => b.push({ id: `pag:${p}`, x: 24 + i * 290, y: 100, w: 276, h: 68 }));
  b.push({ id: 'original', x: 24, y: 800, w: 270, h: 76 }, { id: 'todo', x: 306, y: 800, w: 270, h: 76 }, { id: 'exportar', x: 588, y: 800, w: 270, h: 76 });
  if (mallasBlackout().length) b.push({ id: 'blackout', x: 870, y: 800, w: 306, h: 76 });
  if (MAT.pagina === 'muestras') {
    (MAT.cat?.familias || []).forEach((f, i) => b.push({ id: `fam:${f.id}`, x: 24 + i * 192, y: 186, w: 182, h: 58 }));
    (MAT.cat?.materiales || []).filter((m) => m.familia === MAT.familia).forEach((m, i) => b.push({ id: `mue:${m.id}`, x: 24 + (i % 6) * 192, y: 262 + Math.floor(i / 6) * 262, w: 182, h: 250 }));
  } else {
    let y = 186;
    if (MAT.pagina === 'ajustar') {
      [['tam:0.6x1.2', '0.60 × 1.20'], ['tam:0.6x0.6', '0.60 × 0.60'], ['tam:1.2x1.2', '1.20 × 1.20'], ['tam:fuente', 'De la fuente']].forEach(([id], i) => b.push({ id, x: 330 + i * 214, y, w: 204, h: 54 }));
      y += 66;
    }
    if (MAT.pagina === 'cristal') {
      Object.keys(PRESETS_CRISTAL).forEach((k, i) => b.push({ id: `pc:${k}`, x: 24 + i * 288, y, w: 278, h: 58 })); y += 70;
      TINTES_VIDRIO.forEach(([k], i) => b.push({ id: `tv:${k}`, x: 330 + i * 160, y, w: 150, h: 54 }));
      b.push({ id: 'doble', x: 980, y, w: 196, h: 54 }); y += 66;
      if (!ES_VISOR_VR) { b.push({ id: 'transm', x: 330, y, w: 600, h: 54 }); y += 66; }
    }
    if (MAT.pagina === 'tela') {
      Object.keys(PRESETS_TELA).forEach((k, i) => b.push({ id: `pt:${k}`, x: 24 + i * 288, y, w: 278, h: 58 })); y += 70;
      COLORES_TELA.forEach(([k], i) => b.push({ id: `ct:${k}`, x: 24 + i * 192, y, w: 182, h: 54 })); y += 66;
      b.push({ id: 'trama', x: 24, y, w: 370, h: 54 }, { id: 'texorig', x: 406, y, w: 370, h: 54 }); y += 66;
    }
    deslizadoresMat().forEach((d, i) => {
      const yy = y + i * 70;
      b.push({ id: `menos:${d.campo}`, x: 330, y: yy, w: 64, h: 56 }, { id: `sl:${d.campo}`, x: 404, y: yy, w: 560, h: 56 }, { id: `mas:${d.campo}`, x: 974, y: yy, w: 64, h: 56 });
    });
  }
  return b;
}
function dibujarVentanaMat(forzar) {
  if (!MAT.ventana.visible && !forzar) return;
  const c = MAT.cambios[MAT.sel] || {};
  const firma = [MAT.sel, MAT.pagina, MAT.familia, JSON.stringify(c), MAT.ventana.userData.hv, !!MAT.cat, MAT.minis.size, MAT.blackoutAbierto].join('|');
  if (firma === MAT.firma) return;
  MAT.firma = firma;
  const { ctx, lienzo, tex } = MAT.ventana.userData, W = lienzo.width, H = lienzo.height, hov = MAT.ventana.userData.hv;
  const B = botonesVentanaMat(); MAT.ventana.userData.botones = B;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = 'rgba(17,18,20,0.9)'; ctx.beginPath(); ctx.roundRect(2, 2, W - 4, H - 4, 30); ctx.fill();
  ctx.fillStyle = COLOR_HERR; ctx.fillRect(28, 26, 10, 44);
  ctx.fillStyle = '#f4f1ea'; ctx.font = '600 38px system-ui, sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  ctx.fillText(MAT.sel ? `Material: ${nombreLegible(MAT.sel)}` : 'Material: apunta a una superficie', 54, 48, W - 200);
  const P = c.id ? MAT.porId.get(c.id) : null;
  ctx.fillStyle = '#b9b3a7'; ctx.font = '400 24px system-ui, sans-serif';
  ctx.fillText(c.modo ? `${c.modo === 'cristal' ? 'Cristal' : c.modo === 'tela' ? 'Tela / cortina' : 'PBR'}${P ? ' · ' + P.nombre + ' · ' + P.fuente + ' · CC0' : ''}` : 'Original del GLB', 54, 84, W - 200);
  const sliders = Object.fromEntries(deslizadoresMat().map((d) => [d.campo, d]));
  for (const b of B) {
    const [tipo, val] = b.id.split(/:(.+)/);
    if (tipo === 'mue') {
      const m = MAT.porId.get(val), img = MAT.minis.get(val), sel = c.id === val;
      ctx.fillStyle = sel ? COLOR_HERR : hov === b.id ? 'rgba(201,178,138,0.42)' : 'rgba(255,255,255,0.08)';
      ctx.beginPath(); ctx.roundRect(b.x, b.y, b.w, b.h, 14); ctx.fill();
      if (img?.complete && img.naturalWidth) ctx.drawImage(img, b.x + 11, b.y + 10, 160, 160);
      else if (m) { cargarMini(m); ctx.fillStyle = '#555'; ctx.fillRect(b.x + 11, b.y + 10, 160, 160); }
      ctx.fillStyle = '#f4f1ea'; ctx.font = '500 21px system-ui, sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
      escribirLineas(ctx, m?.nombre || val, b.x + 10, b.y + 178, b.w - 20, 24, 3);
      continue;
    }
    if (tipo === 'sl') {
      const d = sliders[val]; if (!d) continue;
      ctx.fillStyle = '#ecebe7'; ctx.font = '500 25px system-ui, sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      ctx.fillText(d.et, 26, b.y + b.h / 2, 296);
      ctx.fillStyle = 'rgba(255,255,255,0.14)'; ctx.beginPath(); ctx.roundRect(b.x, b.y + b.h / 2 - 6, b.w, 12, 6); ctx.fill();
      const f = THREE.MathUtils.clamp(fraccionDeslizador(d), 0, 1);
      ctx.fillStyle = COLOR_HERR; ctx.beginPath(); ctx.roundRect(b.x, b.y + b.h / 2 - 6, b.w * f, 12, 6); ctx.fill();
      ctx.fillStyle = hov === b.id ? '#fff' : '#e9e2d4'; ctx.beginPath(); ctx.arc(b.x + b.w * f, b.y + b.h / 2, hov === b.id ? 22 : 18, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#f4f1ea'; ctx.textAlign = 'left'; ctx.fillText(d.fmt(d.v), 1050, b.y + b.h / 2, 140);
      continue;
    }
    let texto = b.id, activo = false;
    if (tipo === 'cerrar') texto = '×';
    else if (tipo === 'pag') { texto = { muestras: 'Muestras', ajustar: 'Ajustar', cristal: 'Cristal', tela: 'Tela / cortina' }[val]; activo = MAT.pagina === val; }
    else if (tipo === 'fam') { texto = MAT.cat.familias.find((f) => f.id === val)?.nombre; activo = MAT.familia === val; }
    else if (tipo === 'original') texto = 'Regresar original';
    else if (tipo === 'todo') texto = 'Regresar todo';
    else if (tipo === 'exportar') texto = 'Guardar cambios';
    else if (tipo === 'blackout') texto = MAT.blackoutAbierto ? 'Cerrar blackout' : 'Abrir blackout';
    else if (tipo === 'tam') texto = val === 'fuente' ? 'De la fuente' : val.replace('x', ' × ');
    else if (tipo === 'pc') { texto = PRESETS_CRISTAL[val].nombre; activo = c.modo === 'cristal' && c.cristal?.preset === val; }
    else if (tipo === 'tv') { texto = val; activo = c.cristal?.color === TINTES_VIDRIO.find((t) => t[0] === val)[1]; }
    else if (tipo === 'doble') { texto = c.cristal?.doble === false ? 'Una cara' : 'Doble cara'; activo = c.cristal?.doble !== false; }
    else if (tipo === 'transm') { texto = c.cristal?.transmision ? 'PC: transmisión real (IOR 1.5) sí' : 'PC: transmisión real (IOR 1.5) no'; activo = !!c.cristal?.transmision; }
    else if (tipo === 'pt') { texto = PRESETS_TELA[val].nombre; activo = c.modo === 'tela' && c.tela?.preset === val; }
    else if (tipo === 'ct') { texto = val; activo = (c.tela?.color || null) === COLORES_TELA.find((t) => t[0] === val)[1]; }
    else if (tipo === 'trama') { texto = c.tela?.trama ? 'Trama (alfa del tejido): sí' : 'Trama (alfa del tejido): no'; activo = !!c.tela?.trama; }
    else if (tipo === 'texorig') { texto = c.id ? 'Textura: catálogo (quitar)' : 'Textura: la original'; activo = !c.id; }
    else if (tipo === 'menos') texto = val === 'giro' ? '−15' : '−';
    else if (tipo === 'mas') texto = val === 'giro' ? '+15' : '+';
    botonLienzo(ctx, b, texto, activo, hov === b.id, tipo === 'pag' ? 30 : 24);
  }
  if (MAT.pagina === 'muestras' && !MAT.cat) { ctx.fillStyle = '#ecebe7'; ctx.font = '500 30px system-ui'; ctx.textAlign = 'left'; ctx.fillText('Cargando catálogo…', 40, 300); }
  if (MAT.pagina === 'ajustar') {
    const g = MAT.sel && gruposMat().get(MAT.sel), mpu = g && metrosPorUV(g);
    ctx.fillStyle = '#b9b3a7'; ctx.font = '400 22px system-ui'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.fillText(mpu ? `UV0: ${mpu.u.toFixed(2)} × ${mpu.v.toFixed(2)} m por unidad (medido)` : 'UV0 sin medida: escala relativa', 26, 213, 300);
  }
  ctx.fillStyle = '#9d978b'; ctx.font = '400 20px system-ui'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  ctx.fillText('La luz horneada no cambia; el rebote será el del material anterior hasta hornear el cambio aprobado', 26, 778, W - 52);
  tex.needsUpdate = true;
}
function cargarMini(m) {
  if (MAT.minis.has(m.id)) return;
  const img = new Image(); img.crossOrigin = 'anonymous';
  img.onload = () => { MAT.firma = ''; dibujarVentanaMat(); pintarMatHTML(true); };
  img.src = m.miniURL || carpetaMat() + `${m.id}/${m.mini}`;
  MAT.minis.set(m.id, img);
}
function clicVentanaMat(id, uv) {
  if (!id) return;
  const [tipo, val] = id.split(/:(.+)/);
  const n = MAT.sel, c = MAT.cambios[n] || {};
  const necesitaSel = !['cerrar', 'pag', 'fam', 'todo', 'exportar', 'blackout'].includes(tipo);
  if (necesitaSel && !n) { avisoH('Primero apunta a una superficie para leer su material', 3); return; }
  if (tipo === 'renombrar') {
    const limpio = String(val || '').trim().slice(0, 80);
    ponerCambioMat(n, { nombre: limpio || null }).then(() => { pintarMatHTML(true); avisoH(limpio ? `Material renombrado: ${limpio}` : 'Nombre original', 3); });
    return;
  }
  switch (tipo) {
    case 'cerrar': MAT.ventana.visible = false; break;
    case 'pag': MAT.pagina = val; break;
    case 'fam': MAT.familia = val; break;
    case 'mue': elegirMuestra(val); break;
    case 'original': regresarMaterial(n); break;
    case 'todo': regresarTodoMaterial(); break;
    case 'exportar': guardarTodo(); break;
    case 'blackout': alternarBlackout(); break;
    case 'tam': {
      const P = c.id ? MAT.porId.get(c.id) : null;
      const [u, v] = val === 'fuente' ? (P?.tam_m || [1, 1]) : val.split('x').map(Number);
      ponerCambioMat(n, { tamU: u, tamV: v, modo: c.modo || 'pbr' }); break;
    }
    case 'pc': ponerCambioMat(n, { modo: 'cristal', cristal: { ...PRESETS_CRISTAL[val], preset: val, transmision: c.cristal?.transmision } }); break;
    case 'tv': ponerCampoMat('cristal.color', TINTES_VIDRIO.find((t) => t[0] === val)[1]); break;
    case 'doble': ponerCampoMat('cristal.doble', c.cristal?.doble === false); break;
    case 'transm': ponerCampoMat('cristal.transmision', !c.cristal?.transmision); break;
    case 'pt': ponerCambioMat(n, { modo: 'tela', tela: { ...(c.tela || {}), ...PRESETS_TELA[val], preset: val, escala: c.tela?.escala ?? 0.27, color: c.tela?.color ?? null }, rug: PRESETS_TELA[val].rug }); break;
    case 'ct': ponerCampoMat('tela.color', COLORES_TELA.find((t) => t[0] === val)[1]); break;
    case 'trama': ponerCampoMat('tela.trama', !c.tela?.trama); break;
    case 'texorig': ponerCambioMat(n, c.id ? { id: null } : { id: TRAMA_ID, tamU: 0.27, tamV: 0.27 }); break;
    case 'menos': case 'mas': {
      const d = deslizadoresMat().find((q) => q.campo === val); if (!d) break;
      const s = tipo === 'mas' ? 1 : -1;
      let v = d.campo === 'giro' ? d.v + s * 15 : d.log ? d.v * (s > 0 ? 1.1 : 1 / 1.1) : d.v + s * (d.max - d.min) / 40;
      ponerCampoMat(d.campo, THREE.MathUtils.clamp(v, d.min, d.max)); break;
    }
    case 'sl': {
      const d = deslizadoresMat().find((q) => q.campo === val), b = MAT.ventana.userData.botones.find((q) => q.id === id);
      if (d && b && uv) ponerCampoMat(d.campo, valorDeslizador(d, (uv.x * VENT_W - b.x) / b.w));
      break;
    }
    default: break;
  }
  pintarMatHTML(); dibujarVentanaMat(true);
}
let _slUlt = '';
function arrastrarDeslizadorMat(ui) {
  const k = `${ui.id}|${Math.round(ui.uv.x * 400)}`; if (k === _slUlt) return;   // solo si se movió (~3 px)
  _slUlt = k; clicVentanaMat(ui.id, ui.uv);
}
// ---- panel de la PC (HTML), a la derecha
function prepararPanelMatHTML() {
  const css = document.createElement('style');
  css.textContent = `
  #panelMat { position: absolute; right: 16px; top: 70px; width: min(360px, calc(100vw - 32px)); max-height: calc(100% - 160px); overflow: auto;
    background: rgba(20,21,24,0.92); border: 1px solid var(--borde); border-radius: 14px; padding: 12px; display: none; pointer-events: auto; z-index: 12; font-size: 13px; }
  #panelMat.visible { display: block; }
  #panelMat h3 { margin: 0 0 6px; font-size: 12px; letter-spacing: .14em; text-transform: uppercase; color: var(--acento); font-weight: 600; display: flex; gap: 8px; align-items: center; }
  #panelMat h3 span { flex: 1; }
  #panelMat button { padding: 6px 9px; font-size: 12px; border-radius: 9px; }
  #panelMat button.activo { background: var(--naranja); border-color: var(--naranja); color: #fff; }
  #panelMat .pest, #panelMat .fila { display: flex; flex-wrap: wrap; gap: 5px; margin: 6px 0; }
  #panelMat .rejillaM { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; margin: 6px 0; }
  #panelMat .mue { border: 1px solid var(--borde); border-radius: 9px; padding: 4px; cursor: pointer; background: rgba(255,255,255,.04); }
  #panelMat .mue.activo { border-color: var(--naranja); background: rgba(187,85,47,.3); }
  #panelMat .mue img { width: 100%; aspect-ratio: 1; display: block; border-radius: 6px; }
  #panelMat .mue small { display: block; font-size: 10.5px; line-height: 1.2; margin-top: 3px; color: var(--texto); }
  #panelMat label.sl { display: grid; grid-template-columns: 1fr 64px; gap: 2px 8px; margin: 6px 0; align-items: center; }
  #panelMat label.sl input { grid-column: 1 / 3; width: 100%; }
  #panelMat .nota { color: var(--tenue); font-size: 11px; margin: 8px 0 4px; }
  #panelMat #matNombre { color: var(--texto); font-weight: 600; font-size: 14px; margin: 2px 0; word-break: break-word; }
  #panelMat #matFuente { color: var(--tenue); font-size: 11px; }`;
  document.head.appendChild(css);
  const p = document.createElement('div'); p.id = 'panelMat';
  p.innerHTML = `<h3><span>Material</span><button id="btnCerrarMat">Cerrar</button></h3>
    <div id="matNombre">Clic sobre una superficie para leer su material</div><div id="matFuente"></div>
    <div class="pest" id="matPest"></div><div id="matCuerpo"></div>
    <div class="fila"><button data-mat="original">Regresar original</button><button data-mat="todo">Regresar todo</button><button data-mat="exportar">Guardar cambios</button><button data-mat="blackout" id="btnBlackout" hidden>Blackout</button></div>
    <div class="nota">La luz horneada no cambia; el rebote será el del material anterior hasta hornear el cambio aprobado.</div>`;
  $('hud').appendChild(p);
  ['keydown', 'keyup', 'pointerdown', 'click', 'wheel', 'touchstart'].forEach((t) => p.addEventListener(t, (e) => e.stopPropagation(), { passive: true }));
  $('btnCerrarMat').onclick = () => p.classList.remove('visible');
  // 14 dic 2026 (Arquitecto DEC): doble clic sobre el nombre para cambiarlo; Enter guarda, Esc cancela
  const nm = $('matNombre'); nm.title = 'Doble clic para cambiarle el nombre';
  nm.ondblclick = () => {
    const n = MAT.sel; if (!n) return; nm.contentEditable = 'true'; nm.textContent = nombreLegible(n); nm.focus();
    const r = document.createRange(); r.selectNodeContents(nm); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
    const fin = (ok) => { nm.contentEditable = 'false'; nm.onkeydown = nm.onblur = null; if (ok) clicVentanaMat('renombrar:' + nm.textContent); else pintarMatHTML(true); };
    nm.onkeydown = (e) => { e.stopPropagation(); if (e.key === 'Enter') { e.preventDefault(); fin(true); } else if (e.key === 'Escape') fin(false); };
    nm.onblur = () => fin(true);
  };
  p.querySelectorAll('[data-mat]').forEach((b) => (b.onclick = () => clicVentanaMat({ original: 'original', todo: 'todo', exportar: 'exportar', blackout: 'blackout' }[b.dataset.mat])));
}
let _firmaHTML = '';
// 14 dic 2026 (Arquitecto DEC: «el filtro de color, cuando le doy un clic se desaparece; debería ser con un clic sostenido para poder
// recorrer los colores»). El selector nativo se cerraba porque cada cambio redibuja el panel. Ahora es una paleta dentro del panel:
// se mantiene el clic y se arrastra (horizontal = tono, vertical = de claro a intenso); mientras se arrastra el panel no se redibuja.
function padColor(valor, alCambiar) {
  const W = 220, H = 64, d = document.createElement('div'); d.style.cssText = 'display:flex;gap:8px;align-items:center';
  const cv = document.createElement('canvas'); cv.width = W; cv.height = H; cv.style.cssText = `width:${W}px;height:${H}px;border-radius:6px;cursor:crosshair;touch-action:none;border:1px solid #555`;
  const mu = document.createElement('span'); mu.style.cssText = 'width:30px;height:30px;border-radius:6px;border:1px solid #555;display:inline-block';
  const x = cv.getContext('2d');
  for (let i = 0; i < W; i++) { const gr = x.createLinearGradient(0, 0, 0, H); const h = i / W * 360; gr.addColorStop(0, `hsl(${h},25%,90%)`); gr.addColorStop(0.5, `hsl(${h},70%,55%)`); gr.addColorStop(1, `hsl(${h},70%,18%)`); x.fillStyle = gr; x.fillRect(i, 0, 1, H); }
  const gris = x.createLinearGradient(0, 0, 0, H); gris.addColorStop(0, '#e6e6e6'); gris.addColorStop(1, '#2e2e2e'); x.fillStyle = gris; x.fillRect(W - 14, 0, 14, H);   // columna de grises (sin blanco ni negro puros)
  const pinta = (hex) => { mu.style.background = hex; };
  pinta(valor);
  let pend = null, raf = 0;
  const leer = (e) => { const r = cv.getBoundingClientRect(); const px = Math.min(W - 1, Math.max(0, (e.clientX - r.left) * W / r.width)), py = Math.min(H - 1, Math.max(0, (e.clientY - r.top) * H / r.height));
    const q = x.getImageData(px | 0, py | 0, 1, 1).data; return '#' + [q[0], q[1], q[2]].map((v) => v.toString(16).padStart(2, '0')).join(''); };
  const mover = (e) => { const hex = leer(e); pinta(hex); pend = hex; if (!raf) raf = setTimeout(() => { raf = 0; if (pend) alCambiar(pend); pend = null; }, 40); };
  let mio = false;
  cv.addEventListener('pointerdown', (e) => { e.preventDefault(); e.stopPropagation(); try { cv.setPointerCapture(e.pointerId); } catch (_) {} mio = true; MAT.arrastrandoColor = true; mover(e); });
  cv.addEventListener('pointermove', (e) => { if (mio && MAT.arrastrandoColor) mover(e); });
  const fin = (e) => { if (!mio) return; mio = false; MAT.arrastrandoColor = false; try { cv.releasePointerCapture(e.pointerId); } catch (_) {} setTimeout(() => pintarMatHTML(true), 50); };
  cv.addEventListener('pointerup', fin); cv.addEventListener('pointercancel', fin);
  d.append(cv, mu); return d;
}
function pintarMatHTML(forzar) {
  const p = $('panelMat'); if (!p) return;
  if (MAT.arrastrandoColor) return;
  const n = MAT.sel, c = MAT.cambios[n] || {}, P = c.id ? MAT.porId.get(c.id) : null;
  const firma = [n, MAT.pagina, MAT.familia, JSON.stringify(c), !!MAT.cat, MAT.blackoutAbierto].join('|');
  if (!forzar && firma === _firmaHTML) return;
  _firmaHTML = firma;
  $('matNombre').textContent = n ? `${nombreLegible(n)}  (${n})` : 'Clic sobre una superficie para leer su material';
  const g = n && gruposMat().get(n), mpu = g && metrosPorUV(g);
  $('matFuente').textContent = n ? `${g?.mallas.size || 0} malla(s) · ${mpu ? `UV0 ${mpu.u.toFixed(2)} × ${mpu.v.toFixed(2)} m/unidad` : 'UV0 sin medida: escala relativa'} · ${c.modo ? (P ? `${P.nombre} · ${P.fuente} · CC0` : c.modo) : 'original del GLB'}` : '';
  const bb = $('btnBlackout'); const hayB = mallasBlackout().length > 0; bb.hidden = !hayB; if (hayB) bb.textContent = MAT.blackoutAbierto ? 'Cerrar blackout' : 'Abrir blackout';
  const pest = $('matPest'); pest.innerHTML = '';
  for (const [k, t] of [['muestras', 'Muestras'], ['ajustar', 'Ajustar'], ['cristal', 'Cristal'], ['tela', 'Tela / cortina']]) {
    const b = document.createElement('button'); b.textContent = t; b.classList.toggle('activo', MAT.pagina === k); b.onclick = () => { MAT.pagina = k; pintarMatHTML(true); dibujarVentanaMat(true); }; pest.appendChild(b);
  }
  const cu = $('matCuerpo'); cu.innerHTML = '';
  const boton = (texto, activo, fn) => { const b = document.createElement('button'); b.textContent = texto; b.classList.toggle('activo', !!activo); b.onclick = fn; return b; };
  const fila = (...h) => { const d = document.createElement('div'); d.className = 'fila'; d.append(...h); cu.appendChild(d); return d; };
  // 14 dic 2026 (Arquitecto DEC: «ya usé el gotero en el travertino y ahora lo quiero usar en el fuego y no me deja»): el gotero apaga
  // la jeringa y queda listo para chupar la SIGUIENTE superficie que toques (la que ya estaba elegida se toma con un segundo clic al botón).
  fila(boton(MAT.chupar ? 'Gotero: toca la superficie a absorber…' : MAT.gotero ? `Gotero: ${nombreLegible(MAT.gotero.copiaDe)} (otro)` : 'Gotero (absorber) · J', !!MAT.gotero || MAT.chupar, () => { if (MAT.chupar && n) { MAT.chupar = false; absorberMat(); return; } MAT.jeringa = false; MAT.chupar = true; cursorHerrMat(); avisoH('Gotero: toca la superficie que quieres absorber (Esc para cancelar)', 4); pintarMatHTML(true); }),
       boton(MAT.jeringa ? 'Jeringa: toca la superficie…' : 'Jeringa (inyectar) · K', !!MAT.jeringa, () => { if (!MAT.gotero) { avisoH('Primero absorbe un material con el gotero', 3); return; } MAT.chupar = false; MAT.jeringa = !MAT.jeringa; cursorHerrMat(); if (MAT.jeringa) avisoH('Jeringa: toca la superficie que recibe el material (Esc para cancelar)', 4); pintarMatHTML(true); }));
  if (MAT.deshacerIny) fila(boton(`Deshacer inyección en «${nombreLegible(MAT.deshacerIny.n)}» (Ctrl+Z)`, false, deshacerInyeccion));
  if ((MAT.pagina === 'ajustar' || MAT.pagina === 'muestras') && n) {   // 14 dic 2026 (Arquitecto DEC): «no hay un botón que diga subir foto»
    const inp = document.createElement('input'); inp.type = 'file'; inp.accept = 'image/*'; inp.hidden = true;
    inp.onchange = () => { const f = inp.files?.[0]; if (f) subirFotoMat(n, f); };
    const b = boton(c.foto ? `Foto: ${c.fotoNombre || 'propia'} (cambiar)` : 'Subir foto', !!c.foto, () => inp.click());
    const q = boton('Quitar foto', false, () => ponerCambioMat(n, { foto: null, fotoNombre: null }));
    const d = fila(b, inp); if (c.foto) d.append(q, boton(fotoUnica(n, c) ? 'Foto: una sola vez (cuadro / pantalla)' : 'Foto: repetida (muro / piso)', fotoUnica(n, c), () => ponerCambioMat(n, { fotoUnica: !fotoUnica(n, c) })));
    if (MAT.pagina === 'muestras') { const nota = document.createElement('div'); nota.className = 'nota'; nota.textContent = 'La foto se pone como color del material; escala, seamless, giro y demás se ajustan en «Ajustar». Para el PBR completo (relieve, rugosidad) se pasa después por el Material PBR Maker.'; cu.appendChild(nota); }
  }
  if (MAT.pagina === 'muestras') {
    if (!MAT.cat) { cu.textContent = 'Cargando catálogo…'; cargarCatalogoMat().then(() => pintarMatHTML(true)); return; }
    fila(...MAT.cat.familias.map((f) => boton(f.nombre, MAT.familia === f.id, () => { MAT.familia = f.id; pintarMatHTML(true); dibujarVentanaMat(true); })));
    const r = document.createElement('div'); r.className = 'rejillaM';
    for (const m of MAT.cat.materiales.filter((q) => q.familia === MAT.familia)) {
      const d = document.createElement('div'); d.className = 'mue'; d.classList.toggle('activo', c.id === m.id); d.title = `${m.nombre} · ${m.fuente} · CC0 · ${m.tam_m.join(' × ')} m (${m.medida})`;
      const im = document.createElement('img'); im.loading = 'lazy'; im.src = m.miniURL || carpetaMat() + `${m.id}/${m.mini}`; im.alt = m.nombre;
      const s = document.createElement('small'); s.textContent = m.nombre;
      d.append(im, s); d.onclick = () => clicVentanaMat(`mue:${m.id}`); r.appendChild(d);
    }
    cu.appendChild(r);
    return;
  }
  if (MAT.pagina === 'ajustar' && n) {   // cuadros de color: filtro sobre el material y color de la emisión
    const cuadro = (et, campo, def) => { const l = document.createElement('label'); l.style.cssText = 'display:flex;gap:8px;align-items:center';
      l.append(padColor(c[campo] || def, (hex) => ponerCampoMat(campo, hex)), document.createTextNode(et)); return l; };
    fila(cuadro('Filtro de color', 'filtro', '#ffffff'), cuadro('Color de emisión', 'emiColor', '#ffffff'), boton('Sin filtro', false, () => { ponerCampoMat('filtro', '#ffffff'); pintarMatHTML(true); }));
    fila(boton(c.uvCaja ? 'Mapeo plano: una sola pieza ✓ (quitar)' : 'Mapeo plano: una sola pieza (sin triángulos)', !!c.uvCaja, () => { ponerCampoMat('uvCaja', !c.uvCaja); avisoH(c.uvCaja ? 'Mapeo original de la pieza' : 'Mapeo plano: la textura se proyecta en metros como una sola pieza', 3); pintarMatHTML(true); }));
  }
  if (MAT.pagina === 'ajustar') fila(...[['0.6x1.2', '0.60 × 1.20'], ['0.6x0.6', '0.60 × 0.60'], ['1.2x1.2', '1.20 × 1.20'], ['fuente', 'De la fuente']].map(([k, t]) => boton(t, false, () => clicVentanaMat(`tam:${k}`))));
  if (MAT.pagina === 'cristal') {
    // 14 dic 2026 (Arquitecto DEC): el tinte del vidrio con filtro de color libre, en lugar de los botones gris / verde / bronce
    fila(...Object.entries(PRESETS_CRISTAL).filter(([k]) => k !== 'vidrio_tintado_gris').map(([k, q]) => boton(q.nombre, c.modo === 'cristal' && c.cristal?.preset === k, () => clicVentanaMat(`pc:${k}`))));
    const lt = document.createElement('label'); lt.style.cssText = 'display:flex;gap:8px;align-items:center';
    lt.append(padColor(c.cristal?.color || PRESETS_CRISTAL.vidrio_claro_templado.color, (hex) => ponerCampoMat('cristal.color', hex)), document.createTextNode('Filtro de color del vidrio (tinte): mantén el clic y recorre'));
    fila(lt, boton('Sin tinte', false, () => { ponerCampoMat('cristal.color', PRESETS_CRISTAL.vidrio_claro_templado.color); pintarMatHTML(true); }), boton(c.cristal?.doble === false ? 'Una cara' : 'Doble cara', c.cristal?.doble !== false, () => clicVentanaMat('doble')));
    if (!ES_VISOR_VR) fila(boton(`Calidad PC: transmisión real (IOR 1.5) ${c.cristal?.transmision ? 'sí' : 'no'}`, !!c.cristal?.transmision, () => clicVentanaMat('transm')));
  }
  if (MAT.pagina === 'tela') {
    fila(...Object.entries(PRESETS_TELA).map(([k, q]) => boton(q.nombre, c.modo === 'tela' && c.tela?.preset === k, () => clicVentanaMat(`pt:${k}`))));
    fila(...COLORES_TELA.map(([k, h]) => boton(k, (c.tela?.color || null) === h, () => clicVentanaMat(`ct:${k}`))));
    fila(boton(`Trama: ${c.tela?.trama ? 'sí' : 'no'}`, !!c.tela?.trama, () => clicVentanaMat('trama')), boton(c.id ? 'Textura: lino del catálogo' : 'Textura: la original', !c.id, () => clicVentanaMat('texorig')));
  }
  for (const d of deslizadoresMat()) {
    const l = document.createElement('label'); l.className = 'sl';
    const t = document.createElement('span'); t.textContent = d.et; const v = document.createElement('b'); v.textContent = d.fmt(d.v);
    const i = document.createElement('input'); i.type = 'range'; i.min = 0; i.max = 1000; i.value = Math.round(THREE.MathUtils.clamp(fraccionDeslizador(d), 0, 1) * 1000);
    i.oninput = () => { const x = valorDeslizador(d, i.value / 1000); v.textContent = d.fmt(x); ponerCampoMat(d.campo, x); };
    // 14 dic 2026 (Arquitecto DEC): el giro no es barra, son pasos fijos 0 · 15 · 30 · 45 · 60 · 90
    if (d.campo === 'giro') { const g0 = Math.round(d.v); t.textContent = `Giro: ${g0}°`; cu.appendChild(t); fila(...[0, 15, 30, 45, 60, 90].map((gr) => boton(`${gr}°`, g0 === gr, () => { ponerCampoMat('giro', gr); pintarMatHTML(true); }))); continue; }
    l.append(t, v, i); cu.appendChild(l);
  }
}
function alCambiarHerrMaterial(activa) {
  if (activa) {
    cargarCatalogoMat().then(() => { pintarMatHTML(true); dibujarVentanaMat(true); });
    if (!renderer.xr.isPresenting) $('panelMat')?.classList.add('visible');
    else alternarVentanaMat(true);
  } else {
    MAT.ventana.visible = false;
    $('panelMat')?.classList.remove('visible');
  }
}
// Arranque: caras que tapan vidrios, defaults del proyecto y lo guardado en este aparato
function prepararHerrMaterial() {
  prepararPanelMatHTML();
  const cfg = CONFIG.materiales_visor || {};
  ocultarCarasConfig();
  const grupos = gruposMat();
  for (const [nombre, d] of Object.entries(cfg.por_material || {})) {
    if (!grupos.has(nombre)) { console.warn('[material] escena.json: no está el material', nombre); continue; }
    const c = { ...d };
    if (c.modo === 'cristal') c.cristal = { ...(PRESETS_CRISTAL[c.preset] || PRESETS_CRISTAL.vidrio_claro_templado), preset: c.preset, ...(c.cristal || {}) };
    if (c.modo === 'tela') c.tela = { ...(PRESETS_TELA[c.preset] || PRESETS_TELA.tul_transparente), preset: c.preset, escala: 0.27, ...(c.tela || {}) };
    MAT.defectos[nombre] = c;
  }
  // 14 dic 2026: lo que el Arquitecto DEC guardó con «Guardar cambios» viaja en escena.json (lo pone ahí vigilar_cambios_arquitecto.py); lo de este navegador va encima
  { // por material: lo guardado en este aparato manda, pero sin perder la textura del proyecto (p. ej. Plaster 001 en muros blancos)
    const cfgA = CONFIG.materiales_arquitecto || {}, loc = leerLS(LS('materiales'), {});
    MAT.locales = { ...cfgA };
    // 14 dic 2026: SOLO la pasta de muros blancos del proyecto se hereda; todo lo demás guardado en el aparato manda tal cual
    // (antes se mezclaba cualquier material sin «id» y una textura absorbida con el gotero o una foto perdía su lugar: muro de ladrillo)
    const esPasta = (x) => x && x.id === 'acg_Plaster001' && /Plaster 001/.test(x.nota || '');
    const masNuevo = (x, y) => x?.fecha && y?.fecha && Date.parse(x.fecha) > Date.parse(y.fecha);   // el proyecto corregido después manda (granito, 14 dic)
    for (const [n, d] of Object.entries(loc)) MAT.locales[n] = masNuevo(cfgA[n], d) ? cfgA[n] : (esPasta(cfgA[n]) && d && typeof d === 'object' && !d.id && !d.copiaDe && !d.foto && d.modo !== 'cristal') ? { ...cfgA[n], ...d } : d;
  }
  // 14 dic 2026 (Arquitecto DEC: «¿por qué siguen sin salir mis cortinas?»): el visillo quedó guardado al 6 % cuando la barra de
  // opacidad arrancaba en 100 %; con la textura de lino (que trae su propio canal alfa) eso lo deja invisible. Una sola vez:
  // las cortinas/visillos con opacidad menor a 15 % regresan a su transparencia original.
  { const arr = []; for (const [k, c] of Object.entries(MAT.locales)) if (/visillo|cortina|tul|blackout/i.test(k) && c?.opac != null && c.opac < 0.15) { const { opac, ...r } = c; MAT.locales[k] = r; arr.push(nombreLegible(k)); }
    if (arr.length) { guardarCambiosMat(); setTimeout(() => avisoH(`Cortinas visibles otra vez: ${arr.join(', ')} regresó a su transparencia original (estaba casi en 0 %)`, 6), 3000); } }
  MAT.cambios = { ...MAT.defectos, ...MAT.locales };
  const conTex = Object.entries(MAT.cambios).filter(([, c]) => c?.id && c.modo !== 'cristal');
  if (conTex.length > MAX_MAT) console.warn(`[material] ${conTex.length} materiales con textura guardados; el tope es ${MAX_MAT}`);
  const necesitaCat = Object.values(MAT.cambios).some((c) => c?.id || (c?.modo === 'tela' && c.tela?.trama));
  Promise.all([necesitaCat ? cargarCatalogoMat() : null, esperarSondas()]).then(() => reaplicarCambiosMat());
  console.info(`[material] ${grupos.size} materiales en el modelo · ${Object.keys(MAT.defectos).length} del proyecto (escena.json) · ${Object.keys(MAT.locales).length} de este aparato${MAT.ocultas ? ` · ${MAT.ocultas} caras ocultas tras vidrio` : ''}`);
  const ay = $('ayuda');
  if (ay) ay.insertAdjacentHTML('beforeend', `<h3>Material (13 dic 2026)</h3><p>Quest: herramienta «Material» en el panel de la mano izquierda; gatillo o pellizco sobre una superficie lee su material y abre la
    ventana de muestras (Muestras, Ajustar, Cristal, Tela / cortina). Una muestra cambia ese material en todas las mallas que lo usan. PC: el panel «Material» de la derecha.
    Los cambios se guardan en este aparato; «Exportar materiales» baja el JSON para Blender (aplicar_materiales_blender.py).</p>`);
}

// ---------------------------------------------------------------- arranque
function prepararHerramientas() {
  if (SOLO_360) return;
  MED.lista = leerLS(LS('medidas'), []);
  MARCAS.lista = leerLS(LS('marcas'), []);
  VISTAS.arr = leerLS(LS('vistas'), []);
  TRAY.ultimaDur = leerLS(LS('trayecto_dur'), null);
  prepararHerramientasHTML();
  dibujarIcono(); dibujarPanel(true);
  pintarMedidas(); pintarMarcas();
  prepararMedirTactil();
  try { prepararHerrMaterial(); } catch (e) { console.warn('[material] no se pudo preparar:', e); }
  try { generarMinimapa(); } catch (e) { console.warn('[minimapa] no se pudo generar al cargar:', e.message); }
  prepararPWA();
  HERR.listo = true;
  window.herramientasDEC = { copiarPieza, borrarCopia, piezaPorVoz, verPieza, HERR, MED, MARCAS, MOV, MAPA, TRAY, REPRO, setHerramienta, ejecutarHerr, puntoMedida, crearMarca, exportarMarcas, guardarVista,
    alternarMinimapa, reproducirTrayecto, regresarAcomodo, aplicarGrupo, guardarAcomodo, avisoCalibracion, alternarPanelVR, dibujarPanel, panelH, tarjetaCal,
    objetoDeGolpe, renderALienzo, irDesdeMapa, generarMinimapa, golpeUIDesde, clicUI, controlDerechoHerramientas,
    MAT, seleccionarMaterial, ponerCambioMat, regresarMaterial, regresarTodoMaterial, exportarMateriales, cargarCatalogoMat, alternarBlackout, metrosPorUV, gruposMat };
  const rep = PARAMS.get('reproducir');
  if (rep) setTimeout(() => cargarTrayectoURL(rep).then((d) => reproducirTrayecto(d, PARAMS.get('grabar') !== '0'))
    .catch((e) => UI.aviso(`No se pudo leer el trayecto: ${e.message}`, 5000)), 1200);
  console.info('[herramientas] listas ·', MED.lista.length, 'medidas ·', MARCAS.lista.length, 'marcas ·', MOV.grupos.length, 'piezas móviles ·', VOZ ? 'con dictado' : 'sin dictado');
}
