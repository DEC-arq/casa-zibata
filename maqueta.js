// Maqueta del presentador: el modelo ligero visto desde afuera, con cortes por nivel y sol según la hora.
// Orientación real: la fachada principal (lado de la calle, −Y del modelo) mira a ~145° (SE). Lat 20.59.
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';   // 9 dic 2026: maqueta con el modelo horneado del recorrido
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
// 18 dic: oclusión ambiental (sombra suave en rincones y aleros) para que la maqueta en vivo se acerque al render de Blender
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { mergeGeometries, toCreasedNormals } from 'three/addons/utils/BufferGeometryUtils.js';

export function iniciar(THREE, cont, D, estado) {
  const M = D.maqueta || {};
  // 7 dic 2026 (David: «no se pudo cargar» en su Galaxy Tab S8 Ultra): el modelo completo pide ~1 GB de texturas en la tarjeta.
  // Tablets y celulares (pantalla táctil) abren la versión móvil: texturas de 256 px en WebP y muebles aligerados (~16 MB, ~130 MB en la tarjeta).
  // ?modelo=completo / ?modelo=movil fuerza una u otra. Si la elegida falla, se intenta la otra.
  const PIDE = new URLSearchParams(location.search).get('modelo');
  const MOVIL = PIDE ? PIDE === 'movil' : matchMedia('(pointer: coarse)').matches && !matchMedia('(pointer: fine)').matches;
  // 9 dic 2026 (David: «desde la maqueta se ve muy gacho… en el recorrido se ve bien»): si datos.json trae maqueta.horneada, la maqueta
  // carga EL MISMO glb horneado del recorrido con sus lightmaps (luz ya incluida). Sin luz de tiempo real en lo horneado.
  const HORN = M.horneada || (window.__vector ? M.horneada_vector : null) || null;   // 28 dic: botón Vectorización
  const GLB_COMPLETO = HORN ? HORN.glb : ((location.hostname === 'localhost' && M.glb_local) || M.glb || 'mallorca_maqueta.glb');
  const GLB = HORN ? HORN.glb : (MOVIL && M.glb_movil ? M.glb_movil : GLB_COMPLETO);
  const CORTES = M.cortes || { pb: 2.3, pa: 5.1 };
  const AZ_FACHADA = M.azimut_fachada ?? 145, LAT = M.latitud ?? 20.59;
  const ren = new THREE.WebGLRenderer({ antialias: true, alpha: false, stencil: true });   // 12 dic 2026: stencil para el relleno negro de lo cortado (desde r163 three lo trae apagado)
  ren.setPixelRatio(Math.min(2, devicePixelRatio)); ren.outputColorSpace = THREE.SRGBColorSpace;
  ren.toneMapping = THREE.ACESFilmicToneMapping; ren.toneMappingExposure = HORN?.exposicion ?? 1.0;
  ren.shadowMap.enabled = true; ren.shadowMap.type = THREE.PCFSoftShadowMap;
  ren.localClippingEnabled = true;
  cont.appendChild(ren.domElement);
  const esc = new THREE.Scene();
  // 16 dic 2026, ronda final de interfaz: fondo y piso del MISMO tono liso → sin línea de horizonte curva (antes: disco + degradado). Sin costo.
  const TONO_FONDO = 0xebe8e2, FONDO = new THREE.Color(TONO_FONDO);
  esc.background = FONDO;
  const cam = new THREE.PerspectiveCamera(35, 1, 0.05, 400);
  // David, 18 nov 19:14: «no me deja acercarme al comedor». Sin tope de acercamiento ni choques: el zoom va hacia donde
  // apunta el dedo o el ratón y puede atravesar muros; doble toque en un punto lo vuelve el centro de giro.
  const ctl = new OrbitControls(cam, ren.domElement); ctl.enableDamping = true; ctl.minPolarAngle = 0.01; ctl.maxPolarAngle = Math.PI - 0.01;   // David, 18 nov noche: poder ver el plafón desde adentro
  ctl.zoomToCursor = true; ctl.screenSpacePanning = true; ctl.minDistance = 0.3;
  const hemi = new THREE.HemisphereLight(0xf4f1ea, 0xb8b2a6, 1.7); esc.add(hemi);   // 8 dic: con normales planas las caras a la sombra quedaban grises; más relleno (David: blanco, bajo contraste)
  const sol = new THREE.DirectionalLight(0xfff1dc, 2.6); sol.castShadow = true; sol.shadow.mapSize.set(2048, 2048); sol.shadow.bias = -0.0004;
  esc.add(sol); esc.add(sol.target);
  const piso = new THREE.Mesh(new THREE.CircleGeometry(300, 64), new THREE.MeshBasicMaterial({ color: TONO_FONDO, toneMapped: false })   /* 16 dic: piso neutro del mismo tono que el horizonte del fondo (sin costo) */);
  piso.rotation.x = -Math.PI / 2; piso.position.y = -0.06; piso.receiveShadow = true; esc.add(piso);
  const corte = new THREE.Plane(new THREE.Vector3(0, -1, 0), 1000);
  // ✂ Corte (David, 18 nov): planos verticales a lo largo (normal X) y a lo ancho (normal Z). Se queda lo que está del lado de la calle / del frente de la cámara inicial.
  const corteL = new THREE.Plane(new THREE.Vector3(-1, 0, 0), 1000), corteT = new THREE.Plane(new THREE.Vector3(0, 0, -1), 1000);
  // 📦 Caja de corte (David, 30 nov 2026): se queda solo lo que está dentro de un cubo (p. ej. la escalera). 6 planos hacia adentro;
  // apagados con constante 1000. Orden: x0, x1, y0, y1, z0, z1 (coordenadas de three: x = X, y = altura, z = −Y del modelo).
  const CAJA = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].map((n) => new THREE.Plane(new THREE.Vector3(...n), 1000));
  // ✂ Corte 2D / sección (30 nov 2026): plano del corte + dos laterales que recortan a lo largo de la línea marcada en la planta
  const SEC = [0, 1, 2].map(() => new THREE.Plane(new THREE.Vector3(1, 0, 0), 1000));
  // Niveles (David, 30 nov 2026): ver todos o un solo nivel en la caja y en el corte. Piso y techo del rango, en altura de three.
  const NIV = [new THREE.Plane(new THREE.Vector3(0, 1, 0), 1000), new THREE.Plane(new THREE.Vector3(0, -1, 0), 1000)];
  const PLANOS = [corte, corteL, corteT, ...CAJA, ...SEC, ...NIV];
  const DEPTH_SIN_CORTE = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, side: THREE.DoubleSide });   // sombras de la casa completa (sin cortes)
  // ■ Lo cortado en negro sólido (12 dic 2026, David: «los muros cortados se ven parte negros y parte translúcidos o huecos»).
  // Antes: al cortar, todo pasaba a FrontSide y una «tapa» BackSide negra (copia de la malla) solo en piezas > 1.2 m. El export de Archicad
  // trae muros y losas partidos en piezas por material (cada pieza abierta), sólidos encimados (losa + trabe + muro) y caras faltantes:
  // las piezas chicas quedaban huecas y donde un sólido se mete en otro se veía su cara blanca. Ahora, dos capas:
  //  1) toda cara trasera visible se pinta negra en el propio shader (sin dibujar nada dos veces; respaldo para mallas abiertas);
  //  2) relleno con stencil por cada plano de corte activo, solo con los sólidos CERRADOS (≥ 0.9 m o cajas simples ≥ 0.4 m): un plano negro
  //     justo sobre el corte donde el rayo nace dentro de un sólido. Tapa parejo losas, trabes y muros aunque se encimen.
  //     Los sólidos cerrados se buscan en un Worker al cargar (no traba la página). Mallas abiertas NO entran: rompen la cuenta par/impar.
  const UPROF = { value: 40 }, UPROF_M = { value: 40 };
  const esObra = (o) => { for (let x = o; x; x = x.parent) if (/^(WallStandardCase|Wall|Slab|Beam|Column|Roof|Stair)\|/.test(x.name || '')) return true; return false; };
  const COLOR_CORTE = 0x302e2c, K_CORTE = 'uColCorte';   // 18 dic (2.ª): «plasta casi negra, no negra negra: gris oscuro» = #302E2C tal cual en pantalla
  // El color se fija EN PANTALLA: con render directo la cara trasera se escribe ya en sRGB; con el compositor (vista maqueta) se escribe
  // en lineal ANTES de la exposición y del ACES, invirtiéndolos cada cuadro. Así la tapa no se aplasta a negro ni se aclara a gris medio.
  const UCOLCORTE = { value: new THREE.Vector3() }, _aces = (x) => (x * (x + 0.0245786) - 0.000090537) / (x * (0.983729 * x + 0.432951) + 0.238081);
  const _invAces = (t) => { let a = 0, b = 4; for (let i = 0; i < 40; i++) { const m = (a + b) / 2; if (_aces(m) < t) a = m; else b = m; } return (a + b) / 2; };
  const _objC = new THREE.Color(COLOR_CORTE), _invC = [_objC.r, _objC.g, _objC.b].map(_invAces), _srgbC = [(COLOR_CORTE >> 16) & 255, (COLOR_CORTE >> 8) & 255, COLOR_CORTE & 255].map((c) => c / 255);
  function colorCorte(conComp, tapas) { const k = 0.6 / Math.max(0.05, ren.toneMappingExposure);
    if (conComp) UCOLCORTE.value.set(_invC[0] * k, _invC[1] * k, _invC[2] * k); else UCOLCORTE.value.set(..._srgbC);
    for (const m of tapas) if (conComp) m.color.setRGB(_invC[0] * k, _invC[1] * k, _invC[2] * k, THREE.LinearSRGBColorSpace); else m.color.copy(_objC); }   // 18 dic (2.ª): «plasta casi negra, no negra negra: gris oscuro»; en lineal, igual que la tapa   // 18 dic (Arquitecto DEC): tapa sólida gris OSCURO en muros y piezas BIM cortadas («crea tapas gris oscuros en cortes de muros y piezas bim»)
  const UCORTE = { value: 0 };
  const pintaCorte = (m) => { if (!m || m.userData._corte || m.transparent || m.alphaTest > 0) return; m.userData._corte = true;   // vidrios y follaje no
    m.onBeforeCompile = (sh) => { sh.uniforms.uCorte = UCORTE; sh.uniforms.uProf = UPROF; sh.uniforms.uColCorte = UCOLCORTE;
      if (window.__vector) sh.fragmentShader = sh.fragmentShader.replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\n#ifdef USE_EMISSIVEMAP\n { float L = dot(totalEmissiveRadiance, vec3(0.3, 0.59, 0.11)); totalEmissiveRadiance += vec3(0.090, 0.086, 0.080) * (1.0 - smoothstep(0.0, 0.25, L)); }\n#endif');   // 28 dic (Arquitecto DEC): sombras más claras, ningún muro completamente negro
      sh.fragmentShader = 'uniform float uCorte; uniform float uProf;\nuniform vec3 uColCorte;\n' + sh.fragmentShader.replace('#include <dithering_fragment>', `#include <dithering_fragment>\n  #if NUM_CLIPPING_PLANES > 0
  float dCorte = 1e6; for (int i = 0; i < UNION_CLIPPING_PLANES; i++) { vec4 pc = clippingPlanes[i]; dCorte = min(dCorte, pc.w - dot(vClipPosition, pc.xyz)); }
  if (uCorte > 0.5 && !gl_FrontFacing && dCorte < uProf) gl_FragColor = vec4(${K_CORTE}, 1.0);   // 18 dic: el interior de las piezas abiertas se tapa en toda la altura del nivel (antes 0.6 m)   // 18 dic: negro solo junto al plano de corte (no en caras invertidas lejos del corte)
  #endif`); };
    m.customProgramCacheKey = () => 'corteNegro'; m.needsUpdate = true; };
  let cortando = false;
  function modoCorte(on) { if (on === cortando) return; cortando = on; UCORTE.value = on ? 1 : 0; }
  // Plafones (David, 7 dic 2026: «el plafón de tablaroca me tapa la vista de la sala»): se apagan en las vistas por nivel (Planta baja / alta)
  const PLAFONES = [];
  const plafonesSegunCorte = () => { const ocultar = corte.constant < 500; PLAFONES.forEach((p) => (p.visible = !ocultar)); };
  const revisaCorte = () => plafonesSegunCorte() || modoCorte(corte.constant < 500 || corteL.constant < 500 || corteT.constant < 500 || CAJA[0].constant < 500 || SEC[0].constant < 500 || NIV[0].constant < 500 || NIV[1].constant < 500);
  // ---------- ■ Relleno de lo cortado (12 dic 2026). Por cada plano de corte activo: 1) se cuentan con stencil las caras traseras (+1)
  // y delanteras (−1) de la arquitectura que queda detrás del plano; 2) donde la cuenta ≠ 0 el rayo nace DENTRO de un sólido → se dibuja
  // un plano negro justo sobre el plano de corte. Funciona con piezas partidas por material (cuenta la suma de todas) y con mallas volteadas.
  // Toda la arquitectura va fundida en una sola geometría de posiciones (1 dibujo por pasada); los plafones aparte porque se apagan por nivel.
  const RELLENO = new THREE.Group(); RELLENO.visible = false; esc.add(RELLENO);
  const capasRelleno = [];
  // Worker: suelda vértices (2 mm), separa piezas conectadas y se queda con las cerradas (cada arista usada un número par de veces)
  // 18 dic 2026 (Arquitecto DEC: «no tapan… se tiene que ver una plasta gris oscuro»): el cierre se revisa PIEZA POR PIEZA.
  // Antes se soldaba toda la casa junta y cada unión muro-losa (vértice en medio de una arista) marcaba la pieza como «abierta»:
  // de 250 muros solo pasaban unos cuantos. Por elemento de ArchiCAD (y por componente dentro de las mallas fusionadas) pasan casi todos.
  const TRABAJO_RELLENO = `onmessage = (e) => {
    const { P, F, E, M } = e.data, nT = P.length / 9, q = (v) => Math.round(v * 200) + 131072;
    const buckets = { base: [], plafon: [], baseM: [] }; let piezas = 0, cerradas = 0;
    let t0 = 0;
    while (t0 < nT) { let t1 = t0; while (t1 < nT && E[t1] === E[t0]) t1++;
      const nV = (t1 - t0) * 3, ids = new Int32Array(nV), mapa = new Map();
      for (let i = 0; i < nV; i++) { const o = (t0 * 3 + i) * 3, k = q(P[o]) * 68719476736 + q(P[o + 1]) * 262144 + q(P[o + 2]); let id = mapa.get(k); if (id === undefined) { id = mapa.size; mapa.set(k, id); } ids[i] = id; }
      const N = mapa.size, par = new Int32Array(N); for (let i = 0; i < N; i++) par[i] = i;
      const raiz = (a) => { while (par[a] !== a) { par[a] = par[par[a]]; a = par[a]; } return a; };
      for (let t = 0; t < t1 - t0; t++) { const a = raiz(ids[t * 3]); par[raiz(ids[t * 3 + 1])] = a; par[raiz(ids[t * 3 + 2])] = a; }
      const aristas = new Map();
      for (let t = 0; t < t1 - t0; t++) for (let j = 0; j < 3; j++) { const a = ids[t * 3 + j], b = ids[t * 3 + (j + 1) % 3]; if (a === b) continue; const k = a < b ? a * N + b : b * N + a; aristas.set(k, (aristas.get(k) || 0) + 1); }
      const abierta = new Set(); for (const [k, n] of aristas) if (n % 2) abierta.add(raiz(Math.floor(k / N)));
      const comps = new Map(); for (let t = 0; t < t1 - t0; t++) { const r = raiz(ids[t * 3]); let c = comps.get(r); if (!c) comps.set(r, (c = { mn: [1e9, 1e9, 1e9], mx: [-1e9, -1e9, -1e9] }));
        for (let j = 0; j < 9; j++) { const v = P[(t0 + t) * 9 + j], e2 = j % 3; if (v < c.mn[e2]) c.mn[e2] = v; if (v > c.mx[e2]) c.mx[e2] = v; } }
      piezas += comps.size;
      const sirve = new Set(); for (const [r, c] of comps) { const dd = Math.max(c.mx[0] - c.mn[0], c.mx[1] - c.mn[1], c.mx[2] - c.mn[2]); if (!abierta.has(r) && dd >= 0.02) { sirve.add(r); cerradas++; } }
      for (let t = 0; t < t1 - t0; t++) { if (!sirve.has(raiz(ids[t * 3]))) continue; const T = t0 + t, b = F[T] ? buckets.plafon : M[T] ? buckets.baseM : buckets.base; for (let j = 0; j < 9; j++) b.push(P[T * 9 + j]); }
      t0 = t1; }
    const out = {}; for (const k in buckets) out[k] = new Float32Array(buckets[k]);
    postMessage({ ...out, piezas, cerradas }, Object.values(out).map((a) => a.buffer));
  };`;
  function armarRelleno(mod) {
    const t0 = performance.now(), lista = []; let n = 0; mod.updateMatrixWorld(true);
    mod.traverse((o) => { if (!o.isMesh || !(o.visible || o.userData.plafon) || o.isSkinnedMesh) return;
      if ((Array.isArray(o.material) ? o.material : [o.material]).some((m) => m.transparent || m.alphaTest > 0)) return;   // vidrios y follaje fuera
      for (let x = o; x && x !== mod; x = x.parent) if (/sin_luz|horizonte|terreno|BANQUETA/i.test(x.name || '')) return;   // 18 dic: el FIRME sí se tapa (salía beige en el corte)           // terreno y fondo fuera
      const g = o.geometry; n += g.index ? g.index.count : g.attributes.position.count; lista.push(o); });
    const elemDe = (o) => { let e = o; while (e.parent && e.parent !== mod) e = e.parent; return /^(FUSION|LUZ|OCT)/i.test(e.name || '') ? o : e; };   // fusionadas y grupos de luz: cada malla es su propia pieza
    const idE = new Map(); lista.forEach((o) => { const e = elemDe(o); if (!idE.has(e)) idE.set(e, idE.size); o.userData._elem = idE.get(e); }); lista.sort((a, b) => a.userData._elem - b.userData._elem);
    const P = new Float32Array(n * 3), F = new Uint8Array(Math.ceil(n / 3)), E = new Int32Array(Math.ceil(n / 3)), Mm = new Uint8Array(Math.ceil(n / 3)), v = new THREE.Vector3(); let i = 0;
    for (const o of lista) { const g = o.geometry, A = g.attributes.position, I = g.index, c = I ? I.count : A.count, pl = o.userData.plafon ? 1 : 0, esM = MUEBLES.includes(o) || !esObra(o);
      for (let k = 0; k < c; k++, i++) { v.fromBufferAttribute(A, I ? I.getX(k) : k).applyMatrix4(o.matrixWorld); P[i * 3] = v.x; P[i * 3 + 1] = v.y; P[i * 3 + 2] = v.z; if (pl) F[Math.floor(i / 3)] = 1; E[Math.floor(i / 3)] = o.userData._elem; if (esM) Mm[Math.floor(i / 3)] = 1; } }
    // 18 dic 2026 (Arquitecto DEC: «que sean tapas en cortes de cualquier artefacto… en vistas de planos y en cortes 3D»):
    // muebles fijos, carpintería y piezas BIM vienen huecos (cajones, entrepaños, caras sueltas) y su corte se veía blanco por dentro.
    // Cada pieza (dec_*, mov_*) suma al relleno una caja cerrada orientada a su planta (PCA), solo si es «de caja» (área ≥ 45 % de su caja)
    // y mide ≤ 4.5 m en planta. Los muebles van aparte para apagarse con «Mobiliario».
    const PROX = { prox: [], proxM: [] };
    { const grupos = new Map();
      for (const o of lista) { let e = null; for (let x = o; x && x !== mod; x = x.parent) if (/^(dec_|mov_)/i.test(x.name || '')) { e = x; break; }
        if (!e || /barandal|cancel|cortina|tapete|lamp|lum|candil|colgante|maceta|planta|arbol|follaje|vidrio|cristal|espejo/i.test(e.name)) continue;
        let g = grupos.get(e); if (!g) grupos.set(e, (g = { m: false, os: [] })); g.os.push(o); if (MUEBLES.includes(o)) g.m = true; }
      const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), caja = new THREE.BoxGeometry(1, 1, 1).toNonIndexed(), M4 = new THREE.Matrix4();
      for (const g of grupos.values()) {
        const pts = []; let area = 0;
        for (const o of g.os) { const G = o.geometry, A = G.attributes.position, I = G.index, n3 = I ? I.count : A.count;
          for (let k = 0; k + 2 < n3; k += 3) { a.fromBufferAttribute(A, I ? I.getX(k) : k).applyMatrix4(o.matrixWorld); b.fromBufferAttribute(A, I ? I.getX(k + 1) : k + 1).applyMatrix4(o.matrixWorld); c.fromBufferAttribute(A, I ? I.getX(k + 2) : k + 2).applyMatrix4(o.matrixWorld);
            pts.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z); area += b.clone().sub(a).cross(c.clone().sub(a)).length() / 2; } }
        const nP = pts.length / 3; if (nP < 12) continue;
        let mx = 0, mz = 0; for (let i = 0; i < nP; i++) { mx += pts[i * 3]; mz += pts[i * 3 + 2]; } mx /= nP; mz /= nP;
        let xx = 0, xz = 0, zz = 0; for (let i = 0; i < nP; i++) { const dx = pts[i * 3] - mx, dz = pts[i * 3 + 2] - mz; xx += dx * dx; xz += dx * dz; zz += dz * dz; }
        const th = 0.5 * Math.atan2(2 * xz, xx - zz), cu = Math.cos(th), su = Math.sin(th);
        let u0 = 1e9, u1 = -1e9, w0 = 1e9, w1 = -1e9, y0 = 1e9, y1 = -1e9;
        for (let i = 0; i < nP; i++) { const x = pts[i * 3], y = pts[i * 3 + 1], z = pts[i * 3 + 2], pu = x * cu + z * su, pw = -x * su + z * cu;
          u0 = Math.min(u0, pu); u1 = Math.max(u1, pu); w0 = Math.min(w0, pw); w1 = Math.max(w1, pw); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
        const LA = u1 - u0, LB = w1 - w0, H = y1 - y0; if (Math.max(LA, LB) > 4.5 || Math.min(LA, LB) < 0.03 || H < 0.25) continue;
        if (area / (2 * (LA * LB + LA * H + LB * H)) < 0.45) continue;   // sillas, lámparas y piezas ralas: no se rellenan como caja
        const cuC = (u0 + u1) / 2, cwC = (w0 + w1) / 2;
        M4.makeBasis(new THREE.Vector3(cu, 0, su), new THREE.Vector3(0, 1, 0), new THREE.Vector3(-su, 0, cu)).scale(new THREE.Vector3(LA, H, LB))
          .setPosition(cuC * cu - cwC * su, (y0 + y1) / 2, cuC * su + cwC * cu);
        const q = caja.clone().applyMatrix4(M4).attributes.position.array; (g.m ? PROX.proxM : PROX.prox).push(...q); }
    }
    let w; try { const url = URL.createObjectURL(new Blob([TRABAJO_RELLENO], { type: 'text/javascript' })); w = new Worker(url); URL.revokeObjectURL(url); } catch (e) { console.warn('[maqueta] sin Worker: relleno de corte solo con caras traseras', e); return; }
    w.onerror = (e) => { console.warn('[maqueta] relleno de corte falló', e.message); w.terminate(); };
    w.onmessage = (e) => { w.terminate(); const r = e.data, geos = {};
      for (const k of ['base', 'plafon', 'baseM']) if (r[k].length) { const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(r[k], 3)); geos[k] = g; }
      for (const k of ['prox', 'proxM']) if (PROX[k].length) { const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(PROX[k]), 3)); geos[k] = g; }
      const tapaG = new THREE.PlaneGeometry(400, 400);
      PLANOS.forEach((pl, j) => {
        const orden = -1000 + j * 3, grupo = { pl, base: [], plafon: [], baseM: [], prox: [], proxM: [], tapa: null };
        for (const [k, g] of Object.entries(geos)) for (const [lado, op] of [[THREE.BackSide, THREE.IncrementWrapStencilOp], [THREE.FrontSide, THREE.DecrementWrapStencilOp]]) {
          const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ side: lado, colorWrite: false, depthWrite: false, depthTest: false, clippingPlanes: [pl],
            stencilWrite: true, stencilFunc: THREE.AlwaysStencilFunc, stencilFail: op, stencilZFail: op, stencilZPass: op }));
          m.renderOrder = orden; m.frustumCulled = false; m.raycast = () => {}; m.visible = false; m.layers.enable(7); RELLENO.add(m); grupo[k].push(m);
        }
        const tapa = new THREE.Mesh(tapaG, new THREE.MeshBasicMaterial({ color: COLOR_CORTE, toneMapped: false, side: THREE.DoubleSide, clippingPlanes: PLANOS.filter((p) => p !== pl),
          stencilWrite: true, stencilRef: 0, stencilFunc: THREE.NotEqualStencilFunc, stencilFail: THREE.ReplaceStencilOp, stencilZFail: THREE.ReplaceStencilOp, stencilZPass: THREE.ReplaceStencilOp }));
        tapa.renderOrder = orden + 1; tapa.frustumCulled = false; tapa.raycast = () => {}; tapa.visible = false; tapa.layers.enable(7);
        tapa.onAfterRender = (rr) => rr.clearStencil();   // lo que la tapa no tocó (recortada por otros planos) no pasa al siguiente plano
        RELLENO.add(tapa); grupo.tapa = tapa; capasRelleno.push(grupo);
      });
      console.info('[maqueta] relleno de corte:', r.cerradas, 'sólidos cerrados de', r.piezas, 'piezas ·', (PROX.prox.length + PROX.proxM.length) / 108, 'cajas de piezas BIM ·', ((r.base.length + r.baseM.length + r.plafon.length) / 9) | 0, 'triángulos de relleno ·', (r.base.length + r.plafon.length) / 9, 'triángulos ·', Math.round(performance.now() - t0), 'ms');
    };
    w.postMessage({ P, F, E, M: Mm }, [P.buffer, F.buffer, E.buffer, Mm.buffer]);
  }
  const Z0 = new THREE.Vector3(0, 0, 1);
  // ---------- Corte como plano (Arquitecto DEC, 25 dic: «no como si fuera una maqueta viva, sino como un plano… el estilo excelente que me gustó»):
  // mismo estilo que fachada_lamina.py: grises con sombras, lo cortado (losas y descansos también) en plasta oscura, todo lo que está bajo tierra achurado, árboles solo a menos de 4 m, persona y NPT.
  const NPT = [[0.25, 'PLANTA BAJA'], [3.35, 'PRIMER NIVEL'], [6.45, 'AZOTEAS']];   // pisos del ArchiCAD (fachada_lamina.py)
  const TERRENO_Y = -0.10, ORILLA = 4.2, PISO_MAX = 0.6;   // ORILLA: metros de terreno que se dibujan a cada lado de la casa
  // lo cortado se calcula pieza por pieza (muros, losas, trabes, escaleras) contra el plano y se dibuja en vector: oscuro, y achurado bajo cada NPT
  const svgPoche = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); svgPoche.setAttribute('class', 'poche-seccion'); cont.appendChild(svgPoche);
  const RE_CORTADO = /^(BuildingElementPart|WallStandardCase|Wall|Slab|Beam|Column|Roof|Stair|Railing|Morph)\|/;
  function armaPoche() {
    const piezas = new Map(), aguas = new Set(), v = [0, 1, 2].map(() => new THREE.Vector3()), bb = new THREE.Box3(), { A, u, n, L } = sec, cA = n.dot(A), cU = u.dot(A);
    TODAS.forEach((o) => { let q = o; while (q && !RE_CORTADO.test(q.name || '')) q = q.parent; if (!q || !o.visible) return;
      bb.setFromObject(o); const e = Math.abs(n.x) * (bb.max.x - bb.min.x) / 2 + Math.abs(n.z) * (bb.max.z - bb.min.z) / 2, c = n.x * (bb.max.x + bb.min.x) / 2 + n.z * (bb.max.z + bb.min.z) / 2 - cA; if (Math.abs(c) > e) return;
      const g = o.geometry, P = g.attributes.position, I = g.index, N = I ? I.count : P.count; const el = q.name.replace(/_\d+$/, ''); let S = piezas.get(el); if (!S) piezas.set(el, S = []); if ([].concat(o.userData._mat || o.material).some((m) => /^agua/i.test(m?.name || ''))) aguas.add(el);   // un elemento del ArchiCAD llega partido por material (_1, _2…): se cierra completo
      for (let k = 0; k + 2 < N; k += 3) { const d = []; for (let i = 0; i < 3; i++) { v[i].fromBufferAttribute(P, I ? I.getX(k + i) : k + i).applyMatrix4(o.matrixWorld); d[i] = n.dot(v[i]) - cA - 1.3e-4; }
        const x = []; for (let i = 0; i < 3; i++) { const m = (i + 1) % 3; if (d[i] > 0 === d[m] > 0) continue; const f = d[i] / (d[i] - d[m]), p = v[i].clone().lerp(v[m], f); x.push([u.dot(p) - cU, p.y]); }
        if (x.length === 2) S.push(x); } });
    // terreno: en cada 5 cm del corte, tierra desde lo más bajo de lo construido (lecho bajo de firmes, losas y cimientos) hacia abajo
    const NB = Math.ceil(L / 0.05), bajo = new Array(NB).fill(1e3), dentro = (poli, X, Y) => { let c = false; for (let a = 0, b = poli.length - 1; a < poli.length; b = a++) { const [xa, ya] = poli[a], [xb, yb] = poli[b]; if ((ya > Y) !== (yb > Y) && X < (xb - xa) * (Y - ya) / (yb - ya) + xa) c = !c; } return c; };
    const muro = new Array(NB).fill(1e3);   // lo más bajo de los muros va aparte: su tramo enterrado no se dibuja (Arquitecto DEC, 25 dic)
    for (const [q, S] of piezas) if (!/^(Railing|Morph)/.test(q)) for (const [a, b] of S) { const bajo_ = /^(Wall|Beam|Column)/.test(q) ? muro : bajo; const i0 = Math.max(0, Math.floor(Math.min(a[0], b[0]) / 0.05)), i1 = Math.min(NB - 1, Math.floor((Math.max(a[0], b[0]) - 1e-4) / 0.05)), du = b[0] - a[0];
      for (let i = i0; i <= i1; i++) { const f = Math.abs(du) < 1e-3 ? 0 : Math.min(1, Math.max(0, ((i + 0.5) * 0.05 - a[0]) / du)); bajo_[i] = Math.min(bajo_[i], Math.abs(du) < 1e-3 ? Math.min(a[1], b[1]) : a[1] + (b[1] - a[1]) * f); } }
    for (let i = 0; i < NB; i++) { const p = A.clone().addScaledVector(u, (i + 0.5) * 0.05); if (bajo[i] > NPT[0][0] + 1 && (D.niveles?.st?.espacios || []).some((e) => e.poli && dentro(e.poli, p.x, -p.z))) bajo[i] = NPT[0][0]; }   // cuarto sin firme en el modelo: no se llena de tierra
    { const base = [...bajo], cerca = (i) => Math.min(...base.slice(Math.max(0, i - 5), i + 6));
      for (let i = 0; i < NB;) { if (muro[i] >= base[i] - 0.02) { i++; continue; } let j = i; while (j < NB && muro[j] < base[j] - 0.02) j++;
        for (let k = i; k < j; k++) { const piso = cerca(k); bajo[k] = piso > 500 || (j - i > 12 && Math.min(piso, TERRENO_Y) - muro[k] > 1.5) ? muro[k] : Math.max(muro[k], piso); }   // baja solo hasta el firme vecino; un muro largo de semisótano cortado a lo largo se queda completo
        i = j; } }
    let u0 = 1e9, u1 = -1e9; for (const S of piezas.values()) for (const s of S) for (const p of s) { u0 = Math.min(u0, p[0]); u1 = Math.max(u1, p[0]); } if (u0 > u1) { u0 = 0; u1 = L; } sec.casa = [Math.max(0, u0), Math.min(L, u1)];
    bajo.forEach((y, i) => { if (y > PISO_MAX) bajo[i] = TERRENO_Y; });   // sin piso debajo (volados, techos): terreno natural; con piso, el relleno llega a su lecho bajo
    // orilla a cielo abierto (jardín del semisótano): afuera el terreno va al nivel del jardín; subirlo a planta baja lo dejaba como enterrado
    const orilla = (a, b) => { let alto = -1e9, piso = -1e9; for (const [el, S] of piezas) for (const [p, q] of S) { if (Math.max(p[0], q[0]) < a || Math.min(p[0], q[0]) > b) continue; alto = Math.max(alto, p[1], q[1]); if (/^Slab/.test(el) && !aguas.has(el)) piso = Math.max(piso, p[1], q[1]); } return alto < TERRENO_Y && piso > -1e8 ? piso : TERRENO_Y; };
    sec.orillas = [orilla(sec.casa[0], sec.casa[0] + 1.2), orilla(sec.casa[1] - 1.2, sec.casa[1])]; bajo.forEach((y, i) => { const x = (i + 0.5) * 0.05; if (x < sec.casa[0]) bajo[i] = sec.orillas[0]; else if (x > sec.casa[1]) bajo[i] = sec.orillas[1]; });
    const hondo = Math.min(sec.yMin - 0.5, Math.min(...bajo) - 0.6); let tierra = `M${sec.casa[0] - ORILLA} ${hondo}V${sec.orillas[0]}H0`; bajo.forEach((y, i) => (tierra += `V${y.toFixed(3)}H${Math.min(L, (i + 1) * 0.05).toFixed(3)}`)); tierra += `V${sec.orillas[1]}H${sec.casa[1] + ORILLA}V${hondo}Z`;
    const cl = (p) => Math.round(p[0] * 500) + ',' + Math.round(p[1] * 500); let D2 = '', D3 = '', D4 = '', D5 = '', desc = ''; const caj = [];
    for (const [el, S] of piezas) { const nodos = new Map(), vistos = new Set(), abiertos = []; let dp = '';
      S.forEach((s) => { const a = cl(s[0]), b = cl(s[1]); if (a === b) return; const id = a < b ? a + '|' + b : b + '|' + a; if (vistos.has(id)) return; vistos.add(id);   // caras repetidas: un solo trazo
        const t = { a, b, p: s, ya: false }; for (const k of [a, b]) (nodos.get(k) || nodos.set(k, []).get(k)).push(t); });
      const pinta = (pts) => { if (pts.length > 2) dp += 'M' + pts.map((p) => p[0].toFixed(3) + ' ' + p[1].toFixed(3)).join('L') + 'Z'; };
      const usa = (ini) => { let k = ini, t; const pts = []; while ((t = nodos.get(k).find((x) => !x.ya))) { t.ya = true; if (!pts.length) pts.push(t.a === k ? t.p[0] : t.p[1]); pts.push(t.a === k ? t.p[1] : t.p[0]); k = t.a === k ? t.b : t.a; }
        return pts; };
      for (const [k, t] of nodos) if (t.length % 2) { const p = usa(k); if (p.length > 1) abiertos.push(p); }
      for (const k of nodos.keys()) while (nodos.get(k).some((x) => !x.ya)) pinta(usa(k));
      // contornos abiertos (al modelo le falta una cara): se unen con la punta más cercana; cerrarlos cada uno por su lado dejaba triángulos
      while (abiertos.length) { let c = abiertos.pop(); for (;;) { const f = c[c.length - 1], d = (p) => Math.hypot(p[0] - f[0], p[1] - f[1]); let m = d(c[0]), j = -1, inv = false;
          abiertos.forEach((o, i) => { if (d(o[0]) < m) { m = d(o[0]); j = i; inv = false; } if (d(o[o.length - 1]) < m) { m = d(o[o.length - 1]); j = i; inv = true; } });
          if (j < 0) break; const o = abiertos.splice(j, 1)[0]; c = c.concat(inv ? o.reverse() : o); } pinta(c); }
      if (dp) { if (/^Stair/.test(el)) { D3 += `<path d="${dp}"/>`;   // rampas en gris; el descanso (tramo plano de más de 60 cm) va en plasta, como las losas
          for (const [a, b] of S) if (Math.abs(a[1] - b[1]) < 0.005 && Math.abs(a[0] - b[0]) > 0.6) desc += `<rect x="${Math.min(a[0], b[0])}" y="${a[1] - 0.001}" width="${Math.abs(a[0] - b[0])}" height="0.3"/><rect x="${Math.min(a[0], b[0])}" y="${a[1] - 0.3}" width="${Math.abs(a[0] - b[0])}" height="0.301"/>`; }
        else if (aguas.has(el)) D4 += `<path d="${dp}"/>`; else if (/^(Wall|Beam|Column)/.test(el)) D5 += `<path d="${dp}"/>`; else D2 += `<path d="${dp}"/>`; caj.push(dp.length); } }
    svgPoche.innerHTML = `<defs><clipPath id="largoSec"><rect x="-0.3" y="-20" width="${L + 0.6}" height="60"/></clipPath><clipPath id="sobreTierra"><path d="M0 60${bajo.map((y, i) => { const m = Math.min(y, bajo[i - 1] ?? y, bajo[i + 1] ?? y).toFixed(3); return `L${(i * 0.05).toFixed(3)} ${m}L${((i + 1) * 0.05).toFixed(3)} ${m}`; }).join('')}V60Z"/></clipPath><clipPath id="descansos">${desc}</clipPath>
      <pattern id="achTierra" patternUnits="userSpaceOnUse" width="1" height="1"><rect width="9" height="9" fill="#fff"/><line x1="0" y1="0" x2="0" y2="1" stroke="#282828"/></pattern></defs>
      <g id="tierraM"><path d="${tierra}" fill="url(#achTierra)"/><path d="M${sec.casa[0] - ORILLA} ${sec.orillas[0]}H${sec.casa[0]}M${sec.casa[1]} ${sec.orillas[1]}H${sec.casa[1] + ORILLA}" fill="none" stroke="#141414" stroke-width="0.05"/></g>
      <g id="pocheM" clip-path="url(#largoSec)" fill-rule="evenodd" ><g fill="#8c8c8c" stroke="#5a5a5a" stroke-width="0.02">${D3}</g><g clip-path="url(#descansos)" fill="#282828">${D3}</g><g fill="#282828">${D2}</g><g fill="#282828" clip-path="url(#sobreTierra)">${D5}</g><g fill="#e9e9e9" stroke="#9a9a9a" stroke-width="0.02">${D4}</g></g>`;   // el agua, gris muy claro
    sec.poche = caj.length; buscaPisos(piezas, aguas); }
  // figura humana (Arquitecto DEC, 25 dic): siempre completa y pisando un piso terminado; se busca el claro techado más despejado de muebles
  function buscaPisos(piezas, aguas) {
    const NB = Math.ceil(sec.L / 0.05), cols = Array.from({ length: NB }, () => []), pisos = Array.from({ length: NB }, () => []);
    for (const [el, S] of piezas) for (const [a, b] of S) { const x0 = Math.min(a[0], b[0]), x1 = Math.max(a[0], b[0]), y0 = Math.min(a[1], b[1]), y1 = Math.max(a[1], b[1]);
      for (let i = Math.max(0, Math.floor(x0 / 0.05)); i <= Math.min(NB - 1, Math.floor(x1 / 0.05)); i++) { cols[i].push([y0, y1]); if (/^Slab/.test(el) && !aguas.has(el) && y1 - y0 < 0.02) pisos[i].push(y1); } }
    const claros = [], abiertos = new Map();   // tramos seguidos con piso plano, 1.90 m libres y techo
    for (let i = 0; i <= NB; i++) { const hoy = new Set();
      if (i < NB) for (const y of pisos[i]) if (cols[i].every(([a, b]) => b < y + 0.04 || a > y + 1.9) && cols[i].some(([a]) => a > y + 1.9)) hoy.add(Math.round(y * 20) / 20);
      for (const [y, i0] of abiertos) if (!hoy.has(y)) { if (i - i0 >= 16) claros.push([y, i0, i]); abiertos.delete(y); }
      for (const y of hoy) if (!abiertos.has(y)) abiertos.set(y, i); }
    const v = new THREE.Vector3(), bb = new THREE.Box3(), { u, n, A } = sec, cA = n.dot(A), cU = u.dot(A), lleno = new Map(claros.map(([y]) => [y, new Uint8Array(NB)]));
    MUEBLES.forEach((o) => { if (o.userData._basura) return; bb.setFromObject(o); const e = Math.abs(n.x) * (bb.max.x - bb.min.x) / 2 + Math.abs(n.z) * (bb.max.z - bb.min.z) / 2, c = n.x * (bb.max.x + bb.min.x) / 2 + n.z * (bb.max.z + bb.min.z) / 2 - cA; if (c + e < -0.05 || c - e > 7) return;
      const P = o.geometry.attributes.position; for (let k = 0; k < P.count; k++) { v.fromBufferAttribute(P, k).applyMatrix4(o.matrixWorld); const d = n.dot(v) - cA; if (d < -0.05 || d > 7) continue; const i = Math.floor((u.dot(v) - cU) / 0.05); if (i >= 0 && i < NB) for (const [y, m] of lleno) if (v.y > y + 0.08 && v.y < y + 1.75) m[i] = Math.max(m[i], d < 1.5 ? 3 : 1); } });
    sec.lugares = []; for (const [y, i0, i1] of claros) for (let i = i0 + 7; i < i1 - 7; i++) { let m = 0; for (let k = i - 6; k <= i + 6; k++) m += lleno.get(y)[k];
      const centro = (i0 + i1) / 2, letrero = Math.abs(i - centro) < 14 ? 3 : 0; sec.lugares.push({ y: pisos[i].find((p) => Math.abs(p - y) < 0.03) ?? y, t: (i + 0.5) * 0.05, costo: m + letrero + (Math.abs(y + 0.75) < 0.1 ? 0 : 5) + Math.abs(i - centro) * 0.01 }); }   // primero planta baja, sin tapar el nombre del espacio
    sec.lugares.sort((a, b) => a.costo - b.costo); }
  let _transPoche = '';
  function ponPoche(P, W, H) { const o = P(0, 0), x = P(1, 0), y = P(0, 1), m = Math.abs(x[0] - o[0]) || 1, t = `matrix(${x[0] - o[0]} 0 0 ${y[1] - o[1]} ${o[0]} ${o[1]})`;
    const yLo = NIV[0].constant < 500 ? -NIV[0].constant : -20, yHi = NIV[1].constant < 500 ? NIV[1].constant : 40, k = t + W + H + yLo + yHi; if (k === _transPoche) return; _transPoche = k;
    svgPoche.setAttribute('viewBox', `0 0 ${W} ${H}`); for (const g of ['#pocheM', '#tierraM']) svgPoche.querySelector(g).setAttribute('transform', t); svgPoche.querySelector('#tierraM').style.display = yLo > TERRENO_Y ? 'none' : '';
    DECO.userData.arb.forEach((x) => (x.visible = yLo <= TERRENO_Y)); const per = DECO.userData.per; const lugar = (sec.lugares || []).find((q) => q.y >= yLo - 0.1 && q.y + 1.72 <= yHi); per.visible = !!lugar; sec.persona = lugar;
    if (lugar) per.position.set(new THREE.Vector3(1, 0, 0).applyQuaternion(DECO.quaternion).dot(sec.u) * (lugar.t - sec.L / 2), lugar.y, -0.08);   // un nivel suelto sin terreno: sin árboles
    const r = svgPoche.querySelector('#largoSec rect'); r.setAttribute('y', yLo); r.setAttribute('height', yHi - yLo);
    const p = Math.max(0.12, 8 / m) * Math.SQRT1_2, a = svgPoche.querySelector('#achTierra'); a.setAttribute('width', p); a.setAttribute('height', p); a.setAttribute('patternTransform', 'rotate(45)');
    const l = a.lastChild; l.setAttribute('x1', p / 2); l.setAttribute('x2', p / 2); l.setAttribute('y2', p); l.setAttribute('stroke-width', 0.9 / m); }
  let DECO = null, antesPlano = null;
  function arbolPlano(q, altura) { const c = document.createElement('canvas'), k = 80; c.width = c.height = 12 * k; const g = c.getContext('2d');
    const az = (a, b) => { q = (q * 16807) % 2147483647; return a + (b - a) * q / 2147483647; }; g.strokeStyle = '#dcdcdc'; g.lineCap = 'round';
    const linea = (x0, y0, x1, y1, w) => { g.lineWidth = Math.max(1, w); g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke(); };
    const rama = (x, y, l, a, w, n, alto) => { if (!n || l < alto * 0.02) { for (let i = 0; i < 5; i++) { const b = a + az(-1.4, 1.4), r = l * az(0.6, 1.6); linea(x, y, x + r * Math.cos(b), y - r * Math.sin(b), w * 0.5); } return; }
      const x1 = x + l * Math.cos(a), y1 = y - l * Math.sin(a); linea(x, y, x1, y1, w); const m = az(0, 3) < 2 ? 2 : 3; for (let i = 0; i < m; i++) rama(x1, y1, l * az(0.62, 0.8), a + az(-0.65, 0.65), w * 0.68, n - 1, alto); };
    const alto = altura * k; rama(c.width / 2, c.height, alto * 0.32, Math.PI / 2, alto * 0.025, 7, alto);
    const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8;
    return new THREE.Mesh(new THREE.PlaneGeometry(12, 12).translate(0, 6, 0), new THREE.MeshBasicMaterial({ map: t, transparent: true, depthWrite: false, toneMapped: false, side: THREE.DoubleSide })); }
  function armaDeco() { DECO = new THREE.Group(); esc.add(DECO);
    const arb = [[11, 8.2], [23, 6.6], [37, 6.9], [58, 8.4]].map(([q, h]) => arbolPlano(q, h));
    const s = new THREE.Shape(), pts = [[-.16, 0], [-.06, 0], [-.02, .85], [.02, .85], [.06, 0], [.16, 0], [.17, .85], [.19, 1.2], [.21, .8], [.27, .8], [.21, 1.42], [-.21, 1.42], [-.27, .8], [-.21, .8], [-.19, 1.2], [-.17, .85]]; s.setFromPoints(pts.map((v) => new THREE.Vector2(...v)));
    const gris = new THREE.MeshBasicMaterial({ color: 0x464646, toneMapped: false, side: THREE.DoubleSide, depthTest: false }), per = new THREE.Group(); per.add(new THREE.Mesh(new THREE.ShapeGeometry(s), gris), new THREE.Mesh(new THREE.CircleGeometry(0.115, 24).translate(0, 1.58, 0), gris));
    const blanco = new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false, side: THREE.DoubleSide, depthTest: false });   // contorno blanco: se lee también sobre muebles y muros oscuros
    per.children.slice().forEach((x) => { x.renderOrder = 50; for (let a = 0; a < 8; a++) { const h = new THREE.Mesh(x.geometry, blanco); h.position.set(0.035 * Math.cos(a * Math.PI / 4), Math.max(0, 0.035 * Math.sin(a * Math.PI / 4)), 0); h.renderOrder = 49; per.add(h); } }); DECO.add(...arb, per); DECO.userData = { arb, per }; DECO.traverse((o) => { o.raycast = () => {}; }); }
  let LINEAS_MU = null;   // contorno gris fino de los muebles, solo en el corte paramétrico
  function ponPlano(on) {
    if (on && !antesPlano) { antesPlano = vista; ponVista('acabados'); }
    if (!on) { if (!antesPlano) return; svgPoche.style.display = 'none'; LINEAS_MU?.forEach((l) => (l.visible = false)); DECO.visible = false; modelo.traverse((o) => { if (o.userData._calle) { o.visible = true; o.userData._calle = false; } }); piso.visible = true;
      esc.children.forEach((o) => { if (o.userData._sinPlano) { o.visible = true; o.userData._sinPlano = false; } });
      sol.color.set(0xfff1dc); ren.shadowMap.needsUpdate = true; ponVista(antesPlano); antesPlano = null; return; }
    if (!DECO) armaDeco();
    if (!LINEAS_MU) { const ml = new THREE.LineBasicMaterial({ color: 0x8c8c8c, clippingPlanes: PLANOS }); LINEAS_MU = [];
      for (const o of MUEBLES) { if (o.userData._basura || !o.geometry || (o.geometry.index ? o.geometry.index.count : o.geometry.attributes.position.count) > 240000) continue; const l = new THREE.LineSegments(new THREE.EdgesGeometry(o.geometry, 28), ml); l.raycast = () => {}; o.add(l); LINEAS_MU.push(l); } }
    LINEAS_MU.forEach((l) => (l.visible = true));
    armaPoche(); _transPoche = ''; svgPoche.style.display = 'block'; DECO.visible = true; DECO.quaternion.setFromUnitVectors(Z0, sec.n.clone().negate());
    const { arb } = DECO.userData, mid = sec.A.clone().add(sec.B).multiplyScalar(0.5); DECO.position.set(mid.x, 0, mid.z);
    const eje = new THREE.Vector3(1, 0, 0).applyQuaternion(DECO.quaternion).dot(sec.u); [-3.5, -1.6, 1.6, 3.5].forEach((d, i) => arb[i].position.set(eje * ((d < 0 ? sec.casa[0] : sec.casa[1]) + d - sec.L / 2), sec.orillas[d < 0 ? 0 : 1], -96 + i * 0.1));   // solo a menos de 4 m de la casa (Arquitecto DEC): los demás quedaban volando
    modelo.traverse((o) => { if (o.visible && /^CALLE/i.test(o.name || '')) { o.visible = false; o.userData._calle = true; } });
    setTimeout(luzPlano, 0);   // después de la luz que pone ponVista
  }
  function luzPlano() { if (!sec) return;
    // sol de lado a ~38° que entra por el corte, con sombra nítida, y relleno parejo: interiores claros como en las láminas
    const lado = new THREE.Vector3(-sec.n.z, 0, sec.n.x), c = sec.A.clone().add(sec.B).multiplyScalar(0.5); c.y = 2;
    sol.position.copy(c).addScaledVector(sec.n, -40).addScaledVector(lado, -28).add(new THREE.Vector3(0, 38, 0)); sol.target.position.copy(c); sol.target.updateMatrixWorld();
    const s = sol.shadow.camera, R = 26; s.left = s.bottom = -R; s.right = s.top = R; s.near = 1; s.far = 140; s.updateProjectionMatrix();
    if (sol.shadow.mapSize.x < 4096) { sol.shadow.mapSize.set(4096, 4096); sol.shadow.map?.dispose(); sol.shadow.map = null; }
    sol.shadow.normalBias = 0.03; sol.color.set(0xffffff); sol.intensity = 1.5; hemi.color.set(0xffffff); hemi.groundColor.set(0xd8d8d8); hemi.intensity = 2.9; LUZ_INT?.forEach((l) => (l.visible = false));
    esc.traverse((o) => { if (!o.isMesh) return; if (o.userData._depthSol !== undefined) o.customDepthMaterial = undefined; [].concat(o.material).forEach((m) => { if (m?.clippingPlanes?.length) m.clipShadows = true; }); });
    ren.shadowMap.needsUpdate = true; }
  const BLANCO = new THREE.Color(0xffffff);
  function cuadroPlano() { RELLENO.visible = false; UCORTE.value = 0; esc.background = BLANCO; piso.visible = false; ren.toneMappingExposure = 1.0; ren.domElement.style.filter = 'grayscale(1) contrast(1.06)';
    esc.children.forEach((o) => { if (o.visible && o !== modelo && o !== DECO && o !== RELLENO && o !== piso && !o.isLight && (o.isMesh || o.isGroup || o.isSprite)) { o.visible = false; o.userData._sinPlano = true; } }); }
  function laminaPlano(P, W, H) {   // niveles de piso terminado, título y escala gráfica
    const yLo = NIV[0].constant < 500 ? -NIV[0].constant - 0.05 : -Infinity, yHi = NIV[1].constant < 500 ? NIV[1].constant + 0.05 : Infinity;
    const xa = P(sec.casa[0] - ORILLA - 0.3, 0)[0], xb = P(sec.casa[1] + ORILLA + 0.3, 0)[0], x0 = Math.min(xa, xb), x1 = Math.max(xa, xb); let h = '';
    for (const [y, nom] of NPT) { if (y < yLo || y > yHi) continue; const v = P(0, y)[1];
      h += `<line x1="${x0}" y1="${v}" x2="${x1 + 12}" y2="${v}" class="n"/><path d="M${x1 + 14} ${v - 11}h14l-7 11z" class="npt-t"/><line x1="${x1 + 12}" y1="${v}" x2="${x1 + 134}" y2="${v}" class="npt-l"/><text x="${x1 + 34}" y="${v - 5}" class="npt">NPT ${fmt(y)}</text><text x="${x1 + 34}" y="${v + 13}" class="npt-n">${nom}</text>`; }
    const m = Math.abs(P(1, 0)[0] - P(0, 0)[0]) || 1, n = m > 34 ? 5 : 10, e = n / 5, xs = W - 40 - n * m, ys = H - 40;
    if (W > 900) { h += `<text x="28" y="${H - 28}" class="tit-c">${estado.tituloSec || 'CORTE A–A′'}</text>`; for (let i = 0; i < 5; i++) h += `<rect x="${xs + i * e * m}" y="${ys}" width="${e * m}" height="7" class="${i % 2 ? 'eb' : 'en'}"/>`;
      for (const q of [0, e, n]) h += `<text x="${xs + q * m}" y="${ys + 22}" text-anchor="middle" class="npt-n">${q}${q === n ? ' m' : ''}</text>`; }
    return h; }
  function actualizaRelleno() {   // cada cuadro: solo los planos activos dibujan; la tapa se coloca sobre su plano
    RELLENO.visible = cortando && capasRelleno.length > 0; if (!RELLENO.visible) return;
    const conPlafon = PLAFONES.length ? PLAFONES[0].visible : true;
    for (const g of capasRelleno) { const on = g.pl.constant < 500;
      g.base.forEach((m) => (m.visible = on)); g.prox.forEach((m) => (m.visible = on)); g.proxM.forEach((m) => (m.visible = on && conMuebles && g.pl === corte)); g.baseM.forEach((m) => (m.visible = on && conMuebles && g.pl === corte));   // 25 dic: en corte vertical el relleno de muebles abiertos salía como mancha negra g.plafon.forEach((m) => (m.visible = on && conPlafon)); g.tapa.visible = on;
      if (on) { g.pl.coplanarPoint(g.tapa.position); g.tapa.quaternion.setFromUnitVectors(Z0, g.pl.normal); } }
  }
  let modelo = null;
  // ---------- capas y vistas (David, 18 nov noche)
  // Muebles: Con · Sin (cliente). Vista Acabados · Blanco · Líneas (solo interno, ?interno=1).
  // La capa sale de los «extras» del GLB (userData.capa: arquitectura / muebles / deco / luminarias) y, si no vienen, del nombre de la pieza.
  const INTERNO = new URLSearchParams(location.search).get('interno') === '1';
  const RE_MUEBLE = /^(Z-\d|META|LAVADERO|SECADORA|SALA_|BANCA|BANCO|BAR|BURO|CAMA|CAMASTRO|CENTRO|CUADRO|ESCULTURA|FRUTERO|JARRON|LIBRERO|LIBROS|LOUNGE|MESA|MUEBLE|MUEBLES|REFRI|SILLA|SILLON|SOFA|SOMBRILLA|TAPETE|TV|VITRINA|potted|searsia|side|v3|CORTINA|JARDINERA|LAMPARA|PANTALLA)/;
  const capaDe = (o) => { for (let x = o; x; x = x.parent) { const c = x.userData?.capa || x.userData?.layer || x.userData?.capa_dec; if (c) return String(c).toLowerCase(); }
    // bloques horneados (LUZ_*): cada malla es UN material y su nombre es el de la primera pieza del bloque
    // («BARANDAL_…», «CORTINA_riel…»), así que el nombre no sirve: en los mixtos decide el material; los demás son obra
    for (let x = o; x; x = x.parent) if (/^LUZ_/.test(x.name || '')) {
      if (!RE_BLOQUE_MIXTO.test(x.name)) return 'arquitectura';
      const mat = [].concat(o.material || []).map((m) => m?.name || '').join(' ');
      return RE_MAT_QUEDA.test(mat) && !RE_MAT_SEVA.test(mat) ? 'arquitectura' : 'muebles';
    }
    for (let x = o; x; x = x.parent) if (RE_MUEBLE.test(x.name || '') || RE_MUEBLE_HORN.test(x.name || '')) return 'muebles';
    return 'arquitectura'; };
  // 16 dic 2026 (David: «Sin muebles» dejaba cocina, closets, lavabos, sofás, cojines, burós, zapatos, cuadros…):
  // el GLB horneado junta piezas por lightmap y ninguna trae capa. Los bloques LUZ_muebles_* y LUZ_sin_luz mezclan
  // muebles con ventanas, puertas, pilares, barandales, plantas del jardín y luminarias. Ahí se queda solo lo que es
  // arquitectura, jardín o luminaria fija (por material); todo lo demás se va con «Sin». Los LUZ_planta_* son solo obra.
  // Arreglo de fondo: el horneado debe guardar la capa por bloque (regla en la receta de horneado, 16 dic).
  const RE_MUEBLE_HORN = /^(vela_|remate|asa_|charola|canasta|llave_|mono_cuello|fleco|Wooden_Beads)/i;
  const RE_BLOQUE_MIXTO = /^LUZ_(muebles|sin_luz)/i;
  const RE_MAT_QUEDA = new RegExp([
    '^PUERTA_', 'Vidrio_-_', 'DEC_vidrio_calido', 'vidrio_barandal', 'vidrio_cancel', 'vidrio_acanalado', 'Metal_-_', 'Pintura-', 'muro_blanco', 'pintura_gris',
    'barandal', 'Agua', '^Aire', 'Baldosas', 'travertino_crema\\.0', 'travertino_lateral', 'travertino_60x40', 'travertino_pasos', 'cantera', 'ladrillo_boveda',
    'GALARZA', 'PEN_MATERIAL', 'junta_', 'suelo_', 'recubrimiento_', 'estuco_', 'duelas_', 'deck_', 'firme_', 'pisos?_', 'Hormig', 'Pavimento', 'horizonte',
    'pasto', 'Hierba', 'mosaico_vaso', 'agua_', 'espejo_agua', 'piedra_negra_rugosa', 'canto_rodado', 'canto_(blanco|gris|arena)', 'marmol_crema_veta_muro',
    'marmol_blanco_limpio', 'yeso', '^0_', 'MADERA_PAROTA', 'piedra_crema_(jardinera|remate)', 'tierra_(jp|jardinera|corteza)', 'cantera_crema_jardinera',
    'Bark', 'Branch', 'LEAF', 'FLOWER', 'Olive_', 'olive leaves', '^branches', 'LARCH', 'FanPalm', 'corteza_pino', 'quiver_tree', 'fern', 'Leaf_plant',
    'luminaria', '^DEC_led', 'tira_led', 'foco_', 'globo_', 'opalino', 'opal', 'candil', 'colgante', 'arbotante', 'reflector', 'spot_', 'difusor', 'halo_ambar',
    'linea_ambar', 'Lamp light', '^Light\\.', 'lente_', 'emisor', 'negro_mate_lampara', 'cable_negro_lampara', 'cable_acero', 'bronce_oscuro_interior',
    'negro_polvo_exterior', 'negro_interior_reflector', 'negro_mate_banador', 'lino_difusor', 'travertino_poroso', 'sombra_ranura', 'fondo_ranura',
    'acero_inox_barandal', 'acero_negro_mate', 'perfil_bronce\\.001$', 'regadera', 'cespol', 'coladera',
  ].join('|'), 'i');
  // aunque cumplan lo anterior, se van: lámparas de pie y de mesa (deco), puertas de alacenas, closets y aparatos
  const RE_MAT_SEVA = /lampara_pie|lino_pantalla|PUERTA_DEC_laca|PUERTA_DEC_vidrio_closet|PUERTA_DEC_perfil_bronce|PUERTA_DEC_vidrio_puerta_aparato|PUERTA_DEC_aro_champan|tarja/i;
  const MUEBLES = [], TODAS = [];
  const QUEDA_LUZ = /^(lumi_|DEC_(PINTURA|PLAFON|CUMB_(placa|piedra|porcelanato|ladrillo)|0_PISO|perfil|Metal|Madera))/i, SIN_PUERTAS = /^LUZ_(despensa|sala-comedor|vestibulo|S1-3)/, HERRAJE = /^DEC_(perfil|Metal|Madera)/i, SUELTO = /^(botella|caja|CAMPANA|MARIMBA|REFRI|S1-3-sala-juegos)/i;
  const muebleDeCumbres = (o) => { for (let x = o; x; x = x.parent) { if (SUELTO.test(x.name || '')) return true; if (/^LUZ_/.test(x.name || '')) return ![].concat(o.material).some((m) => QUEDA_LUZ.test(m?.name || '') && !(SIN_PUERTAS.test(x.name) && HERRAJE.test(m.name))); } return false; };
  const SOMBRAS_C = []; let SOMBRAS_G = null, texSombraC = null;
  function texSombraContacto() { if (texSombraC) return texSombraC; const c = document.createElement('canvas'); c.width = c.height = 128; const g = c.getContext('2d');
    const r = g.createRadialGradient(64, 64, 8, 64, 64, 64); r.addColorStop(0, 'rgba(0,0,0,1)'); r.addColorStop(0.55, 'rgba(0,0,0,.55)'); r.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = r; g.fillRect(0, 0, 128, 128); texSombraC = new THREE.CanvasTexture(c); return texSombraC; }
  function armarSombrasContacto(LISTA) {
    // fuera: luces, telas sobre camas, cosas colgadas o empotradas a muro (zoclos, jaladeras, alacenas, repisas, cuadros, closets); los grupos horneados LUZ_* del padre no cuentan
    const NO = /LAMPARA|CANDIL|COLGANTE|LUMINARIA|\bLUM_|^LUZ_|\bled\b|cortina|tapete|alfombra|cuadro|espejo|_sombra|SOMBRA|halo|plafon|vidrio|cristal|zoclo|jaladera|nicho|marco|_muro|imagen|puerta|toallero|toalla|_altos|alacena|cancel|coj[i\u00ed]n|manta|repisa|pantalla|closet|elevador|arbotante|balcon|listones|aplanado/i;
    const SI = /mov_|OCT_|dec_|mueble|silla|sofa|sof\u00e1|mesa|cama|buro|sill[o\u00f3]n|banco|taburete|WC|inodoro|lavabo|tina|regadera|lavadora|secadora|boiler|calentador|auto|coche|carro|vehic|camioneta|arbol|\u00e1rbol|olivo|palma|jardinera|maceta|planta|tree/i;
    const grupos = new Map(), v = new THREE.Vector3();
    for (const o of LISTA) { const n = o.name || ''; let cad = n; for (let x = o.parent; x && cad.length < 300; x = x.parent) cad += ' ' + (x.name || '');
      const cadP = cad.replace(/ LUZ_\S+/g, '');
      if (NO.test(cadP) || !SI.test(cad) || [].concat(o.material).every((m) => m.transparent)) continue;
      const pn = o.parent?.name || '', k = (n.includes('__') ? n.split('__')[0] : pn && n.startsWith(pn) ? pn : n).replace(/\.\d{3}$/, '');   /* una huella por pieza (árbol = tronco + copa) */ (grupos.get(k) || grupos.set(k, []).get(k)).push(o); }
    // 18 dic: el piso de la maqueta va en luz alta (HDR); una sombra con textura al 34 % no se notaba. Va sin textura,
    // con desvanecido radial en el shader y opacidad alta para que, tras el tono, quede una sombra suave de contacto.
    const mat = new THREE.MeshBasicMaterial({ color: 0x8f8a82, transparent: true, opacity: 0.6, depthWrite: false, clippingPlanes: PLANOS, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
    mat.onBeforeCompile = (sh) => { sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nvarying vec2 vUvS;').replace('#include <begin_vertex>', '#include <begin_vertex>\nvUvS = uv;');
      sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\nvarying vec2 vUvS;').replace('#include <alphamap_fragment>', '#include <alphamap_fragment>\nfloat dS = length(vUvS - 0.5) * 2.0; diffuseColor.a *= smoothstep(1.0, 0.15, dS);'); };
    SOMBRAS_G = new THREE.Group(); SOMBRAS_G.name = 'DEC_SOMBRAS_CONTACTO'; esc.add(SOMBRAS_G);
    const plano = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
    for (const [k, objs] of grupos) {
      const P = []; let yMin = Infinity, yMax = -Infinity;
      for (const o of objs) { const pos = o.geometry.attributes.position; const paso = Math.max(1, Math.floor(pos.count / 300));
        for (let i = 0; i < pos.count; i += paso) { v.fromBufferAttribute(pos, i).applyMatrix4(o.matrixWorld); P.push(v.x, v.z); yMin = Math.min(yMin, v.y); yMax = Math.max(yMax, v.y); } }
      const n = P.length / 2; if (n < 4 || yMax - yMin < 0.05) continue;
      let mx = 0, mz = 0; for (let i = 0; i < n; i++) { mx += P[2 * i]; mz += P[2 * i + 1]; } mx /= n; mz /= n;
      let sxx = 0, szz = 0, sxz = 0; for (let i = 0; i < n; i++) { const dx = P[2 * i] - mx, dz = P[2 * i + 1] - mz; sxx += dx * dx; szz += dz * dz; sxz += dx * dz; }
      const ang = 0.5 * Math.atan2(2 * sxz, sxx - szz), ca = Math.cos(ang), sa = Math.sin(ang);
      let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity;
      for (let i = 0; i < n; i++) { const dx = P[2 * i] - mx, dz = P[2 * i + 1] - mz, a = dx * ca + dz * sa, b = -dx * sa + dz * ca; a0 = Math.min(a0, a); a1 = Math.max(a1, a); b0 = Math.min(b0, b); b1 = Math.max(b1, b); }
      const la = a1 - a0, lb = b1 - b0; if (Math.max(la, lb) > 7 || Math.max(la, lb) < 0.12) continue;
      const ca0 = (a0 + a1) / 2, cb0 = (b0 + b1) / 2, cx = mx + ca0 * ca - cb0 * sa, cz = mz + ca0 * sa + cb0 * ca;
      const s = new THREE.Mesh(plano, mat); s.name = 'sombraC_' + k; s.raycast = () => {}; s.renderOrder = 1; s.castShadow = s.receiveShadow = false;
      const arbol = /arbol|\u00e1rbol|olivo|palma|tree/i.test(k), h = Math.min(1.2, yMax - yMin);
      // árbol: solo el pie del tronco y la copa cercana (sombra corta); mueble: su huella + un margen corto según su altura
      const fa = arbol ? 0.45 : 1.18 + 0.12 * h, fb = arbol ? 0.45 : 1.18 + 0.12 * h;
      s.position.set(cx, yMin + 0.006, cz); s.rotation.y = -ang; s.scale.set(la * fa + 0.06, 1, lb * fb + 0.06);
      SOMBRAS_G.add(s); SOMBRAS_C.push(s); }
    console.info('[maqueta] sombras de contacto:', SOMBRAS_C.length);
  }
  let _scT = 0;
  function actualizaSombrasC() { if (!SOMBRAS_G || ++_scT % 8) return; const enMaq = vista === 'maqueta'; SOMBRAS_G.visible = enMaq; if (!enMaq) return;
    SOMBRAS_G.visible = enMaq && conMuebles; }
  const MAT_BLANCO = new THREE.MeshStandardMaterial({ color: 0xf3f1ec, roughness: 0.95, metalness: 0, clippingPlanes: PLANOS, side: THREE.DoubleSide });
  const MAT_PLANO = new THREE.MeshBasicMaterial({ color: 0xffffff, clippingPlanes: PLANOS, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
  const MAT_LINEA = new THREE.LineBasicMaterial({ color: 0x111111, clippingPlanes: PLANOS });
  // 18 dic 2026 (Arquitecto DEC: «que no se vean colorcitos raros… estilo blanco y negro con sombras de la maqueta, tipo SketchUp»):
  // vista «Maqueta» = caras blancas, aristas negras y sombras del sol; el vidrio en gris claro translúcido. Es la vista de entrada.
  // 18 dic 2026 (Arquitecto DEC, por voz): «no se deben de ver esas líneas… como si fuera una maqueta real… de papel batería»:
  // sin aristas negras; papel batería = blanco cálido mate con grano de fibra (ruido en coordenadas del mundo, el modelo no trae UV).
  const MAT_MAQ = new THREE.MeshStandardMaterial({ color: 0xece5d7, roughness: 0.95, metalness: 0, clippingPlanes: PLANOS, side: THREE.DoubleSide });
  const TEX_PAPEL_N = new THREE.TextureLoader().load('recorrido/papel_n.jpg'); TEX_PAPEL_N.wrapS = TEX_PAPEL_N.wrapT = THREE.RepeatWrapping;
  MAT_MAQ.clipShadows = true;   // en luz de despacho la sombra respeta el corte (se ve adentro); con Luz solar manda DEPTH_SIN_CORTE
  const papel = (sh) => { sh.uniforms.uPapelN = { value: TEX_PAPEL_N };
    sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vMundoP;\nvarying vec3 vMundoN;').replace('#include <worldpos_vertex>', '#include <worldpos_vertex>\nvMundoP = (modelMatrix * vec4(transformed, 1.0)).xyz;\nvMundoN = normalize(mat3(modelMatrix) * objectNormal);');
    sh.fragmentShader = sh.fragmentShader.replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
{ vec3 wn = normalize(vMundoN) * faceDirection; vec3 w = pow(abs(wn), vec3(4.0)); w /= (w.x + w.y + w.z);
  vec3 tx = texture2D(uPapelN, vMundoP.zy * 1.6).xyz * 2.0 - 1.0, ty = texture2D(uPapelN, vMundoP.xz * 1.6).xyz * 2.0 - 1.0, tz = texture2D(uPapelN, vMundoP.xy * 1.6).xyz * 2.0 - 1.0;
  vec3 off = w.x * vec3(0.0, tx.y, tx.x) + w.y * vec3(ty.x, 0.0, ty.y) + w.z * vec3(tz.x, tz.y, 0.0);
  normal = normalize((viewMatrix * vec4(normalize(wn + off * 0.35), 0.0)).xyz); }`).replace('#include <common>', `#include <common>
uniform sampler2D uPapelN;
varying vec3 vMundoP;
varying vec3 vMundoN;
float hashP(vec3 p) { p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float ruidoP(vec3 x) { vec3 i = floor(x), f = fract(x); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(hashP(i), hashP(i + vec3(1,0,0)), f.x), mix(hashP(i + vec3(0,1,0)), hashP(i + vec3(1,1,0)), f.x), f.y),
             mix(mix(hashP(i + vec3(0,0,1)), hashP(i + vec3(1,0,1)), f.x), mix(hashP(i + vec3(0,1,1)), hashP(i + vec3(1,1,1)), f.x), f.y), f.z); }`)
      .replace('#include <color_fragment>', `#include <color_fragment>

// grano apagado 18 dic: «sin ruido»`);
  };
  // fondo de estudio (foto de referencia del Arquitecto DEC, 18 dic): negro arriba que aclara hacia el centro, como maqueta fotografiada
  if (!document.getElementById('curvaMaqueta')) { const d = document.createElement('div'); d.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden';
    const t = '0 0.02 0.06 0.13 0.24 0.38 0.53 0.67 0.79 0.88 0.95 1';
    d.innerHTML = `<svg width="0" height="0"><filter id="curvaMaqueta" color-interpolation-filters="sRGB"><feComponentTransfer><feFuncR type="table" tableValues="${t}"/><feFuncG type="table" tableValues="${t}"/><feFuncB type="table" tableValues="${t}"/></feComponentTransfer></filter></svg>`;
    document.body.appendChild(d); }
  let _baseDif = null;
  const BASE_DIFUSA = () => { if (_baseDif) return _baseDif; const c = document.createElement('canvas'); c.width = c.height = 1024; const g = c.getContext('2d');
    const f = Math.min(0.9, (radio * 1.1) / 300), gr = g.createRadialGradient(512, 512, 0, 512, 512, 512);
    gr.addColorStop(0, '#e6e2da'); gr.addColorStop(f, '#ddd8cf'); gr.addColorStop(Math.min(0.98, f * 2.6), '#111112'); gr.addColorStop(1, '#111112');
    g.fillStyle = gr; g.fillRect(0, 0, 1024, 1024); _baseDif = new THREE.CanvasTexture(c); _baseDif.colorSpace = THREE.SRGBColorSpace; return _baseDif; };
  let _fondoEst = null;
  const FONDO_ESTUDIO = () => { if (_fondoEst) return _fondoEst; const c = document.createElement('canvas'); c.width = 16; c.height = 512; const g = c.getContext('2d');
    const gr = g.createLinearGradient(0, 0, 0, 512); gr.addColorStop(0, '#050506'); gr.addColorStop(1, '#111112'); g.fillStyle = gr; g.fillRect(0, 0, 16, 512);
    _fondoEst = new THREE.CanvasTexture(c); _fondoEst.colorSpace = THREE.SRGBColorSpace; return _fondoEst; };
  // vegetación de la maqueta (Arquitecto DEC, 18 dic): sepia muy clarito, como árboles de maqueta; se conserva el recorte (alfa) de cada hoja
  const _sepia = new Map();
  const hojaSepia = (m0) => { const m = Array.isArray(m0) ? m0[0] : m0; if (!m) return null; const veg = /arbol|árbol|tree|hoja|leaf|foliage|planta|plant|pasto|grass|tronco|bark|rama|branch|arbusto|bush|olivo|follaje/i.test(m.name || ''); if (!veg && !(m.alphaTest > 0)) return null; if (_sepia.has(m)) return _sepia.get(m);
    const h = new THREE.MeshStandardMaterial({ color: 0xece5d8, emissive: 0x8a7f6c, emissiveIntensity: 0.55, roughness: 1, metalness: 0, map: m.alphaTest > 0 ? m.map || null : null, alphaTest: m.alphaTest > 0 ? m.alphaTest : 0, side: THREE.DoubleSide, clippingPlanes: PLANOS });
    if (h.map) h.onBeforeCompile = (sh) => { sh.fragmentShader = sh.fragmentShader.replace('#include <map_fragment>', '#ifdef USE_MAP\n  diffuseColor.a *= texture2D(map, vMapUv).a;\n#endif'); };
    h.customProgramCacheKey = () => 'hojaSepia'; _sepia.set(m, h); return h; };
  // 🧍 Escalas humanas (Arquitecto DEC, 18 dic, como en sus fotos de maquetas): figuras de papel de 1.75 m de pie en exteriores; solo en vista Maqueta
  let ESCALAS = null;
  function escalasHumanas(mod) { if (ESCALAS) return; ESCALAS = new THREE.Group(); ESCALAS.name = 'escalas_humanas';
    // lugares (Arquitecto DEC): cochera, balcones, jardín y terraza semicubierta → afuera de los espacios interiores de las plantas;
    // de 2 a 4 bajo techo en planta baja (cochera/terraza), 2-3 a cielo abierto (jardín) y 2 en planta alta (balcones)
    const cuerpo = new THREE.CylinderGeometry(0.13, 0.2, 1.42, 20); cuerpo.translate(0, 0.71, 0);
    const cabeza = new THREE.SphereGeometry(0.12, 20, 14); cabeza.translate(0, 1.6, 0);
    const dentro = (poli, X, Y) => { let c = false; for (let a = 0, b = poli.length - 1; a < poli.length; b = a++) { const [xa, ya] = poli[a], [xb, yb] = poli[b]; if ((ya > Y) !== (yb > Y) && X < (xb - xa) * (Y - ya) / (yb - ya) + xa) c = !c; } return c; };
    const interior = (k, p) => (D.niveles?.[k]?.espacios || []).some((e) => e.poli && dentro(e.poli, p.x, -p.z));
    const ray = new THREE.Raycaster(), abajo = new THREE.Vector3(0, -1, 0), arriba = new THREE.Vector3(0, 1, 0);
    const b = new THREE.Box3().setFromObject(mod), alto = b.max.y + 5, cand = { techo: [], cielo: [], balcon: [] };
    const solido = (h) => h.object.visible && !h.object.userData._vidrio && !([].concat(h.object.material)[0]?.alphaTest > 0) && !/arbol|tree|hoja|leaf|planta|pasto|grass/i.test(h.object.name + ' ' + ([].concat(h.object.material)[0]?.name || ''));
    for (let x = b.min.x + 1; x < b.max.x - 1; x += 1.3) for (let z = b.min.z + 1; z < b.max.z - 1; z += 1.3) {
      for (const y0 of [alto, 3.6, 0.4 + 2.6]) {   // desde arriba de todo y bajo cada losa
        ray.set(new THREE.Vector3(x, y0, z), abajo); ray.far = Infinity; const hit = ray.intersectObject(mod, true).find(solido);
        if (!hit || !hit.face || hit.face.normal.y < 0.5) continue; const p = hit.point;
        const nivel = p.y > 3.2 && p.y < 4.3 ? 'pa' : p.y > -0.6 && p.y < 1.3 ? 'pb' : null; if (!nivel || interior(nivel, p)) continue;
        let libre = true; for (let k = 0; k < 8 && libre; k++) { ray.set(p.clone().add(new THREE.Vector3(0, 1.0, 0)), new THREE.Vector3(Math.cos(k * Math.PI / 4), 0, Math.sin(k * Math.PI / 4))); ray.far = 0.55; if (ray.intersectObject(mod, true).some(solido)) libre = false; }
        ray.set(p.clone().add(new THREE.Vector3(0, 0.2, 0)), arriba); ray.far = 2.0; if (ray.intersectObject(mod, true).some(solido)) libre = false;   // cabe de pie
        if (!libre) continue; ray.far = 5;
        const techado = ray.intersectObject(mod, true).some(solido);
        (nivel === 'pa' ? cand.balcon : techado ? cand.techo : cand.cielo).push(p.clone());
      }
    }
    const puestas = [], toma = (lista, n) => { for (const p of lista.map((q) => [Math.abs(Math.sin(q.x * 12.9898 + q.z * 78.233) * 43758.5453) % 1, q]).sort((u, w) => u[0] - w[0]).map((u) => u[1])) { if (n <= 0) break; if (puestas.some((q) => q.distanceTo(p) < 4)) continue; puestas.push(p); n--; } };
    toma(cand.techo, 3); toma(cand.balcon, 2); toma(cand.cielo, 3);
    for (const p of puestas) [cuerpo, cabeza].forEach((g) => { const m = new THREE.Mesh(g, MAT_MAQ); m.position.copy(p); m.castShadow = m.receiveShadow = true; ESCALAS.add(m); });
    console.info('escalas humanas', { techo: cand.techo.length, cielo: cand.cielo.length, balcon: cand.balcon.length, puestas: puestas.length });
    ESCALAS.visible = false; esc.add(ESCALAS); }
  const MAT_CANCEL = new THREE.MeshStandardMaterial({ color: 0x5a4a3a, roughness: 0.6, metalness: 0.1, clippingPlanes: PLANOS, side: THREE.DoubleSide });
  pintaCorte(MAT_CANCEL);
  const RX_CANCEL = /alum|metal|negro|herrer|marco|perfil|acero|duranodic|cancel/i;
  const esCancel = (o) => { const n = (o.name || '') + ' ' + (o.parent?.name || ''); if (!/(^|\s)(Window|Door)\|/.test(n)) return false; const m = [].concat(o.userData._mat || o.material)[0]; return RX_CANCEL.test(m?.name || ''); };
  let _PASTO = null;
  const _SINCORTE = new Map();
  const matPasto = () => { if (_PASTO) return _PASTO; _PASTO = MAT_MAQ.clone(); _PASTO.color.setHex(0xd4cec1); _PASTO.onBeforeCompile = MAT_MAQ.onBeforeCompile; _PASTO.customProgramCacheKey = () => 'pasto_maq'; _PASTO.clippingPlanes = PLANOS; _PASTO.clipShadows = true; return _PASTO; };
  let LUZ_INT = null;
  // un foco cálido sin sombra por grupo de vidrios (malla de 4 m), máximo 14, 1.2 m hacia adentro del centro del vidrio
  function luzInterior() { if (LUZ_INT) return LUZ_INT; const grupos = new Map(), b = new THREE.Box3(), c = new THREE.Vector3();
    esc.traverse((o) => { if (!o.isMesh || !o.userData._vidrio) return; b.setFromObject(o); if (b.isEmpty()) return; b.getCenter(c);
      const k = `${Math.round(c.x / 4)},${Math.round(c.y / 3)},${Math.round(c.z / 4)}`; const gq = grupos.get(k) || { p: new THREE.Vector3(), a: 0 };
      const sz = b.getSize(new THREE.Vector3()); const area = Math.max(sz.x, sz.z) * sz.y; gq.p.addScaledVector(c, area); gq.a += area; grupos.set(k, gq); });
    const lista = [...grupos.values()].filter((g) => g.a > 0.5).sort((x, y) => y.a - x.a).slice(0, 14);
    LUZ_INT = lista.map((g) => { const p = g.p.divideScalar(g.a); const l = new THREE.PointLight(0xffc690, 0, 7, 1.6);   // 18 dic: cálido-neutro (antes 0xffa84d quemaba en naranja)
      const haciaC = new THREE.Vector3(centro.x - p.x, 0, centro.z - p.z).normalize(); l.position.copy(p).addScaledVector(haciaC, 1.2); l.position.y -= 0.3; esc.add(l); return l; });
    for (const [k, z0] of Object.entries(PISO_NOMBRE)) for (const e of D.niveles?.[k]?.espacios || []) { const P = e.poli; if (!P || e.vacio) continue;
      let A = 0, cx = 0, cy = 0; for (let i = 0; i < P.length; i++) { const [x0, y0] = P[i], [x1, y1] = P[(i + 1) % P.length], c = x0 * y1 - x1 * y0; A += c; cx += (x0 + x1) * c; cy += (y0 + y1) * c; }
      if (Math.abs(A) < 1e-6) continue; A /= 2; cx /= 6 * A; cy /= 6 * A;
      const l = new THREE.PointLight(0xffcc98, 0, Math.max(5, Math.sqrt(Math.abs(A)) * 1.6), 1.4); l.position.set(cx, z0 + 2.2, -cy); esc.add(l); LUZ_INT.push(l); }
    return LUZ_INT; }
  const MAT_VIDRIO_MAQ = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: .08,   /* lámina de acrílico de 1 mm */ metalness: 0, transparent: true, opacity: .28, depthWrite: false, clippingPlanes: PLANOS, side: THREE.DoubleSide });
  pintaCorte(MAT_BLANCO); pintaCorte(MAT_PLANO); pintaCorte(MAT_MAQ);
  // papel batería (fotos de referencia del Arquitecto DEC, 18 dic): marfil cálido mate; lo cortado se ve como el canto del cartón, no negro
  const CORTE_PAPEL = 0xb3a993, K_PAPEL = 'vec3(0.702, 0.663, 0.576)';
  { const oc = MAT_MAQ.onBeforeCompile; MAT_MAQ.onBeforeCompile = (sh) => { oc(sh); papel(sh); };   // 18 dic: lo cortado en negro (Arquitecto DEC)
 MAT_MAQ.customProgramCacheKey = () => 'papelBateria'; }
  const MAT_MUEBLE = MAT_MAQ.clone(); MAT_MUEBLE.clippingPlanes = PLANOS; MAT_MUEBLE.onBeforeCompile = (sh) => { MAT_MAQ.onBeforeCompile(sh); sh.uniforms.uProf = UPROF_M; }; MAT_MUEBLE.customProgramCacheKey = () => 'papelMueble';
  let lineas = null, vista = 'acabados', conMuebles = true;
  function ponMuebles(on) { conMuebles = on; MUEBLES.forEach((o) => (o.visible = on)); cont.querySelectorAll('#filaMuebles [data-mu]').forEach((b) => b.classList.toggle('on', (b.dataset.mu === '1') === on)); }
  function hazLineas() {   // se calcula solo la primera vez que se activa «Líneas»
    const t0 = performance.now(); lineas = [];
    for (const o of TODAS) { if (o.userData._vidrio || (o.geometry.index ? o.geometry.index.count : o.geometry.attributes.position.count) > 240000) continue; const l = new THREE.LineSegments(new THREE.EdgesGeometry(o.geometry, 28), MAT_LINEA); l.raycast = () => {}; l.visible = false; o.add(l); lineas.push(l); }
    console.info('[maqueta] líneas', lineas.length, Math.round(performance.now() - t0), 'ms');
  }
  function ponVista(v) {
    vista = v; if (v === 'lineas' && !lineas) hazLineas();
    const papel1 = (m) => /hierba|pasto|c[eé]sped|grass/i.test(m?.name || '') ? matPasto() : hojaSepia(m) || MAT_MAQ;
    const papelDe = (o, x) => { const r = papel1(x); return r === MAT_MAQ && !esObra(o) ? MAT_MUEBLE : r; };
    // 18 dic: el terreno y la banqueta no los corta el plano horizontal (su corte salía como franja negra en el fondo)
    const esTerreno = (o) => { if (o.userData._terr == null) { let n = false; for (let x = o; x; x = x.parent) if (/terreno|BANQUETA/i.test(x.name || '')) { n = true; break; } o.userData._terr = n && new THREE.Box3().setFromObject(o).min.y < 0.6; } return o.userData._terr; };   // solo lo que nace en el suelo (no las losas altas)
    const sinCorte = (m) => { if (!m) return m; let t = _SINCORTE.get(m); if (!t) { t = m.clone(); t.onBeforeCompile = m.onBeforeCompile; const k = m.customProgramCacheKey?.() || m.uuid; t.customProgramCacheKey = () => k + '_sc'; t.clippingPlanes = [corteL, corteT, ...CAJA, ...SEC, ...NIV]; t.clipShadows = true; _SINCORTE.set(m, t); } return t; };
    for (const o of TODAS) { if (o.userData._cs == null) o.userData._cs = o.castShadow; o.castShadow = v === 'maqueta' && esTerreno(o) ? false : o.userData._cs;   // 18 dic: el terreno no echa sombra sobre el jardín
      if (o.userData._vidrio) { o.material = v === 'maqueta' ? MAT_VIDRIO_MAQ : o.userData._mat; continue; } o.material = v === 'acabados' ? o.userData._mat : v === 'blanco' ? MAT_BLANCO : v === 'maqueta' ? (esCancel(o) ? MAT_CANCEL : (esTerreno(o) ? (Array.isArray(o.userData._mat) ? o.userData._mat.map((x) => sinCorte(papel1(x))) : sinCorte(papel1(o.userData._mat))) : Array.isArray(o.userData._mat) ? o.userData._mat.map((x) => papelDe(o, x)) : papelDe(o, o.userData._mat))) : MAT_PLANO; }
    lineas?.forEach((l) => (l.visible = v === 'lineas'));
    esc.background = v === 'lineas' ? new THREE.Color(0xffffff) : FONDO; piso.material.color.set(v === 'lineas' ? 0xffffff : TONO_FONDO);
    ren.shadowMap.enabled = v !== 'lineas'; sol.castShadow = v !== 'lineas';
    // papel batería: más luz y menos relleno → cada cara de la maqueta toma su propio tono, como cartón blanco al sol
    esc.traverse((o) => { const m = o.material; if (o.isMesh && m && m.isMeshBasicMaterial && m.toneMapped === false && [COLOR_CORTE, CORTE_PAPEL].includes(m.color.getHex())) m.color.setHex(COLOR_CORTE); });
    sol.shadow.normalBias = v === 'maqueta' ? 0.045 : 0; sol.shadow.bias = v === 'maqueta' ? -0.0002 : -0.0004; sol.shadow.radius = v === 'maqueta' ? 7 : 1; sol.shadow.blurSamples = 16;
    { const t = v === 'maqueta' ? THREE.PCFShadowMap : THREE.PCFSoftShadowMap; if (ren.shadowMap.type !== t) { ren.shadowMap.type = t; esc.traverse((o) => { if (o.material) (Array.isArray(o.material) ? o.material : [o.material]).forEach((m) => (m.needsUpdate = true)); }); [MAT_MAQ, MAT_VIDRIO_MAQ].forEach((m) => (m.needsUpdate = true)); } }
    if (v === 'maqueta' && sol.shadow.mapSize.x < 4096) { sol.shadow.mapSize.set(4096, 4096); sol.shadow.map?.dispose(); sol.shadow.map = null; }
    if (ESCALAS) ESCALAS.visible = v === 'maqueta';
    // el pasto no se representa en volumen (Arquitecto DEC, 18 dic): fuera mechones, láminas y matas bajas (< 0.8 m); el piso de pasto va en papel más oscuro
    for (const o of TODAS) { if (o.userData._baja == null) { const m = [].concat(o.userData._mat || o.material)[0]; const veg = /mechon|briznas|pasto_alto|hierba_[abc]/i.test((o.name || '') + ' ' + (m?.name || ''));   // 18 dic: solo pasto en volumen; la superficie de pasto se queda (papel 10 % más oscuro)
        o.userData._baja = veg && new THREE.Box3().setFromObject(o).getSize(new THREE.Vector3()).y < 0.8; }
      if (o.userData._baja && !o.userData._basura) o.visible = v !== 'maqueta'; }
    for (const o of TODAS) { const n = (o.name || '') + ' ' + (o.parent?.name || '') + ' ' + ([].concat(o.userData._mat || o.material)[0]?.name || ''); if (/pasto|grass|c[eé]sped|mechon/i.test(n)) o.visible = v !== 'maqueta'; }
    setTimeout(luzDespacho, 0);
    ren.toneMappingExposure = v === 'maqueta' ? 1.05 : (HORN?.exposicion ?? 1.0); hemi.intensity = v === 'maqueta' ? 1.35 : 1.7; sol.intensity = v === 'maqueta' ? 4.4 : 2.6;
    // curva tipo Photoshop (Arquitecto DEC, 18 dic: «demasiado suavizado… más contraste… como maqueta real en el despacho»):
    // menos relleno y más sol, más una curva en S suave sobre la imagen final; solo en la vista Maqueta
    ren.domElement.style.filter = v === 'maqueta' ? 'url(#curvaMaqueta)' : '';
    hemi.color.set(v === 'maqueta' ? 0xffffff : 0xf4f1ea); hemi.groundColor.set(v === 'maqueta' ? 0xdedcd8 : 0xb8b2a6);
    // base de papel que se difumina hacia el fondo negro desde el nivel cero (foto de referencia, 18 dic): degradado radial en el piso
    if (v === 'maqueta') { esc.background = FONDO_ESTUDIO(); piso.material.color.set(0xffffff); piso.material.map = BASE_DIFUSA(); piso.position.x = centro.x; piso.position.z = centro.z; }
    else { piso.material.map = null; }
    piso.material.needsUpdate = true;
    cont.querySelectorAll('#filaVista [data-vi]').forEach((b) => b.classList.toggle('on', b.dataset.vi === v));
  }
  let centro = new THREE.Vector3(), radio = 20, encuadreInicial = null, viaje = null;
  const LIM = { x0: 27, x1: 43, z0: -23, z1: 13 };
  const carga = cont.querySelector('#maqCarga');
  document.body.classList.add('maq-cargando');   // ronda 2: herramientas ocultas hasta que la maqueta esté lista
  const draco = new DRACOLoader(); draco.setDecoderPath('https://cdn.jsdelivr.net/npm/three@0.170.0/examples/jsm/libs/draco/gltf/');
  const cargador = new GLTFLoader(); cargador.setDRACOLoader(draco); cargador.setMeshoptDecoder(MeshoptDecoder);
  const ktx2 = new KTX2Loader().setTranscoderPath('https://cdn.jsdelivr.net/npm/three@0.170.0/examples/jsm/libs/basis/').detectSupport(ren);
  cargador.setKTX2Loader(ktx2);
  // --- lightmaps del recorrido (mismo criterio que visor.js: clave por nombre del objeto o de sus padres, si no por material) ---
  const norm = (n) => String(n || '').trim().replace(/\s+/g, '_').replace(/[\[\]\.:\/]/g, '').toLowerCase();
  const LM = new Map(), LM_URL = HORN?.lightmaps || {};
  const cargarLM = () => Promise.all(Object.entries(LM_URL).map(([k, u]) => new Promise((ok) => (/\.ktx2(\?|$)/i.test(u) ? ktx2 : new THREE.TextureLoader()).load(u,
    (t) => { t.channel = 1; t.flipY = false; t.colorSpace = HORN?.srgb ? THREE.SRGBColorSpace : THREE.LinearSRGBColorSpace; t.needsUpdate = true; LM.set(norm(k), t); ok(); }, undefined, () => { console.warn('[maqueta] sin lightmap', u); ok(); }))));
  const lmPromesa = HORN ? cargarLM() : Promise.resolve();
  // Materiales crudos de Archicad que nunca deben verse (azotea magenta = Pintura-_Burdeos; cantos cobre = Ladrillo_-_Rojo; violeta)
  const CRUDO_BLANCO = /^(Pintura-_Burdeos|Ladrillo_-_Rojo|Pintura-_Violeta|0_YESO|0_P1|0_P2|0_P3|Pintura-_Cadmio_Amarillo)/;
  const esMagenta = (c) => c && c.r > 0.35 && c.g < 0.2 && c.b > 0.15;
  window.__maquetaAlertas = [];
  // 16 dic 2026 (ronda final de interfaz, solo visor): césped menos saturado y calle menos negra. Ajuste en el shader del material
  // (saturación, multiplicar, sumar), sin texturas nuevas ni pasos de render. Se apaga con datos.json → maqueta.ajuste_exterior: false.
  const AJUSTE_EXT = M.ajuste_exterior === false ? [] : [[/^Hierba|pasto|c[eé]sped/i, 0.55, 1.0, 0.0], [/Asfalto/i, 0.6, 0.6, 0.16]];
  const ajusteExt = (b) => { const a = b && !b.userData?._ajExt && AJUSTE_EXT.find(([re]) => re.test(b.name || '')); if (!a) return; const [, sat, mul, add] = a; b.userData._ajExt = 1;
    b.onBeforeCompile = (sh) => { sh.fragmentShader = sh.fragmentShader.replace('#include <map_fragment>', `#include <map_fragment>
      { float l = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114)); diffuseColor.rgb = mix(vec3(l), diffuseColor.rgb, ${sat.toFixed(2)}) * ${mul.toFixed(2)} + ${add.toFixed(2)}; }`); };
    b.customProgramCacheKey = () => 'ajExt' + sat + mul + add; b.needsUpdate = true; };
  const cacheBasic = new Map();
  const basicCon = (m, t, k) => { const id = m.uuid + '|' + k; if (cacheBasic.has(id)) return cacheBasic.get(id);
    if (window.__vector) { const b = new THREE.MeshLambertMaterial({ name: m.name, color: new THREE.Color(0.55, 0.55, 0.55), map: t, emissive: 0xffffff, emissiveMap: t,
      emissiveIntensity: 1, transparent: !!m.transparent, opacity: m.opacity ?? 1, alphaTest: m.alphaTest || 0, alphaMap: m.alphaMap || null }); cacheBasic.set(id, b); return b; }
    const b = new THREE.MeshBasicMaterial({ name: m.name, map: m.map || null, color: m.color ? m.color.clone() : new THREE.Color(1, 1, 1), lightMap: t,
      lightMapIntensity: HORN.intensidad ?? Math.PI, transparent: !!m.transparent, opacity: m.opacity ?? 1, alphaTest: m.alphaTest || 0, alphaMap: m.alphaMap || null });
    cacheBasic.set(id, b); return b; };
  // 18 dic 2026: la maqueta de ArchiCAD va como recurso aparte (/_blob/…, GLB en base64 dentro de un JSON): se arma un blob y se carga de ahí
  const abrirUrl = (url) => !/(_blob\/|\.b64\.json)/.test(url) ? Promise.resolve(url) : fetch(url).then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.arrayBuffer(); })
    .then((buf) => { const m = new Uint8Array(buf, 0, 4); if (m[0] === 0x67 && m[1] === 0x6c && m[2] === 0x54 && m[3] === 0x46) return URL.createObjectURL(new Blob([buf], { type: 'model/gltf-binary' }));   // 18 dic: el recurso puede venir como GLB directo o como JSON base64
      const j = JSON.parse(new TextDecoder().decode(buf)), b = atob(j.glb_b64), u8 = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u8[i] = b.charCodeAt(i); return URL.createObjectURL(new Blob([u8], { type: 'model/gltf-binary' })); });
  const cargar = (url, respaldo) => lmPromesa.then(() => abrirUrl(url)).catch((e) => { if (respaldo) { console.warn('[maqueta] no abrió', url, e); return null; } throw e; }).then((u) => u === null ? cargar(respaldo, null) : cargador.load(u, (g) => {
    const mod = g.scene;
    mod.traverse((o) => { if (/^dec_fach_tapete/i.test(o.name || '')) o.visible = false; });   // 18 dic (Arquitecto DEC): el tapete del acceso principal no va en ninguna parte del proyecto
    if (HORN) { mod.traverse((o) => { if (o.isMesh && [].concat(o.material).some((m) => /horizonte/i.test(m?.name || ''))) o.visible = false; /* 10 dic: por material; por nombre escondía cama y muebles */ }); }
    mod.traverse((o) => {
      if (!o.isMesh || !o.visible) return;
      o.castShadow = true; o.receiveShadow = true;
      // 18 dic 2026, regla del Arquitecto DEC «para que así no haga estudios solares fake»: la sombra la hace SIEMPRE la casa completa.
      // La pasada de sombras usa un material de profundidad SIN planos de corte: al cortar por nivel o con «Corte», las losas y muros
      // de arriba siguen tapando el sol y no entra luz a los interiores techados.
      if (!(o.material && [].concat(o.material).some((m) => m.transparent))) o.customDepthMaterial = DEPTH_SIN_CORTE;
      if (HORN) {
        let clave = null; for (let x = o; x && x !== mod; x = x.parent) { const k = norm(x.name); if (LM.has(k)) { clave = k; break; } }
        if (!clave) for (const m of (Array.isArray(o.material) ? o.material : [o.material])) { const k = norm(m?.name); if (LM.has(k)) { clave = k; break; } }
        const fix = (m) => { if (m && /^Pintura-_Gris_Claro/.test(m.name || '')) { m.color?.set(0xb4b3af); m.map = null; m.needsUpdate = true; return m; } if (m && /^Pintura-_Gris_Oscuro/.test(m.name || '')) { m.color?.set(0x6a6a67); m.map = null; m.needsUpdate = true; return m; } if (m && (CRUDO_BLANCO.test(m.name || '') || esMagenta(m.color))) { if (esMagenta(m.color)) window.__maquetaAlertas.push(m.name); m.color?.set(0xeeebe5); m.map = null; m.needsUpdate = true; } return m; };
        const t = clave && o.geometry.attributes.uv1 ? LM.get(clave) : null;
        const mats = (Array.isArray(o.material) ? o.material : [o.material]).map(fix);
        window.__maqueta = window.__maqueta || { con: 0, sin: 0, lm: LM.size, sinClave: [] }; if (t) window.__maqueta.con++; else { window.__maqueta.sin++; if (window.__maqueta.sinClave.length < 40) window.__maqueta.sinClave.push(o.name + (clave ? '(sin uv1)' : '')); }
        if (t) { const nb = mats.map((m) => (m && !m.transparent && !(m.transmission > 0) && !/vidrio|cristal|glass/i.test(m.name || "") ? basicCon(m, t, clave) : m)); o.material = Array.isArray(o.material) ? nb : nb[0]; o.castShadow = false; o.receiveShadow = false; }
        else o.material = Array.isArray(o.material) ? mats : mats[0];
      }
      (Array.isArray(o.material) ? o.material : [o.material]).forEach((m) => {
        // 7 dic 2026: con UN material de «transmisión» (botellas, jabón, vela, velo, globo opalino) three.js dibuja toda la casa dos veces
        // por cuadro. En la maqueta se cambian por transparencia simple; la cera y el jabón quedan opacos.
        if (/Negro_Marfil/i.test(m.name || '')) { m.transparent = true; m.opacity = 0.3; m.color?.set(0x2a2a2a); m.needsUpdate = true; }   // 10 dic: ventanas verticales de baños (vidrio modelado con pintura negra en Archicad)
        if (/vidrio|cristal|glass/i.test(m.name || '') && !/espejo|negro|opalo|humo|ambar|ámbar/i.test(m.name || '')) { m.transmission = 0; m.transparent = true; if (/acanalado|satinado|esmerilado/i.test(m.name || '')) { m.opacity = 0.62; m.color?.set(0xf3f3f0); m.map = null; } else { m.opacity = 0.3; m.color?.set(0xa9bcc4); if ('roughness' in m) { m.roughness = 0.06; m.metalness = 0.15; } } m.needsUpdate = true; }   // 16 dic: vidrio que se lee como vidrio desde afuera (antes 0.18 casi invisible)   // 10 dic: vidrios de ventana/cancel transparentes en la maqueta
        if (m.transmission > 0) { m.transmission = 0; if (/cera|jabon/i.test(m.name)) { m.transparent = false; m.opacity = 1; } else { m.transparent = true; m.opacity = Math.min(m.opacity ?? 1, 0.5); } m.needsUpdate = true; }
        // el follaje trae alfa recortado (opacidad 1) y no es cristal; los domos van esmerilados (regla DEC) y el agua se ve como agua
        if (m.transparent && m.opacity >= 0.99) { m.transparent = false; m.alphaTest = 0.5; }
        else if (m.transparent && /esmerilado/i.test(m.name)) { m.opacity = 0.62; m.color.set(0xf3f3f0); }
        else if (m.transparent && /agua/i.test(m.name)) { m.opacity = 0.72; m.color.set(0x6fb7c4); }
        m.clippingPlanes = PLANOS; m.clipShadows = true; if (!m.isMeshBasicMaterial) m.lightMap = null; m.side = THREE.DoubleSide;
        if (m.transparent) { m.depthWrite = false; o.castShadow = false; o.renderOrder = 2; }   // cristales (alpha 0.18): sin artefactos de orden ni sombra
        pintaCorte(m);   // 12 dic: cara trasera negra al cortar
      });
    });
    esc.add(mod); modelo = mod;
    { const bl = new Map(); mod.updateMatrixWorld(true); mod.traverse((o) => { if (!o.isMesh || !/Wall/.test(o.name || '')) return; if (new THREE.Box3().setFromObject(o).max.z > -8) return;   // muros de la parte de atrás (Y > 8)
      const un = (m) => { if (!m || !/0P5/.test(m.name || '')) return m; if (!bl.has(m)) { const c = m.clone(); c.color?.set(0xf2f1ee); c.map = null; c.needsUpdate = true; bl.set(m, c); } return bl.get(m); };
      o.material = Array.isArray(o.material) ? o.material.map(un) : un(o.material); }); }
    // 18 dic (Arquitecto DEC): sin basura en el fondo — fuera piezas sueltas lejos de la casa o más grandes que ella
    { const caja = new THREE.Box3(); mod.updateMatrixWorld(true); mod.traverse((o) => { if (o.isMesh && /^(WallStandardCase|Wall|Slab)\|/.test(o.name)) caja.expandByObject(o); });
      let nMS = 0; mod.traverse((o) => { if (o.isMesh && /^(WallStandardCase|Wall|Slab)\|/.test(o.name)) nMS++; }); if (nMS < 20) caja.makeEmpty();   // Cumbres: GLB unido por zona
      if (!caja.isEmpty()) { const tam = caja.getSize(new THREE.Vector3()), amp = caja.clone().expandByScalar(3);
        mod.traverse((o) => { if (!o.isMesh) return; const b = new THREE.Box3().setFromObject(o), c = b.getCenter(new THREE.Vector3()), t = b.getSize(new THREE.Vector3());
          if (!amp.containsPoint(c) || t.x > tam.x * 1.3 || t.z > tam.z * 1.3) { o.visible = false; o.userData._basura = true; } }); } }
    // 7 dic 2026 (David: «con muebles la maqueta se hace muy lenta»): los muebles eran 3,466 piezas sueltas → más de 13 mil dibujos
    // por cuadro. Se funden por material todas las piezas que no son arquitectura (muebles, deco, lámparas, fijos); «Sin» las sigue ocultando.
    // Los cristales y piezas transparentes se quedan sueltas (necesitan su orden de dibujo).
    // 18 dic: las sombras de contacto se miden ANTES de fundir los muebles (cada pieza con su nombre y su huella real)
    { mod.updateMatrixWorld(true); const pre = []; mod.traverse((o) => { if (!o.isMesh || !o.visible || /^(arquitectura|empotradas|empotrados_plafon)$/.test(capaDe(o))) return;
        for (let x = o.parent; x; x = x.parent) if (!x.visible) return; pre.push(o); });
      try { if (!/sinSombrasC/.test(location.search)) armarSombrasContacto(pre); } catch (e) { console.warn('[maqueta] sombras de contacto:', e.message); } }
    { const t0 = performance.now(); mod.updateMatrixWorld(true);
      const inv = new THREE.Matrix4().copy(mod.matrixWorld).invert(), grupos = new Map(); let antes = 0, despues = 0;
      mod.traverse((o) => { if (!o.isMesh || Array.isArray(o.material) || o.material.transparent || o.isSkinnedMesh || o.morphTargetInfluences) return;
        const capa = capaDe(o); if (/^(arquitectura|empotradas|empotrados_plafon)$/.test(capa)) return;
        const k = o.material.uuid; if (!grupos.has(k)) grupos.set(k, { mat: o.material, capa, objs: [] }); grupos.get(k).objs.push(o); });
      for (const { mat, capa, objs } of grupos.values()) {
        antes += objs.length; if (objs.length < 2) { despues += objs.length; continue; }
        const geos = objs.map((o) => { const g = o.geometry.clone(); g.applyMatrix4(new THREE.Matrix4().multiplyMatrices(inv, o.matrixWorld));
          for (const n of Object.keys(g.attributes)) if (!['position', 'normal', 'uv'].concat(mat.lightMap ? ['uv1'] : []).includes(n)) g.deleteAttribute(n);
          g.morphAttributes = {}; if (!g.attributes.normal) g.computeVertexNormals();
          if (!g.attributes.uv) g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(g.attributes.position.count * 2), 2));
          if (!g.index) g.setIndex(new THREE.BufferAttribute(Uint32Array.from({ length: g.attributes.position.count }, (_, i) => i), 1));
          return g; });
        let m = null; try { m = mergeGeometries(geos, false); } catch (e) { m = null; }
        geos.forEach((g) => g.dispose());
        if (!m) { despues += objs.length; continue; }   // atributos incompatibles: se quedan como estaban
        const f = new THREE.Mesh(m, mat); f.name = 'FUSION_' + (mat.name || 'material'); f.userData.capa = capa; f.castShadow = f.receiveShadow = true;
        mod.add(f); objs.forEach((o) => { o.parent.remove(o); o.geometry.dispose(); }); despues += 1;
      }
      console.info('[maqueta] muebles fundidos por material:', antes, '→', despues, 'mallas ·', Math.round(performance.now() - t0), 'ms');
    }
    // Plafones: caras horizontales de yeso/pintura entre ~2.1 m sobre el piso y la losa, por nivel (datos.maqueta.plafones_y en altura de three)
    { const BANDAS = M.plafones_y || [[2.35, 3.04], [5.45, 6.14]];
      const RE_PLAF = new RegExp(M.plafones_mat || '^(0_YESO|Pintura-_Blanco|0_APLANADO|0_P\d|Pintura-_Gris_Claro)', 'i');
      const objetivo = []; mod.updateMatrixWorld(true);
      mod.traverse((o) => { if (o.isMesh && !Array.isArray(o.material) && o.geometry.index && RE_PLAF.test(o.material.name || '') && capaDe(o) === 'arquitectura') objetivo.push(o); });
      const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), n = new THREE.Vector3(), e = new THREE.Vector3();
      const enBanda = (y) => BANDAS.findIndex(([y0, y1]) => y >= y0 && y <= y1);
      for (const o of objetivo) {
        const P = o.geometry.attributes.position, I = o.geometry.index, quedan = [], plaf = [];
        for (let k = 0; k < I.count; k += 3) {
          const i0 = I.getX(k), i1 = I.getX(k + 1), i2 = I.getX(k + 2);
          a.fromBufferAttribute(P, i0).applyMatrix4(o.matrixWorld); b.fromBufferAttribute(P, i1).applyMatrix4(o.matrixWorld); c.fromBufferAttribute(P, i2).applyMatrix4(o.matrixWorld);
          n.subVectors(b, a).cross(e.subVectors(c, a)); const l = n.length() || 1;
          const banda = enBanda(a.y);
          (Math.abs(n.y / l) > 0.9 && banda >= 0 && enBanda(b.y) === banda && enBanda(c.y) === banda ? plaf : quedan).push(i0, i1, i2);
        }
        if (!plaf.length) continue;
        const g2 = new THREE.BufferGeometry(); for (const [k, v] of Object.entries(o.geometry.attributes)) g2.setAttribute(k, v);
        g2.setIndex(plaf); o.geometry.setIndex(quedan);
        const pm = new THREE.Mesh(g2, o.material); pm.name = 'PLAFON_' + o.name; pm.userData.plafon = true; pm.castShadow = pm.receiveShadow = true; o.add(pm); PLAFONES.push(pm);
      }
      console.info('[maqueta] plafones separados:', PLAFONES.length, 'mallas');
      plafonesSegunCorte();
    }
    // 8 dic 2026 (David: «juntas de muros bien horribles, como parches»): Archicad exporta normales SUAVIZADAS en muros, losas y pretiles;
    // la luz se degrada a lo largo de cada cara y en cada esquina de 90° sale una mancha. Se recalculan normales con quiebre a 30°:
    // cada cara plana queda de un solo tono. Solo arquitectura (los muebles curvos conservan su suavizado).
    { const t0 = performance.now(); let n = 0;
      mod.traverse((o) => { if (!o.isMesh || !o.geometry.attributes.normal || o.material.transparent || o.isSkinnedMesh || o.morphTargetInfluences) return;   // va DESPUÉS de separar plafones (eso necesita la malla indexada)
        if (!/^(arquitectura|empotradas|empotrados_plafon)$/.test(capaDe(o))) return;
        try { const g = toCreasedNormals(o.geometry, Math.PI / 6); o.geometry.dispose(); o.geometry = g; n++; } catch (e) {} });
      console.info('[maqueta] normales planas en arquitectura:', n, 'mallas ·', Math.round(performance.now() - t0), 'ms'); }
    mod.traverse((o) => { if (!o.isMesh || !o.visible) return; o.userData._mat = o.material;
      o.userData._vidrio = (Array.isArray(o.material) ? o.material : [o.material]).some((m) => m.transparent || /agua|water|alberca|piscina|pool/i.test(m.name || ''));   // 18 dic: agua de la alberca = acrílico 1 mm, como los cristales
      // «Sin» (David): se quedan arquitectura (incluye jacuzzi), plafones empotrados y TODAS las lámparas; se van muebles, deco, fijos y muebles de baño
      const capa = capaDe(o), conCapa = (() => { for (let x = o; x; x = x.parent) if (x.userData?.capa) return true; return false; })();
      // con capas del GLB manda la capa (igual que las plantas sin muebles: capas_dec.py → VISIBLES_SIN_MUEBLES); las lámparas de mesa y de pie son «deco» y se van
      const esLampara = !conCapa && (() => { for (let x = o; x; x = x.parent) if (/LAMPARA|CANDIL|COLGANTE|LUM_|LUMINARIA/i.test(x.name || '')) return true; return false; })();
      TODAS.push(o); if (!/^(arquitectura|empotradas|empotrados_plafon)$/.test(capa) || muebleDeCumbres(o)) MUEBLES.push(o); });   // 30 nov (David): las lámparas colgantes también son muebles
    console.info('[maqueta] piezas', TODAS.length, '· se ocultan con «Sin»', MUEBLES.length, '· con capa del GLB', TODAS.filter((o) => o.userData.capa).length);
    // El terreno y el fondo miden decenas de metros: se ocultan y la cámara se centra en la casa (sus muros en la planta)
    mod.updateMatrixWorld(true);
    mod.traverse((o) => { if (!o.isMesh) return; const b = new THREE.Box3().setFromObject(o); const t = b.getSize(new THREE.Vector3()); if (Math.max(t.x, t.z) > 50) o.visible = false; });
    mod.traverse((o) => { if (o.isMesh) [].concat(o.material).forEach(ajusteExt); });
    armarRelleno(mod);
    // 18 dic (Arquitecto DEC, paquete de identidad): sombra de contacto suave bajo muebles, muebles de baño y lavado, boilers, autos y árboles.
    // Capa aparte (grupo propio fuera del modelo, sin picking): no mueve, no duplica ni cambia ningún objeto. Huella orientada a la geometría real (PCA en planta).
    ponVista(window.__vector ? 'acabados' : (M.vista_inicial || 'maqueta'));   // 12 dic 2026: relleno negro de lo cortado (sólidos cerrados, en un Worker)
    const [mx0, mx1, my0, my1] = D.niveles.pb.marco; const xs = [mx0 + 1.5, mx1 - 1.5], ys = [my0 + 1.5, my1 - 1.5];
    centro.set((Math.min(...xs) + Math.max(...xs)) / 2, 3, -(Math.min(...ys) + Math.max(...ys)) / 2);
    radio = Math.hypot(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)) / 2;
    piso.position.x = centro.x; piso.position.z = centro.z;
    // 30 nov 2026: el disco de fondo iba fijo a −0.06. tiene PB a −0.40 y jardín a −0.70:
    // el disco tapaba las patas de los muebles. Ahora va 2 cm abajo de lo más bajo que se ve de la casa.
    { let yMin = Infinity; mod.traverse((o) => { if (o.isMesh && o.visible) yMin = Math.min(yMin, new THREE.Box3().setFromObject(o).min.y); });
      if (isFinite(yMin)) piso.position.y = Math.min(-0.06, yMin - 0.02); }
    // 18 dic (Arquitecto DEC): el entorno va parejo a 0°. Los terrenos vecinos (firmes inclinados de ArchiCAD) se aplanan
    // quitándoles la pendiente (plano de mínimos cuadrados) sin perder su espesor; arriba quedan en N ±0.00.
    { const v = new THREE.Vector3(); mod.updateMatrixWorld(true);
      mod.traverse((o) => { if (!o.isMesh) return; let ok = false; for (let x = o; x; x = x.parent) if (/FIRMEARQ\|(E9E703C6|E2221EAD)/.test(x.name || '')) { ok = true; break; } if (!ok) return;
        const g = o.geometry = o.geometry.clone(), P = g.attributes.position, mw = o.matrixWorld, inv = mw.clone().invert(), n = P.count;
        let sx = 0, sz = 0, sy = 0, sxx = 0, szz = 0, sxz = 0, sxy = 0, szy = 0;
        for (let i = 0; i < n; i++) { v.fromBufferAttribute(P, i).applyMatrix4(mw); sx += v.x; sz += v.z; sy += v.y; sxx += v.x * v.x; szz += v.z * v.z; sxz += v.x * v.z; sxy += v.x * v.y; szy += v.z * v.y; }
        const mx = sx / n, mz = sz / n, my = sy / n, cxx = sxx / n - mx * mx, czz = szz / n - mz * mz, cxz = sxz / n - mx * mz, cxy = sxy / n - mx * my, czy = szy / n - mz * my, det = cxx * czz - cxz * cxz;
        const A = Math.abs(det) > 1e-9 ? (cxy * czz - czy * cxz) / det : 0, B = Math.abs(det) > 1e-9 ? (czy * cxx - cxy * cxz) / det : 0;
        let top = -Infinity; const ys = new Float32Array(n);
        for (let i = 0; i < n; i++) { v.fromBufferAttribute(P, i).applyMatrix4(mw); ys[i] = v.y - (A * (v.x - mx) + B * (v.z - mz)); top = Math.max(top, ys[i]); }
        for (let i = 0; i < n; i++) { v.fromBufferAttribute(P, i).applyMatrix4(mw); v.y = ys[i] - top; v.applyMatrix4(inv); P.setXYZ(i, v.x, v.y, v.z); }
        P.needsUpdate = true; g.computeVertexNormals(); g.computeBoundingBox(); g.computeBoundingSphere(); o.userData._terr = null; });
    }
    // 18 dic (Arquitecto DEC): base de maqueta — prisma de N ±0.00 a −6.00 m bajo todo el terreno, como la base de una maqueta física
    { const bb = new THREE.Box3(); mod.traverse((o) => { if (!o.isMesh) return; for (let x = o; x; x = x.parent) if ((window.__vector ? /terreno|FIRME|BANQUETA|Pavimento/i : /terreno|FIRME|BANQUETA/i).test(x.name || '')) { const b = new THREE.Box3().setFromObject(o); if (b.max.y < 0.6) bb.union(b); break; } });
      if (!bb.isEmpty()) { const H = 6, t = 0.12, y0 = window.__vector ? bb.max.y : -0.1, w = bb.max.x - bb.min.x, d = bb.max.z - bb.min.z, cx = (bb.min.x + bb.max.x) / 2, cz = (bb.min.z + bb.max.z) / 2;
        const matB = window.__vector ? new THREE.MeshBasicMaterial({ color: 0xcfcabf, toneMapped: false }) : MAT_MAQ.clone(); matB.side = THREE.FrontSide; const base = new THREE.Group(); base.name = 'BASE_MAQUETA';
        [[w + 2 * t, t, cx, bb.min.z - t / 2], [w + 2 * t, t, cx, bb.max.z + t / 2], [t, d, bb.min.x - t / 2, cz], [t, d, bb.max.x + t / 2, cz]].forEach(([a, b2, x, z]) => {
          const m = new THREE.Mesh(new THREE.BoxGeometry(a, H, b2), matB); m.position.set(x, y0 - H / 2, z); m.receiveShadow = true; m.castShadow = false; m.raycast = () => {}; base.add(m); });
        const fondoB = new THREE.Mesh(new THREE.BoxGeometry(w + 2 * t, t, d + 2 * t), matB); fondoB.position.set(cx, y0 - H, cz); fondoB.raycast = () => {}; base.add(fondoB);
        esc.add(base); piso.position.y = Math.min(piso.position.y, y0 - H - 0.08); } }
    LIM.x0 = Math.min(...xs) - 0.3; LIM.x1 = Math.max(...xs) + 0.3; LIM.z0 = -Math.max(...ys) - 0.3; LIM.z1 = -Math.min(...ys) + 0.3;
    ctl.target.copy(centro); ctl.target.y = 2;
    // 16 dic 2026: vista inicial 3/4 (desde la calle, +Z de three, en diagonal) que encuadra toda la casa con margen, en cualquier pantalla.
    // Ángulos en datos.json → ui.maqueta_vista_inicial {azimut, elevacion, margen} (opcional).
    encuadreInicial = () => {
      const VI = (D.ui && D.ui.maqueta_vista_inicial) || {}, az = (VI.azimut ?? 38) * Math.PI / 180, el = (VI.elevacion ?? 22) * Math.PI / 180, lleno = VI.margen ?? 0.94;
      const caja3 = new THREE.Box3(new THREE.Vector3(Math.min(...xs), (M.nivel_0 ?? 0) - 0.4, -Math.max(...ys)), new THREE.Vector3(Math.max(...xs), Math.min(M.techo ?? 8, 9), -Math.min(...ys)));
      const c = caja3.getCenter(new THREE.Vector3()); c.y = Math.max(1.5, c.y - 0.6);
      const dir = new THREE.Vector3(Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el));
      const esquinas = []; for (const x of [caja3.min.x, caja3.max.x]) for (const y of [caja3.min.y, caja3.max.y]) for (const z of [caja3.min.z, caja3.max.z]) esquinas.push(new THREE.Vector3(x, y, z));
      const cc = cam.clone(); let lo = 5, hi = 400;
      for (let i = 0; i < 30; i++) { const d = (lo + hi) / 2; cc.position.copy(c).addScaledVector(dir, d); cc.lookAt(c); cc.updateMatrixWorld(); cc.updateProjectionMatrix();
        const cabe = esquinas.every((p) => { const v = p.clone().project(cc); return Math.abs(v.x) <= lleno && Math.abs(v.y) <= lleno && v.z < 1; }); if (cabe) hi = d; else lo = d; }
      return { p: c.clone().addScaledVector(dir, hi), t: c };
    };
    { const v0 = encuadreInicial(); cam.position.copy(v0.p); ctl.target.copy(v0.t); ctl.update(); }
    ctl.minDistance = 0.3; ctl.maxDistance = Math.max(radio * 4, cam.position.distanceTo(ctl.target) * 2);
    const ray = new THREE.Raycaster();
    // 28 dic (Arquitecto DEC): en Vectorización, doble clic en el piso terminado = caminar desde ahí como en el VR (flechas o WASD, arrastrar para mirar, Esc sale)
    const CAM = { on: false, dz: 0 }, teclas = new Set(), OJO = 1.6, abajo = new THREE.Vector3(0, -1, 0), rayP = new THREE.Raycaster();
    const aviso = document.createElement('div'); aviso.textContent = 'Caminando · flechas o W A S D · Q sube, E baja · arrastra para mirar · Esc para salir';
    aviso.style.cssText = 'position:absolute;left:50%;bottom:96px;transform:translateX(-50%);background:rgba(20,22,20,.88);color:#fff;padding:8px 14px;border-radius:10px;font:600 14px/1.2 system-ui;pointer-events:none;display:none;z-index:6';
    (ren.domElement.parentElement || document.body).appendChild(aviso);
    const esPiso = (h) => h.face && h.face.normal.clone().transformDirection(h.object.matrixWorld).y > 0.7;
    const pisoEn = (x, y, z) => { rayP.set(new THREE.Vector3(x, y, z), abajo); rayP.far = 4; const h = rayP.intersectObject(mod, true).find((k) => k.object.visible && esPiso(k)); return h ? h.point.y : null; };
    const salir = () => { if (!CAM.on) return; CAM.on = false; aviso.style.display = 'none'; cam.position.copy(CAM.p); ctl.target.copy(CAM.t); corte.constant = CAM.corte; revisaCorte(); Object.assign(ctl, CAM.ctl); ctl.update(); };
    const caminar = (hit) => { if (!window.__vector) return false; let q = hit.point.clone();
      if (!esPiso(hit)) { const atras = cam.position.clone().sub(q).setY(0).setLength(0.6), y = pisoEn(q.x + atras.x, q.y + 0.2, q.z + atras.z); if (y === null) return false; q.add(atras).setY(y); }   // clic en muro o mueble: el piso terminado al pie, del lado de quien mira
      if (!(q.x > LIM.x0 && q.x < LIM.x1 && q.z > LIM.z0 && q.z < LIM.z1)) return false;
      if (!CAM.on) { CAM.dz = 0; CAM.p = cam.position.clone(); CAM.t = ctl.target.clone(); CAM.ctl = { enableZoom: ctl.enableZoom, enablePan: ctl.enablePan, minDistance: ctl.minDistance }; CAM.corte = corte.constant; }   // 28 dic (Arquitecto DEC): caminando se queda el corte: sigue siendo la maqueta, no el recorrido VR
      const dir = q.clone().sub(cam.position).setY(0); if (dir.lengthSq() < 1e-6) dir.set(0, 0, 1); dir.setLength(0.6);
      cam.position.set(q.x, q.y + OJO, q.z); ctl.target.copy(cam.position).add(dir); ctl.enableZoom = false; ctl.enablePan = false; ctl.minDistance = 0.1; ctl.update();
      aviso.style.display = 'block'; if (!CAM.on) { CAM.on = true; CAM.t0 = performance.now(); requestAnimationFrame(paso); } return true; };
    const paso = (t) => { if (!CAM.on) return; const dt = Math.min(0.05, (t - CAM.t0) / 1000); CAM.t0 = t;
      const fr = ctl.target.clone().sub(cam.position).setY(0).normalize(), der = new THREE.Vector3(-fr.z, 0, fr.x), m = new THREE.Vector3();
      if (teclas.has('w') || teclas.has('arrowup')) m.add(fr); if (teclas.has('s') || teclas.has('arrowdown')) m.sub(fr);
      if (teclas.has('d') || teclas.has('arrowright')) m.add(der); if (teclas.has('a') || teclas.has('arrowleft')) m.sub(der);
      if (m.lengthSq()) { m.setLength(1.4 * dt); const y = pisoEn(cam.position.x + m.x, cam.position.y - OJO - CAM.dz + 0.45, cam.position.z + m.z);
        if (y !== null) { const dy = y + OJO + CAM.dz - cam.position.y; m.y = dy; cam.position.add(m); ctl.target.add(m); ctl.update(); } }   // shortcut: sin choque con muros, solo sigue el piso; si no hay piso adelante no avanza
      const v = (teclas.has('q') ? 1 : 0) - (teclas.has('e') ? 1 : 0);   // 28 dic (Arquitecto DEC): Q sube, E baja la altura de los ojos
      if (v) { const dz = Math.max(-1.2, Math.min(4, CAM.dz + v * 1.2 * dt)) - CAM.dz; CAM.dz += dz; cam.position.y += dz; ctl.target.y += dz; ctl.update(); }
      requestAnimationFrame(paso); };
    addEventListener('keydown', (e) => { if (!CAM.on) return; const k = e.key.toLowerCase(); if (k === 'escape') return salir(); if (/^(w|a|s|d|q|e|arrow(up|down|left|right))$/.test(k)) { teclas.add(k); e.preventDefault(); e.stopPropagation(); } }, true);
    addEventListener('keyup', (e) => teclas.delete(e.key.toLowerCase()), true);
    // 28 dic (Arquitecto DEC): caminando, botón «Lentes VR» para Quest 2 y 3: la maqueta a escala 1:1, los pies en el piso terminado donde se
    // dio el doble clic (local-floor: el piso real = el piso terminado de ese nivel) y la casa completa con sus alturas reales (sin corte).
    // Palanca izquierda camina siguiendo el piso; palanca derecha gira 30°.
    const bVR = document.createElement('button'); bVR.textContent = '🥽 Lentes VR (Quest)'; bVR.style.cssText = 'position:absolute;left:50%;bottom:140px;transform:translateX(-50%);background:#bb552f;color:#fff;border:0;padding:10px 18px;border-radius:12px;font:700 15px/1 system-ui;cursor:pointer;display:none;z-index:7';
    (ren.domElement.parentElement || document.body).appendChild(bVR);
    let hayVR = false; const veVR = () => navigator.xr?.isSessionSupported('immersive-vr').then((v) => { hayVR = v; }).catch(() => {}); veVR(); setInterval(() => { if (!hayVR) veVR(); }, 3000);   // vuelve a preguntar: los lentes pueden conectarse después
    // 28 dic (Arquitecto DEC): caminando, un botón quita el corte (casa completa) y otro clic lo vuelve a poner
    const bCorte = document.createElement('button'); bCorte.style.cssText = 'position:absolute;right:18px;bottom:96px;background:rgba(20,22,20,.9);color:#fff;border:0;padding:10px 16px;border-radius:12px;font:700 14px/1 system-ui;cursor:pointer;display:none;z-index:7';
    (ren.domElement.parentElement || document.body).appendChild(bCorte);
    document.addEventListener('click', (e) => { if (CAM.on && e.target.closest?.('#cortes [data-h]')) salir(); }, true);   // cambiar de nivel caminando: sale a la maqueta de ese nivel; doble clic para volver a entrar
    bCorte.onclick = () => { if (corte.constant > 500) corte.constant = CAM.corte < 500 ? CAM.corte : corte.constant; else corte.constant = 1e4; revisaCorte(); };
    setInterval(() => { bVR.style.display = CAM.on && hayVR && !ren.xr.isPresenting ? 'block' : 'none';
      const hayCorte = CAM.corte < 500; bCorte.style.display = CAM.on && hayCorte && !ren.xr.isPresenting ? 'block' : 'none'; bCorte.textContent = corte.constant > 500 ? '✂ Volver a cortar' : '⌂ Quitar corte (casa completa)'; }, 300);
    bVR.onclick = async () => { try {
      const ses = await navigator.xr.requestSession('immersive-vr', { optionalFeatures: ['local-floor', 'bounded-floor'] });
      ren.xr.enabled = true; ren.xr.setReferenceSpaceType('local-floor'); await ren.xr.setSession(ses);
      const base = ren.xr.getReferenceSpace(), fr = ctl.target.clone().sub(cam.position); let yaw = Math.atan2(-fr.x, -fr.z), giro = 0;
      const P = new THREE.Vector3(cam.position.x, cam.position.y - OJO, cam.position.z);   // el piso terminado bajo el doble clic
      const coloca = () => ren.xr.setReferenceSpace(base.getOffsetReferenceSpace(new XRRigidTransform({ x: P.x, y: P.y, z: P.z }, { x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) }).inverse));
      coloca(); const c0 = corte.constant; corte.constant = 1e4; revisaCorte();   // en los lentes, alturas reales: sin corte
      let t0 = 0; const mover = (t, fr_) => { if (!ren.xr.isPresenting) return; const dt = t0 ? Math.min(0.05, (t - t0) / 1000) : 0; t0 = t;
        for (const s of ses.inputSources) { const ax = s.gamepad?.axes; if (!ax || ax.length < 4) continue;
          if (s.handedness === 'left' && Math.hypot(ax[2], ax[3]) > 0.15) { const h = new THREE.Vector3(); ren.xr.getCamera().getWorldDirection(h); h.y = 0; h.normalize();
            const m = h.multiplyScalar(-ax[3]).add(new THREE.Vector3(-h.z, 0, h.x).multiplyScalar(ax[2])).multiplyScalar(1.4 * dt), y = pisoEn(P.x + m.x, P.y + 0.45, P.z + m.z);
            if (y !== null) { P.x += m.x; P.z += m.z; P.y = y; coloca(); } }
          if (s.handedness === 'right') { if (Math.abs(ax[2]) > 0.7 && !giro) { yaw -= Math.sign(ax[2]) * Math.PI / 6; giro = 1; coloca(); } else if (Math.abs(ax[2]) < 0.3) giro = 0; } }
        ses.requestAnimationFrame(mover); };
      ses.requestAnimationFrame(mover);
      ses.addEventListener('end', () => { corte.constant = c0; revisaCorte(); });
    } catch (e) { alert('No se pudieron abrir los lentes VR: ' + (e.message || e)); } };
    // 28 dic (Arquitecto DEC): en Vectorización, los puntos DEC con su estrella, 40 % más chicos que en el recorrido VR; un clic abre su panorama 360
    if (window.__vector) fetch('recorrido/escena.json').then((r) => r.json()).then((e) => {
      const g = new THREE.Group(), E = 0.6; g.name = 'PUNTOS_DEC';
      const mat = (color, map) => new THREE.MeshBasicMaterial({ color, map: map || null, transparent: true, depthWrite: false, side: THREE.DoubleSide, toneMapped: false, clippingPlanes: PLANOS, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
      const tl = new THREE.TextureLoader().load('logo_dec.png'); tl.colorSpace = THREE.SRGBColorSpace; tl.anisotropy = 8;
      const sh = new THREE.Shape(); for (let k = 0; k < 10; k++) { const a = k * Math.PI / 5, q = k % 2 ? 0.42 : 1; sh[k ? 'lineTo' : 'moveTo'](Math.sin(a) * q * 0.09, Math.cos(a) * q * 0.09); } sh.closePath();
      const piso = (geo) => geo.rotateX(-Math.PI / 2), G = [piso(new THREE.CircleGeometry(0.17, 48)), piso(new THREE.RingGeometry(0.17, 0.183, 48)), piso(new THREE.PlaneGeometry(0.28, 0.28 * 225 / 1057)), new THREE.ShapeGeometry(sh)];
      const MT = [mat(0x1b1a19), mat(0xba552e), mat(0xffffff, tl), mat(0xba552e)], estrellas = [];
      e.puntos_360.forEach((v) => { const n = D.puntos360.find((p) => v.pano?.endsWith('/' + p.archivo))?.n; if (n === undefined) return;
        const p = new THREE.Group(); p.position.fromArray(v.pos); p.scale.setScalar(E); p.userData.n = n;
        G.forEach((geo, k) => { const m = new THREE.Mesh(geo, MT[k]); m.position.y = [0.02, 0.024, 0.028, 0.42][k]; m.renderOrder = 5 + k; if (k === 2) m.rotation.y = v.yaw || 0; if (k === 3) estrellas.push(m); p.add(m); }); g.add(p); });
      esc.add(g); setInterval(() => { const t = performance.now() / 1000, cortada = corte.constant < 500, px = ren.domElement.clientHeight / (2 * Math.tan(cam.fov * Math.PI / 360));
        MT[3].depthTest = CAM.on || !cortada;   // con la maqueta cortada, la estrella se ve aunque la tape un muro
        g.children.forEach((p, i) => { if (CAM.on) estrellas[i].rotation.set(0, t * 1.6, 0); else estrellas[i].quaternion.copy(cam.quaternion);   // en la maqueta da la cara a quien mira
          const y = p.position.y; p.visible = CAM.on || !cortada || (y < corte.constant && !g.children.some((q) => q.position.y > y + 1 && q.position.y < corte.constant));   // solo las del nivel que se ve
          p.scale.setScalar(CAM.on ? E : Math.max(E, 8.5 * cam.position.distanceTo(p.position) / (px * 0.18))); }); }, 40);   // desde lejos, mínimo 8.5 px (con 14 se veían muy grandes)
      const puntoEn = (ev) => { const r = ren.domElement.getBoundingClientRect(); ray.setFromCamera(new THREE.Vector2((ev.clientX - r.left) / r.width * 2 - 1, -(ev.clientY - r.top) / r.height * 2 + 1), cam);
        let mejor = null; g.children.forEach((p) => { if (!p.visible) return; const c = p.position.clone(); c.y += 0.42 * p.scale.y; if (PLANOS.some((q) => q.distanceToPoint(c) < 0)) return; const d = ray.ray.origin.distanceTo(c), px = ray.ray.distanceToPoint(c) / d;   // el punto es chico: basta tocar cerca
          if (ray.ray.distanceToPoint(c) < Math.max(0.14, d * 0.012) && (!mejor || px < mejor.px)) mejor = { p, d, px }; });
        if (!mejor) return null; if (!MT[3].depthTest) return mejor.p; const tapa = ray.intersectObject(mod, true).find((h) => h.object.visible && !PLANOS.some((q) => q.distanceToPoint(h.point) < 0)); return tapa && tapa.distance < mejor.d - 0.4 ? null : mejor.p; };
      let ab = null; ren.domElement.addEventListener('pointerdown', (ev) => { ab = [ev.clientX, ev.clientY]; });
      ren.domElement.addEventListener('click', (ev) => { if (!ab || Math.hypot(ev.clientX - ab[0], ev.clientY - ab[1]) > 6) return; const p = puntoEn(ev); if (p) estado.abrir360?.(p.userData.n); });
    }).catch((err) => console.warn('[puntos DEC]', err));
    ren.domElement.addEventListener('dblclick', (ev) => {
      const r = ren.domElement.getBoundingClientRect(); ray.setFromCamera(new THREE.Vector2((ev.clientX - r.left) / r.width * 2 - 1, -(ev.clientY - r.top) / r.height * 2 + 1), cam);
      const hit = ray.intersectObject(mod, true).find((h) => h.object.visible && (corte.constant > 500 || h.point.y < corte.constant));
      if (!hit) return;
      if (caminar(hit)) return;
      const p = cam.position, dentro = p.x > LIM.x0 && p.x < LIM.x1 && p.z > LIM.z0 && p.z < LIM.z1 && p.y < (M.techo ?? 9.5);
      if (dentro) {   // adentro de la casa: la cámara se queda donde está y gira sobre sí misma («mirar alrededor»)
        ctl.target.copy(p).add(hit.point.clone().sub(p).setLength(0.6)); ctl.update();
      } else { const d = p.clone().sub(ctl.target); ctl.target.copy(hit.point); p.copy(hit.point).add(d.setLength(Math.max(2.5, Math.min(d.length(), 8)))); ctl.update(); }
    });
    carga.remove(); document.body.classList.remove('maq-cargando'); ponerSol(+cont.querySelector('#hora').value);
    if (estado.seccionPendiente) { const s = estado.seccionPendiente; estado.seccionPendiente = null; seccion(...s); }
    if (estado.cajaPendiente) { const s = estado.cajaPendiente; estado.cajaPendiente = null; estado.caja(...s); }
  }, (ev) => { if (ev.total) { const pc = Math.min(100, Math.floor(ev.loaded / ev.total * 100)); carga.innerHTML = pc >= 100 ? `<span>Descargando la maqueta 3D · 100 % · armándola…<i style="--p:100%"></i></span>` : `<span>Descargando la maqueta 3D · ${pc} %<i style="--p:${pc}%"></i></span>`; } },
  (e) => { if (respaldo) { console.warn('[maqueta] sin el modelo ligero, uso el del recorrido', e); cargar(respaldo, null); } else { carga.textContent = 'No se pudo cargar la maqueta.'; document.body.classList.remove('maq-cargando'); console.error(e); } }));
  const RESPALDO = GLB === GLB_COMPLETO ? (M.glb_movil || M.glb_respaldo) : GLB_COMPLETO;
  console.info('[maqueta] modelo', GLB, MOVIL ? '(móvil)' : '(completo)');
  cargar(GLB, RESPALDO && RESPALDO !== GLB ? RESPALDO : null);

  cont.querySelectorAll('#cortes button[data-h]').forEach((b) => b.onclick = () => {
    cont.querySelectorAll('#cortes button[data-h]').forEach((x) => x.classList.toggle('on', x === b));
    corte.constant = b.dataset.h === 'todo' ? 1000 : CORTES[b.dataset.h]; revisaCorte();
    // 18 dic (Arquitecto DEC): el corte horizontal se sube o baja en vivo con la barra; arranca a 1.20 m sobre el piso terminado
    const piso = { pb: PISO_NIVEL.pb, pa: PISO_NIVEL.pa }[b.dataset.h];
    barraAltura.hidden = piso == null;
    if (piso != null) { barraAltura.dataset.piso = piso; rangoAltura.value = Math.round((CORTES[b.dataset.h] - piso) * 100); txtAltura.textContent = (rangoAltura.value / 100).toFixed(2) + ' m'; }
  });
  const PISO_NIVEL = M.pisos_terminados || { pb: 0.506, pa: 3.8 };
  const barraAltura = document.createElement('div'); barraAltura.className = 'barra-altura'; barraAltura.hidden = true;
  barraAltura.innerHTML = '<span>Altura de corte</span><input type="range" min="30" max="300" step="5" aria-label="Altura del corte horizontal sobre el piso"><b>1.20 m</b>';
  barraAltura.style.cssText = 'position:absolute;left:12px;top:170px;z-index:5;display:flex;align-items:center;gap:8px;background:rgba(255,255,255,.92);border-radius:10px;padding:8px 12px;font:600 13px system-ui;color:#222;box-shadow:0 2px 8px rgba(0,0,0,.25)';
  cont.appendChild(barraAltura);
  const rangoAltura = barraAltura.querySelector('input'), txtAltura = barraAltura.querySelector('b');
  rangoAltura.style.width = '160px';
  rangoAltura.oninput = () => { corte.constant = +barraAltura.dataset.piso + rangoAltura.value / 100; txtAltura.textContent = (rangoAltura.value / 100).toFixed(2) + ' m'; revisaCorte(); };
  const hora = cont.querySelector('#hora'), txt = cont.querySelector('#horaTxt');
  cont.querySelectorAll('#filaMuebles [data-mu]').forEach((b) => b.onclick = () => ponMuebles(b.dataset.mu === '1'));
  cont.querySelector('#filaVista').hidden = false;   // 18 dic: Maqueta / Acabados para todos
  cont.querySelectorAll('#filaVista [data-vi]').forEach((b) => b.onclick = () => { const t = b.textContent; b.disabled = true; if (b.dataset.vi === 'lineas' && !lineas) b.textContent = 'Calculando…';
    setTimeout(() => { ponVista(b.dataset.vi); b.disabled = false; b.textContent = t; }, 60); });
  // Deslizadores de corte: 100 = sin corte; 0 = todo cortado. A lo largo recorre X (ancho de la casa); a lo ancho recorre Z (largo de la casa).
  const sL = cont.querySelector('#corteL'), sT = cont.querySelector('#corteT');
  const INV = { l: false, t: false };   // ⇄ ver hacia el otro lado: se invierte el plano (se queda la otra mitad)
  const ponCorteLT = () => {
    const l = +sL.value, t = +sT.value;
    const xl = LIM.x0 + (LIM.x1 - LIM.x0) * l / 100, zt = LIM.z0 + (LIM.z1 - LIM.z0) * t / 100;
    corteL.normal.set(INV.l ? 1 : -1, 0, 0); corteL.constant = l >= 100 ? 1000 : INV.l ? -xl : xl;
    corteT.normal.set(0, 0, INV.t ? 1 : -1); corteT.constant = t >= 100 ? 1000 : INV.t ? -zt : zt;
    cont.querySelector('#invL').classList.toggle('on', INV.l); cont.querySelector('#invT').classList.toggle('on', INV.t);
    revisaCorte();
  };
  // 25 dic (Arquitecto DEC): un solo corte a la vez, X o Y; al elegir o voltear, la cámara pasa al lado desde donde se ve lo cortado
  const muestraEje = (y) => { cont.querySelector('#filaL').hidden = y; cont.querySelector('#filaT').hidden = !y;
    cont.querySelector('#ejeX').classList.toggle('on', !y); cont.querySelector('#ejeY').classList.toggle('on', y); };
  const verCorte = () => { const y = +sT.value < 100, pl = y ? corteT : corteL; if (pl.constant > 500 || pl.distanceToPoint(cam.position) < 0) return;
    const p1 = cam.position.clone(), k = y ? 'z' : 'x'; p1[k] = 2 * ctl.target[k] - p1[k];
    viaje = { t0: performance.now(), p0: cam.position.clone(), p1, q0: ctl.target.clone(), q1: ctl.target.clone() }; };
  const ponEje = (y) => { const [de, a] = y ? [sL, sT] : [sT, sL]; if (+a.value >= 100) a.value = +de.value < 100 ? de.value : 55; de.value = 100; muestraEje(y); ponCorteLT(); verCorte(); };
  cont.querySelector('#ejeX').onclick = () => ponEje(false); cont.querySelector('#ejeY').onclick = () => ponEje(true);
  cont.querySelector('#invL').onclick = () => { INV.l = !INV.l; if (+sL.value >= 100) sL.value = 50; ponCorteLT(); verCorte(); };
  cont.querySelector('#invT').onclick = () => { INV.t = !INV.t; if (+sT.value >= 100) sT.value = 50; ponCorteLT(); verCorte(); };
  cont.querySelector('#quitarCorte').onclick = () => { sL.value = sT.value = 100; INV.l = INV.t = false; ponCorteLT(); };
  sL.oninput = sT.oninput = ponCorteLT;
  // ✂ muestra u oculta las barras; el corte se queda puesto hasta «✕ Quitar corte» (David: barras chicas y que se puedan ocultar)
  cont.querySelector('#btnCorte').onclick = () => { const on = cont.querySelector('#filaCorte').classList.toggle('on');
    if (on && +sL.value >= 100 && +sT.value >= 100) ponEje(!cont.querySelector('#filaT').hidden);
    cont.querySelector('#btnCorte').classList.toggle('on', on || +sL.value < 100 || +sT.value < 100); };
  hora.oninput = () => ponerSol(+hora.value);

  // ---------- 📦 Caja de corte (30 nov 2026). «📦 Caja» → se tocan dos esquinas sobre la maqueta → queda solo ese cubo, de piso a azotea.
  // Cada cara tiene una jaladera (esfera naranja) que se arrastra para recorrer el corte. Otra vez «📦 Caja» → se quita.
  let caja = null, marcando = null;
  const btnCaja = cont.querySelector('#btnCaja');
  // ---------- Niveles: todos o uno solo (caja y corte). Rangos de altura por proyecto en datos.maqueta.niveles_y
  const RANGOS = M.niveles_y || {};
  function ponNivel(k) {
    const r = RANGOS[k]; NIV[0].constant = r ? -r[0] : 1000; NIV[1].constant = r ? r[1] : 1000; revisaCorte();
    cont.querySelectorAll('[data-nv]').forEach((b) => b.classList.toggle('on', b.dataset.nv === (r ? k : 'todos')));
  }
  const botonesNivel = () => '<span class="sep-nv">Ver</span>' + [['todos', 'Todos'], ['pb', 'P. baja'], ['pa', 'P. alta'], ['az', 'Azotea']]
    .filter(([k]) => k === 'todos' || RANGOS[k]).map(([k, t]) => `<button data-nv="${k}">${t}</button>`).join('');
  cont.addEventListener('click', (ev) => { const b = ev.target.closest('[data-nv]'); if (b) ponNivel(b.dataset.nv); });
  const barraCaja = document.createElement('div'); barraCaja.className = 'barra-seccion vl-ocultar';
  barraCaja.innerHTML = '<b>📦 Caja</b><button data-c="guias" class="on">◉ Ajustar</button>' + botonesNivel() + '<button data-c="quitar">✕ Quitar caja</button>'; cont.appendChild(barraCaja);
  // ◉ Ajustar (David, 30 nov 2026): prende o apaga el contorno y las esferas naranjas para ver el corte 3D limpio
  let guiasCaja = true;
  barraCaja.querySelector('[data-c=guias]').onclick = (ev) => { guiasCaja = !guiasCaja; ev.currentTarget.classList.toggle('on', guiasCaja); if (caja) grupoCaja.visible = guiasCaja; };
  barraCaja.querySelector('[data-c=quitar]').onclick = () => { caja = null; aplicarCaja(); barraCaja.style.display = 'none'; if (!sec) ponNivel('todos'); const pm = cont.querySelector('#panelMaq'); if (pm) pm.style.display = ''; };
  // 📦 desde la planta (David, 30 nov: «en la maqueta es muy complicado ver qué selecciono»): rectángulo en coordenadas del modelo
  estado.caja = (a, b, nivel) => {
    if (!modelo) { estado.cajaPendiente = [a, b, nivel]; return; }
    if (sec) cerrarSeccion();
    let yMin = Infinity, yMax = -Infinity; modelo.traverse((o) => { if (o.isMesh && o.visible) { const bb = new THREE.Box3().setFromObject(o); yMin = Math.min(yMin, bb.min.y); yMax = Math.max(yMax, bb.max.y); } });
    caja = { x0: Math.min(a[0], b[0]), x1: Math.max(a[0], b[0]), y0: yMin - 0.05, y1: Math.min(yMax, (M.techo ?? 12)) + 0.05, z0: Math.min(-a[1], -b[1]), z1: Math.max(-a[1], -b[1]) };
    if (caja.x1 - caja.x0 < 0.3) { caja.x0 -= 0.5; caja.x1 += 0.5; } if (caja.z1 - caja.z0 < 0.3) { caja.z0 -= 0.5; caja.z1 += 0.5; }
    aplicarCaja(); ponNivel(nivel || 'todos'); barraCaja.style.display = 'flex';
    const c = new THREE.Vector3((caja.x0 + caja.x1) / 2, 1.5, (caja.z0 + caja.z1) / 2), t = Math.max(caja.x1 - caja.x0, caja.z1 - caja.z0, 3);
    ctl.target.copy(c); cam.position.set(c.x + t * 1.7, c.y + t * 1.6, c.z + t * 2.0); ctl.update();
    const pm = cont.querySelector('#panelMaq'); if (pm) pm.style.display = 'none';
    avisar('Arrastra las esferas naranjas para recorrer cada cara'); setTimeout(() => avisar(''), 4000);
  };
  const aviso = document.createElement('div'); aviso.className = 'aviso-caja'; cont.appendChild(aviso);
  const avisar = (t) => { aviso.textContent = t || ''; aviso.style.display = t ? 'block' : 'none'; };
  const grupoCaja = new THREE.Group(); grupoCaja.visible = false; esc.add(grupoCaja);
  const contorno = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1)), new THREE.LineBasicMaterial({ color: 0xe8772e, depthTest: false }));
  contorno.renderOrder = 10; grupoCaja.add(contorno);
  const EJES = [['x0', 'x', -1], ['x1', 'x', 1], ['y0', 'y', -1], ['y1', 'y', 1], ['z0', 'z', -1], ['z1', 'z', 1]];
  const jaladeras = EJES.map(([k, eje]) => { const m = new THREE.Mesh(new THREE.SphereGeometry(1, 20, 14), new THREE.MeshBasicMaterial({ color: 0xe8772e, depthTest: false }));
    m.renderOrder = 11; m.userData = { k, eje }; grupoCaja.add(m); return m; });
  function aplicarCaja() {
    if (!caja) { CAJA.forEach((p) => (p.constant = 1000)); grupoCaja.visible = false; btnCaja?.classList.remove('on'); revisaCorte(); return; }
    const c = caja; CAJA[0].constant = -c.x0; CAJA[1].constant = c.x1; CAJA[2].constant = -c.y0; CAJA[3].constant = c.y1; CAJA[4].constant = -c.z0; CAJA[5].constant = c.z1;
    contorno.position.set((c.x0 + c.x1) / 2, (c.y0 + c.y1) / 2, (c.z0 + c.z1) / 2); contorno.scale.set(c.x1 - c.x0, c.y1 - c.y0, c.z1 - c.z0);
    const mid = contorno.position;
    for (const j of jaladeras) { const { k, eje } = j.userData; j.position.copy(mid); j.position[eje] = c[k]; }
    grupoCaja.visible = typeof guiasCaja === 'undefined' ? true : guiasCaja; btnCaja?.classList.add('on'); revisaCorte();
  }
  const tamJaladeras = () => { if (!grupoCaja.visible) return; for (const j of jaladeras) j.scale.setScalar(Math.max(0.08, j.position.distanceTo(cam.position) * 0.018)); };
  const rayo = new THREE.Raycaster(), ndc = new THREE.Vector2();
  const ponRayo = (ev) => { const r = ren.domElement.getBoundingClientRect(); ndc.set((ev.clientX - r.left) / r.width * 2 - 1, -(ev.clientY - r.top) / r.height * 2 + 1); rayo.setFromCamera(ndc, cam); };
  if (btnCaja) btnCaja.onclick = () => {
    if (caja || marcando) { caja = null; marcando = null; aplicarCaja(); avisar(''); return; }
    marcando = []; btnCaja.classList.add('on'); avisar('Toca dos esquinas sobre la maqueta para enmarcar la zona');
  };
  let arrastre = null, abajo = null;
  ren.domElement.addEventListener('pointerdown', (ev) => {
    abajo = { x: ev.clientX, y: ev.clientY };
    if (!grupoCaja.visible) return;
    ponRayo(ev); const h = rayo.intersectObjects(jaladeras, false)[0]; if (!h) return;
    const { k, eje } = h.object.userData; const a = new THREE.Vector3(); a[eje] = 1;
    arrastre = { k, eje, a, p0: h.object.position.clone(), v0: caja[k] };
    ctl.enabled = false; ren.domElement.setPointerCapture(ev.pointerId); ev.stopImmediatePropagation(); ev.preventDefault();
  }, { capture: true });
  ren.domElement.addEventListener('pointermove', (ev) => {
    if (!arrastre) return; ponRayo(ev);
    // punto del eje de la jaladera más cercano al rayo del dedo
    const { a, p0 } = arrastre, d = rayo.ray.direction, w = p0.clone().sub(rayo.ray.origin);
    const b = a.dot(d), den = 1 - b * b; if (den < 1e-4) return;
    const s = (b * d.dot(w) - a.dot(w)) / den;
    const { k } = arrastre, otro = k.endsWith('0') ? k.replace('0', '1') : k.replace('1', '0'), v = arrastre.v0 + s;
    caja[k] = k.endsWith('0') ? Math.min(v, caja[otro] - 0.2) : Math.max(v, caja[otro] + 0.2); aplicarCaja();
  });
  const soltarCaja = (ev) => { if (arrastre) { arrastre = null; ctl.enabled = true; try { ren.domElement.releasePointerCapture(ev.pointerId); } catch (e) {} } };
  ren.domElement.addEventListener('pointerup', (ev) => {
    const fueToque = abajo && Math.hypot(ev.clientX - abajo.x, ev.clientY - abajo.y) < 7; soltarCaja(ev);
    if (!marcando || !fueToque || !modelo) return;
    ponRayo(ev); const h = rayo.intersectObject(modelo, true).find((x) => x.object.visible); if (!h) return;
    marcando.push(h.point.clone());
    if (marcando.length === 1) { avisar('Ahora toca la esquina opuesta'); return; }
    const [p, q] = marcando; marcando = null;
    let yMin = Infinity, yMax = -Infinity; modelo.traverse((o) => { if (o.isMesh && o.visible) { const bb = new THREE.Box3().setFromObject(o); yMin = Math.min(yMin, bb.min.y); yMax = Math.max(yMax, bb.max.y); } });
    caja = { x0: Math.min(p.x, q.x), x1: Math.max(p.x, q.x), y0: yMin - 0.05, y1: Math.min(yMax, (M.techo ?? 12)) + 0.05, z0: Math.min(p.z, q.z), z1: Math.max(p.z, q.z) };
    if (caja.x1 - caja.x0 < 0.3) { caja.x0 -= 0.5; caja.x1 += 0.5; } if (caja.z1 - caja.z0 < 0.3) { caja.z0 -= 0.5; caja.z1 += 0.5; }
    aplicarCaja(); avisar('Arrastra las esferas naranjas para recorrer cada cara · «📦 Caja» otra vez la quita'); setTimeout(() => avisar(''), 4500);
  });
  ren.domElement.addEventListener('pointercancel', soltarCaja);
  // 30 nov 2026 (David): también el mes, para ver el sol en distintas épocas. Se usa el día 21 de cada mes (21 jun / 21 dic ≈ solsticios,
  // 21 mar / 21 sep ≈ equinoccios). Arranca en el mes actual.
  const MESES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
  const mes = cont.querySelector('#mes'), mesTxt = cont.querySelector('#mesTxt');
  if (mes) { mes.value = M.mes_inicial ?? 11;   /* 18 dic (Arquitecto DEC): abre en diciembre, 18:00, con Luz solar */ mesTxt.textContent = MESES[+mes.value]; mes.oninput = () => { mesTxt.textContent = MESES[+mes.value]; ponerSol(+hora.value); }; }

  // Posición del sol (aprox. NOAA) para el día 21 del mes elegido, en hora local de México (UTC−6)
  function posSol(h) {
    const hoy = new Date(); const m = mes ? +mes.value : hoy.getMonth();
    const dia = Math.floor((Date.UTC(hoy.getFullYear(), m, mes ? 21 : hoy.getDate()) - Date.UTC(hoy.getFullYear(), 0, 0)) / 864e5);
    const g = 2 * Math.PI / 365 * (dia - 1 + (h - 12) / 24);
    const decl = 0.006918 - 0.399912 * Math.cos(g) + 0.070257 * Math.sin(g) - 0.006758 * Math.cos(2 * g) + 0.000907 * Math.sin(2 * g) - 0.002697 * Math.cos(3 * g) + 0.00148 * Math.sin(3 * g);
    const eqt = 229.18 * (0.000075 + 0.001868 * Math.cos(g) - 0.032077 * Math.sin(g) - 0.014615 * Math.cos(2 * g) - 0.040849 * Math.sin(2 * g));
    const LON = M.longitud ?? -100.39, tz = -6;
    const tst = h * 60 + eqt + 4 * LON - 60 * tz, ha = (tst / 4 - 180) * Math.PI / 180, lat = LAT * Math.PI / 180;
    const cz = Math.sin(lat) * Math.sin(decl) + Math.cos(lat) * Math.cos(decl) * Math.cos(ha), zen = Math.acos(Math.min(1, Math.max(-1, cz)));
    let az = Math.acos(Math.min(1, Math.max(-1, (Math.sin(lat) * Math.cos(zen) - Math.sin(decl)) / (Math.cos(lat) * Math.sin(zen))))) * 180 / Math.PI;
    az = ha > 0 ? (az + 180) % 360 : (540 - az) % 360;
    return { az, el: 90 - zen * 180 / Math.PI };
  }
  const despacho = () => vista === 'maqueta' && !document.getElementById('filaSol')?.classList.contains('on');
  function luzDespacho() {
    const on = despacho();
    // 18 dic (Arquitecto DEC): con Luz solar la sombra es de la casa completa aunque haya corte; three recorta la sombra si clipShadows = true
    esc.traverse((o) => { if (o.isMesh) [].concat(o.material).forEach((m) => { if (m && m.clippingPlanes?.length) { if (m.userData._clipS === undefined) m.userData._clipS = !!m.clipShadows; m.clipShadows = (on || window.__vector) ? m.userData._clipS || !!window.__vector : false; } }); });
    esc.traverse((o) => { if (o.isMesh && o.userData._depthSol === undefined) o.userData._depthSol = o.customDepthMaterial || null; if (o.isMesh) o.customDepthMaterial = (on || window.__vector) ? undefined : o.userData._depthSol || undefined; });
    if (!on) return ponerSol(+cont.querySelector('#hora').value);
    // lámpara de despacho: alta y un poco al frente de la cámara inicial, cálida neutra; sin luces interiores
    sol.position.set(centro.x - radio * 0.35, radio * 2.2, centro.z + radio * 0.55); sol.target.position.copy(centro);
    const sc = sol.shadow.camera; sc.left = sc.bottom = -radio; sc.right = sc.top = radio; sc.near = 1; sc.far = radio * 5; sc.updateProjectionMatrix();
    sol.intensity = 3.4; sol.color.set(0xfff6ea); MAT_VIDRIO_MAQ.emissive.setHex(0xffb35c); MAT_VIDRIO_MAQ.emissiveIntensity = 0.18; MAT_VIDRIO_MAQ.opacity = 0.16; hemi.intensity = 1.05;
    luzInterior().forEach((l) => { l.visible = true; l.intensity = 5; });   // siempre luz artificial adentro (Arquitecto DEC, 18 dic)
  }
  new MutationObserver(() => luzDespacho()).observe(document.getElementById('filaSol') || document.body, { attributes: true, attributeFilter: ['class'] });
  function ponerSol(h) { if (despacho()) return luzDespacho();
    if (window.__vector) { const a = 10 * Math.PI / 180, e = 62 * Math.PI / 180;   // sol fijo de la portada (Blender: x, y → three: x, −z)
      sol.position.set(centro.x - Math.sin(a) * Math.cos(e) * 60, centro.y + Math.sin(e) * 60, centro.z + Math.cos(a) * Math.cos(e) * 60); sol.target.position.copy(centro);
      const s = sol.shadow.camera; s.left = s.bottom = -radio; s.right = s.top = radio; s.near = 1; s.far = 160; s.updateProjectionMatrix();
      sol.intensity = 2.2; sol.color.set(0xfff0dc); hemi.intensity = 0; LUZ_INT?.forEach((l) => (l.visible = false)); MAT_VIDRIO_MAQ.emissiveIntensity = 0; return; }
    txt.textContent = `${String(Math.floor(h)).padStart(2, '0')}:${String(Math.round((h % 1) * 60)).padStart(2, '0')}`;
    const { az, el } = posSol(h);
    // rumbo de +Y del modelo = fachada + 180°; three: x = X, z = −Y
    const rumboY = (AZ_FACHADA + 180) % 360, th = (az - rumboY) * Math.PI / 180, e = Math.max(2, el) * Math.PI / 180;
    const dx = Math.sin(th) * Math.cos(e), dy = Math.cos(th) * Math.cos(e), up = Math.sin(e);
    sol.position.set(centro.x + dx * 60, centro.y + up * 60, centro.z - dy * 60); sol.target.position.copy(centro);   // 18 dic: altura medida desde el centro (antes salía ~2.6° más baja)
    const s = sol.shadow.camera; s.left = s.bottom = -radio; s.right = s.top = radio; s.near = 1; s.far = 160; s.updateProjectionMatrix();
    // 18 dic (Arquitecto DEC): al atardecer y de noche la luz interior sale por cancelerías y ventanas; de día, vidrio normal
    const noche = Math.max(0, Math.min(1, (10 - el) / 12)); MAT_VIDRIO_MAQ.emissive.setHex(0xffb35c); MAT_VIDRIO_MAQ.emissiveIntensity = 0.9 * noche; MAT_VIDRIO_MAQ.opacity = 0.16 + 0.2 * noche;
    hemi.intensity = (vista === 'maqueta' ? 1.35 : 1.7) * (1 - 0.15 * noche);   // 18 dic (Arquitecto DEC): sombras ligeras, nunca súper negras: más relleno de cielo
    // luz cálida adentro que se derrama por los vanos (estilo de las fotos de maqueta: blanca, fondo negro, interior encendido)
    if (vista === 'maqueta') luzInterior().forEach((l) => { l.visible = true; l.intensity = 2.5 + 9 * noche; }); else LUZ_INT?.forEach((l) => (l.visible = false));
    sol.intensity = el > 0 ? (vista === 'maqueta' ? 4.4 : 2.6) * Math.min(1, el / 12 + 0.2) : 0.15; sol.color.setHSL(0.09, 0.6, el < 15 ? 0.78 : 0.92);
  }
  // ---------- ✂ Corte 2D (David, 30 nov 2026): en la planta se tocan dos puntos → la casa cortada en esa línea, vista de frente
  // y sin perspectiva (como plano), con niveles y cotas semiautomáticas leídas del modelo con rayos. Sirve para detalles en obra.
  let sec = null, ctlSec = null, cortesAntesSec = null;
  const camSec = new THREE.OrthographicCamera(-5, 5, 5, -5, 0.01, 300);
  const svgSec = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); svgSec.setAttribute('class', 'cotas-seccion'); cont.appendChild(svgSec);
  const barraSec = document.createElement('div'); barraSec.className = 'barra-seccion vl-ocultar';
  barraSec.innerHTML = '<b>✂ Corte</b><button data-s="voltear">⇄ Otro lado</button><button data-s="cotas" class="on">📏 Cotas</button><button data-s="lineas">✏️ Líneas</button><button data-s="cota">＋ Cota</button><span class="sep-nv">Muebles</span><button data-s="mu1" class="on">Con</button><button data-s="mu0">Sin</button>' + botonesNivel() + '<button data-s="cerrar">✕ Cerrar</button>';
  cont.appendChild(barraSec);
  const NIVEL0 = M.nivel_0 ?? 0;   // piso terminado de PB = N ±0.00 en las etiquetas
  const fmt = (v) => (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(2);
  function medirSeccion(A, u, n, L) {
    const arq = TODAS.filter((o) => o.visible && !o.userData._vidrio && capaDe(o) === 'arquitectura'), r = new THREE.Raycaster(), nm = new THREE.Matrix3();
    const nWorld = (h) => { nm.getNormalMatrix(h.object.matrixWorld); return h.face.normal.clone().applyMatrix3(nm).normalize(); };
    const unicos = NPT.map(([y]) => ({ y, arriba: true })), pisos = unicos.filter((v) => v.y < 6), cadenas = [];
    for (const f of pisos) {
      const o = A.clone().addScaledVector(u, -0.3).addScaledVector(n, 0.03); o.y = f.y + 1.0;
      r.set(o, u.clone()); r.far = L + 0.6;
      const ts = []; for (const h of r.intersectObjects(arq, false)) { if (Math.abs(nWorld(h).dot(u)) < 0.7) continue; const t = h.distance - 0.3; if (t < -0.05 || t > L + 0.05) continue; if (!ts.length || t - ts[ts.length - 1] > 0.02) ts.push(t); }
      if (ts.length >= 2) cadenas.push({ y: f.y, ts });
    }
    return { niveles: unicos, cadenas };
  }
  function seccion(a, b, voltear, nivel) {
    if (!modelo) { estado.seccionPendiente = [a, b, voltear, nivel]; return; }
    if (caja) { caja = null; aplicarCaja(); barraCaja.style.display = 'none'; }
    if (nivel !== undefined) ponNivel(nivel || 'todos');
    const A = new THREE.Vector3(a[0], 0, -a[1]), B = new THREE.Vector3(b[0], 0, -b[1]), L = A.distanceTo(B); if (L < 0.3) return;
    // 10 dic 2026 (corte 2D casi vacío): los cortes propios de la maqueta (Planta baja/alta y ✂ Corte a lo largo/ancho) seguían
    // activos dentro del corte 2D y le quitaban media casa. Se apagan mientras dura el corte 2D y se devuelven al cerrarlo.
    if (!sec) { cortesAntesSec = [corte.constant, corteL.constant, corteT.constant]; corte.constant = corteL.constant = corteT.constant = 1000; }
    const u = B.clone().sub(A).normalize(); let n = new THREE.Vector3(-u.z, 0, u.x); if (voltear) n.negate();
    // se queda lo que está del lado n (lo que se ve detrás del corte) y solo a lo largo de la línea (±0.3 m)
    SEC[0].normal.copy(n); SEC[0].constant = -n.dot(A);
    SEC[1].normal.copy(u); SEC[1].constant = -u.dot(A) + 0.3;
    SEC[2].normal.copy(u).negate(); SEC[2].constant = u.dot(B) + 0.3;
    let yMin = Infinity, yMax = -Infinity; TODAS.forEach((o) => { if (o.visible && capaDe(o) === 'arquitectura' && !/^CALLE/i.test(o.name || o.parent?.name || '')) { const bb = new THREE.Box3().setFromObject(o); yMin = Math.min(yMin, bb.min.y); yMax = Math.max(yMax, bb.max.y); } });
    yMax = Math.min(yMax, 12);
    const med = medirSeccion(A, u, n, L);
    estado.onSeccion?.(a, b, !!voltear);   // la planta redibuja la línea A–A' con las flechas hacia donde se mira
    sec = { A, B, u, n, L, yMin, yMax, med, a, b, voltear: !!voltear, cotas: sec ? sec.cotas : true, lineas: sec ? sec.lineas : false, panelOculto: sec ? sec.panelOculto : false };
    const mid = A.clone().add(B).multiplyScalar(0.5); mid.y = (yMin + yMax) / 2;
    camSec.position.copy(mid).addScaledVector(n, -60); camSec.up.set(0, 1, 0); camSec.lookAt(mid);
    if (!ctlSec) { ctlSec = new OrbitControls(camSec, ren.domElement); ctlSec.enableRotate = false; ctlSec.screenSpacePanning = true; ctlSec.zoomToCursor = true; }
    ponPlano(true);
    ctlSec.target.copy(mid); ctl.enabled = false; ctlSec.enabled = true;
    barraSec.style.display = 'flex'; encuadreSec(); grupoCaja.visible = false; revisaCorte(); svgSec.style.display = 'block';
    const pm = cont.querySelector('#panelMaq'); if (pm && pm.style.display !== 'none') { pm.style.display = 'none'; sec.panelOculto = true; }
    barraSec.querySelector('[data-s=cotas]').classList.toggle('on', sec.cotas);
  }
  function encuadreSec() {
    if (!sec) return; const r = cont.getBoundingClientRect(), asp = r.width / Math.max(1, r.height);
    // el dibujo cabe entre la barra de botones y las herramientas, con lugar para los niveles a la derecha
    const mI = r.width < 700 ? 50 : 130, mD = r.width < 700 ? 110 : 210, mA = barraSec.offsetHeight + 34, mB = 96, alto = sec.yMax - sec.yMin + 1.5 + (sec.cotas ? 0.6 * sec.med.cadenas.length + 1 : 0);
    const k = Math.max((sec.L + 9.2) / Math.max(100, r.width - mI - mD), alto / Math.max(100, r.height - mA - mB));   // metros por pixel
    camSec.left = -k * r.width / 2; camSec.right = k * r.width / 2; camSec.top = k * r.height / 2; camSec.bottom = -k * r.height / 2; camSec.zoom = 1;
    const mid = sec.A.clone().add(sec.B).multiplyScalar(0.5), der = new THREE.Vector3(-sec.n.z, 0, sec.n.x).multiplyScalar(k * (mD - mI) / 2); mid.add(der);
    mid.y = sec.yMax + 0.5 - k * (r.height / 2 - mA);
    camSec.position.copy(mid).addScaledVector(sec.n, -60); ctlSec.target.copy(mid); camSec.updateProjectionMatrix();
  }
  function cerrarSeccion() {
    if (sec?.panelOculto) { const pm = cont.querySelector('#panelMaq'); if (pm) pm.style.display = ''; }
    ponPlano(false); sec = null; SEC.forEach((p) => (p.constant = 1000)); estado.onCerrarSeccion?.();
    if (cortesAntesSec) { [corte.constant, corteL.constant, corteT.constant] = cortesAntesSec; cortesAntesSec = null; } if (ctlSec) ctlSec.enabled = false; ctl.enabled = true;
    barraSec.style.display = 'none'; svgSec.style.display = 'none'; svgSec.innerHTML = ''; if (caja) grupoCaja.visible = true; else ponNivel('todos'); revisaCorte();
  }
  barraSec.querySelector('[data-s=cerrar]').onclick = cerrarSeccion;
  barraSec.querySelector('[data-s=voltear]').onclick = () => sec && seccion(sec.a, sec.b, !sec.voltear);
  // ✏️ Líneas (David, 30 nov 2026): el corte como plano de líneas. Lo cortado en negro sólido (poché) y lo de atrás en línea fina.
  // Las líneas salen de cambios de normal o de profundidad en pantalla, NO de las aristas de cada pieza: así la junta entre el
  // muro de PB y el de PA (mismo plano) no se dibuja. Dos pasadas: normales+cara (frente/espalda) a una textura, y un filtro de bordes.
  let rtLin = null, matLin = null, quadLin = null;
  function prepLineas() {
    rtLin = new THREE.WebGLRenderTarget(2, 2, { depthTexture: new THREE.DepthTexture(2, 2), type: THREE.UnsignedByteType });
    matLin = new THREE.MeshNormalMaterial({ side: THREE.DoubleSide, clippingPlanes: PLANOS });
    matLin.onBeforeCompile = (s) => { s.fragmentShader = s.fragmentShader.replace(/}\s*$/, '  gl_FragColor.a = gl_FrontFacing ? 1.0 : 0.0;\n}'); };
    const sm = new THREE.ShaderMaterial({ uniforms: { tN: { value: rtLin.texture }, tD: { value: rtLin.depthTexture }, res: { value: new THREE.Vector2(2, 2) } },
      vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: `uniform sampler2D tN; uniform sampler2D tD; uniform vec2 res; varying vec2 vUv;
        void main(){
          vec2 p = 1.0 / res; vec4 c = texture2D(tN, vUv); float d = texture2D(tD, vUv).x;
          float en = 0.0, ed = 0.0;
          for (int i = 0; i < 4; i++) {
            vec2 o = i == 0 ? vec2(p.x, 0.0) : i == 1 ? vec2(-p.x, 0.0) : i == 2 ? vec2(0.0, p.y) : vec2(0.0, -p.y);
            vec4 c2 = texture2D(tN, vUv + o); float d2 = texture2D(tD, vUv + o).x;
            en = max(en, length(c2.rgb - c.rgb)); ed = max(ed, abs(d2 - d));
            if ((d2 < 1.0) != (d < 1.0)) ed = 1.0;
          }
          vec3 col = vec3(1.0);
          if (d < 1.0 && c.a < 0.5) col = vec3(0.188, 0.180, 0.173);   // #302E2C        // lo cortado: gris oscuro (18 dic, mismo tono que las tapas 3D)
          if (en > 0.25 || ed > 0.0004) col = min(col, vec3(0.12));         // aristas reales: cambio de cara o de profundidad
          gl_FragColor = vec4(col, 1.0);
        }`, depthTest: false, depthWrite: false });
    quadLin = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), sm); quadLin.frustumCulled = false;
  }
  const escLin = new THREE.Scene(), camLin = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  function renderLineas() {
    if (!rtLin) { prepLineas(); escLin.add(quadLin); }
    const w = ren.domElement.width, h = ren.domElement.height;
    if (rtLin.width !== w || rtLin.height !== h) { rtLin.setSize(w, h); quadLin.material.uniforms.res.value.set(w, h); }
    const fondo = esc.background, piso0 = piso.visible, caja0 = grupoCaja.visible;
    const rel0 = RELLENO.visible; esc.background = null; piso.visible = false; grupoCaja.visible = false; RELLENO.visible = false; esc.overrideMaterial = matLin;
    ren.setRenderTarget(rtLin); ren.setClearColor(0x000000, 0); ren.clear(); ren.render(esc, camSec);
    ren.setRenderTarget(null); esc.overrideMaterial = null; esc.background = fondo; piso.visible = piso0; grupoCaja.visible = caja0; RELLENO.visible = rel0;
    ren.render(escLin, camLin);
    // 18 dic: encima, las tapas del relleno (muros, losas y piezas BIM) también en la vista de planos
    if (RELLENO.visible && capasRelleno.length) { const ac = ren.autoClear, bg = esc.background, lm = camSec.layers.mask; ren.autoClear = false; esc.background = null; camSec.layers.set(7);
      ren.clearStencil(); ren.render(esc, camSec); camSec.layers.mask = lm; esc.background = bg; ren.autoClear = ac; }
  }
  barraSec.querySelector('[data-s=cota]').onclick = (ev) => { if (!sec) return; sec.modoCota = !sec.modoCota; sec.sel = null; ev.currentTarget.classList.toggle('on', sec.modoCota); if (sec.modoCota && !sec.cotas) barraSec.querySelector('[data-s=cotas]').click(); };
  const muSec = (on) => { ponMuebles(on); barraSec.querySelector('[data-s=mu1]').classList.toggle('on', on); barraSec.querySelector('[data-s=mu0]').classList.toggle('on', !on); };
  barraSec.querySelector('[data-s=mu1]').onclick = () => muSec(true); barraSec.querySelector('[data-s=mu0]').onclick = () => muSec(false);
  barraSec.querySelector('[data-s=lineas]').onclick = (ev) => { if (!sec) return; sec.lineas = !sec.lineas; ev.currentTarget.classList.toggle('on', sec.lineas); };
  barraSec.querySelector('[data-s=cotas]').onclick = (ev) => { if (!sec) return; sec.cotas = !sec.cotas; ev.currentTarget.classList.toggle('on', sec.cotas); };
  // Nombres de los espacios que cruza el corte (18 dic 2026, Arquitecto DEC: «en los cortes no se presenta la etiqueta del nombre
  // de la zona de cada espacio. Hay que ponérsela»). Contornos de la planta (datos.json, caras interiores de ArchiCAD): se busca
  // el tramo de la línea A–B que cae dentro de cada espacio y el nombre va a la mitad, a 1.5 m sobre su piso.
  const PISO_NOMBRE = { st: -2.63, pb: 0.506, pa: 3.8 };
  function tramosDentro(poli, a, b) {
    const L = Math.hypot(b[0] - a[0], b[1] - a[1]), ts = [0, 1];
    for (let i = 0; i < poli.length; i++) { const p = poli[i], q = poli[(i + 1) % poli.length];
      const d1 = [b[0] - a[0], b[1] - a[1]], d2 = [q[0] - p[0], q[1] - p[1]], den = d1[0] * d2[1] - d1[1] * d2[0]; if (Math.abs(den) < 1e-9) continue;
      const w = [p[0] - a[0], p[1] - a[1]], t = (w[0] * d2[1] - w[1] * d2[0]) / den, u = (w[0] * d1[1] - w[1] * d1[0]) / den;
      if (t > 0 && t < 1 && u >= 0 && u <= 1) ts.push(t); }
    ts.sort((x, y) => x - y); const dentro = (x, y) => { let c = false; for (let i = 0, j = poli.length - 1; i < poli.length; j = i++) { const [xi, yi] = poli[i], [xj, yj] = poli[j]; if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) c = !c; } return c; };
    const out = []; for (let i = 1; i < ts.length; i++) { const m = (ts[i - 1] + ts[i]) / 2; if (ts[i] - ts[i - 1] > 1e-4 && dentro(a[0] + (b[0] - a[0]) * m, a[1] + (b[1] - a[1]) * m)) out.push([ts[i - 1] * L, ts[i] * L]); }
    return out;
  }
  function nombresCorte(P) {
    if (!sec || !D.niveles) return '';
    const yLo = NIV[0].constant < 500 ? -NIV[0].constant - 0.05 : -Infinity, yHi = NIV[1].constant < 500 ? NIV[1].constant + 0.05 : Infinity;
    const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
    let h = ''; const puestas = [];
    for (const [k, piso] of Object.entries({ pb: 0.25, pa: 3.35 })) {   // NPT del ArchiCAD de Cumbres
      const N = D.niveles[k]; if (!N || !(piso + 1.5 >= yLo && piso + 1.5 <= yHi)) continue;
      for (const e of N.espacios || []) {
        if (e.vacio || e.rotulo === false || !e.poli) continue;
        const tr = tramosDentro(e.poli, sec.a, sec.b); if (!tr.length) continue;
        const [t0, t1] = tr.reduce((m, x) => (x[1] - x[0] > m[1] - m[0] ? x : m)); if (t1 - t0 < 0.6) continue;
        const [x, y] = P((t0 + t1) / 2, piso + 1.5), [xa] = P(t0, piso), [xb] = P(t1, piso), ancho = Math.abs(xb - xa);
        const nom = esc(e.nombre_cliente || e.nombre), fs = Math.max(10, Math.min(15, ancho / Math.max(6, nom.length) * 1.7));
        const bw = nom.length * fs * 0.6 + 14, bh = fs * 1.5 + 2; let yy = y;
        if (sec.persona) { const [px, py] = P(sec.persona.t, sec.persona.y + 1.72), [px2] = P(sec.persona.t + 0.32, 0), [, pb] = P(0, sec.persona.y); if (Math.abs(px - x) < bw / 2 + Math.abs(px2 - px) && yy > py - bh && yy < pb) yy = py - bh * 0.8; }   // el letrero sube: nunca tapa a la figura humana
        // si choca con otra etiqueta ya puesta, baja un renglón (las cajas de espacios chicos quedan juntas)
        for (let k2 = 0; k2 < 6 && puestas.some((q) => Math.abs(q.x - x) < (q.w + bw) / 2 + 3 && Math.abs(q.y - yy) < (q.h + bh) / 2 + 2); k2++) yy += bh + 4;
        puestas.push({ x, y: yy, w: bw, h: bh });
        h += `<g class="nom-sec"><rect x="${x - bw / 2}" y="${yy - fs * 0.75 - 4}" width="${bw}" height="${bh}" rx="${fs * 0.6}"/><text x="${x}" y="${yy + fs * 0.35}" text-anchor="middle" style="font-size:${fs}px">${nom}</text></g>`;
      }
    }
    return h;
  }
  function pintaCotas() {
    if (!sec) { svgSec.innerHTML = ''; return; }
    const r = cont.getBoundingClientRect(), W = r.width, H = r.height; svgSec.setAttribute('viewBox', `0 0 ${W} ${H}`);
    const P = (t, y) => { const v = sec.A.clone().addScaledVector(sec.u, t); v.y = y; v.project(camSec); return [(v.x + 1) / 2 * W, (1 - v.y) / 2 * H]; };
    const vis = P(sec.L, 0)[0] >= P(0, 0)[0] ? 1 : -1;   // +1 si A→B corre de izquierda a derecha en pantalla
    let h = ''; sec.zonas = []; ponPoche(P, W, H);
    h += laminaPlano(P, W, H);
    h += nombresCorte(P);   // 18 dic (Arquitecto DEC): el nombre de cada espacio cortado, siempre (con o sin cotas)
    if (!sec.cotas) { svgSec.innerHTML = h; return; }
    const sel = sec.sel;
    // cota: línea, remates diagonales y texto
    const linea = (p, q, txt, vert, cls = 'c') => { const [x1, y1] = p, [x2, y2] = q, mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
      h += `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" class="${cls}"/>` + [p, q].map(([x, y]) => `<line x1="${x - 5}" y1="${y + 5}" x2="${x + 5}" y2="${y - 5}" class="${cls}"/>`).join('');
      if (Math.hypot(x2 - x1, y2 - y1) > 26) h += vert ? `<text x="${mx - 8}" y="${my}" transform="rotate(-90 ${mx - 8} ${my})" text-anchor="middle">${txt}</text>` : `<text x="${mx}" y="${my - 6}" text-anchor="middle">${txt}</text>`; };
    // línea de proyección: del punto medido a la línea de cota
    const proy = (a, b) => { h += `<line x1="${a[0]}" y1="${a[1]}" x2="${b[0]}" y2="${b[1]}" class="p"/>`; };
    // solo lo del nivel que se está viendo (Todos / P. baja / P. alta / Azotea)
    const yLo = NIV[0].constant < 500 ? -NIV[0].constant - 0.05 : -Infinity, yHi = NIV[1].constant < 500 ? NIV[1].constant + 0.05 : Infinity;
    const enRango = (y) => y >= yLo && y <= yHi;
    const niveles = sec.med.niveles.filter((v) => enRango(v.y)), cadenas = sec.med.cadenas.map((c, i) => ({ ...c, i })).filter((c) => enRango(c.y));
    // cadena vertical a la izquierda: niveles + alturas agregadas con «＋ Cota»
    const tv = vis > 0 ? sec.casa[0] - 4.7 : sec.casa[1] + 4.7;
    const extra = (sec.extraY || []).filter((e) => enRango(e.y));
    const ys = [...new Set([...niveles.map((v) => v.y), ...extra.map((e) => e.y)].map((y) => Math.round(y * 1000) / 1000))].sort((a, b) => a - b);
    const clsV = sel && sel.tipo === 'v' ? 'c sel' : 'c';
    for (let i = 1; i < ys.length; i++) { const d = ys[i] - ys[i - 1]; if (d < 0.02) continue; linea(P(tv, ys[i - 1]), P(tv, ys[i]), d.toFixed(2), true, clsV); }
    for (const e of extra) proy(P(e.t, e.y), P(tv, e.y));
    if (ys.length > 1) { const [x] = P(tv, 0); sec.zonas.push({ tipo: 'v', x, y0: P(0, ys[ys.length - 1])[1], y1: P(0, ys[0])[1] }); }
    // cadenas horizontales debajo del dibujo, una por piso, con líneas de proyección desde cada punto medido, y cota total
    const yBase = Math.max(sec.yMin - 0.7, isFinite(yLo) ? yLo : -Infinity);
    cadenas.forEach((c, k) => { const y = yBase - 0.45 - k * 0.6, cls = sel && sel.tipo === 'h' && sel.i === c.i ? 'c sel' : 'c';
      for (const t of c.ts) proy(P(t, y + 0.22), P(t, y - 0.08));
      for (let j = 1; j < c.ts.length; j++) { const d = c.ts[j] - c.ts[j - 1]; if (d < 0.02) continue; linea(P(c.ts[j - 1], y), P(c.ts[j], y), d.toFixed(2), false, cls); }
      const [xl, yl] = P(vis > 0 ? -0.4 : sec.L + 0.4, y); h += `<text x="${xl + (vis > 0 ? -6 : 6)}" y="${yl + 4}" text-anchor="${vis > 0 ? 'end' : 'start'}" class="npt-n">NPT ${fmt(c.y)}</text>`;
      const xa = P(c.ts[0], y)[0], xb = P(c.ts[c.ts.length - 1], y)[0]; sec.zonas.push({ tipo: 'h', i: c.i, y: yl, x0: Math.min(xa, xb), x1: Math.max(xa, xb) }); });
    if (cadenas.length) { const c0 = cadenas.reduce((a, c) => (c.ts[c.ts.length - 1] - c.ts[0] > a.ts[a.ts.length - 1] - a.ts[0] ? c : a)), y = yBase - 0.45 - cadenas.length * 0.6;
      linea(P(c0.ts[0], y), P(c0.ts[c0.ts.length - 1], y), (c0.ts[c0.ts.length - 1] - c0.ts[0]).toFixed(2) + ' total'); }
    if (sec.modoCota) h += `<text x="${W / 2}" y="${H - 18}" text-anchor="middle" class="ayuda-cota">${sel ? 'Toca el punto que quieres agregar a esa cota' : 'Toca una línea de cotas para elegirla'}</text>`;
    svgSec.innerHTML = h;
  }
  // ＋ Cota (David, 30 nov 2026): se toca una cadena de cotas para elegirla y luego un punto del corte → se agrega a esa cadena.
  // Horizontal: agrega la posición a lo largo del corte. Vertical (la de los niveles): agrega esa altura.
  {
    let abajoC = null; const rc = new THREE.Raycaster(), v2 = new THREE.Vector2();
    ren.domElement.addEventListener('pointerdown', (ev) => { abajoC = [ev.clientX, ev.clientY]; });
    ren.domElement.addEventListener('pointerup', (ev) => {
      if (!sec || !sec.modoCota || !abajoC || Math.hypot(ev.clientX - abajoC[0], ev.clientY - abajoC[1]) > 6) return;
      const r = cont.getBoundingClientRect(), x = ev.clientX - r.left, y = ev.clientY - r.top;
      const z = (sec.zonas || []).find((z) => z.tipo === 'h' ? Math.abs(y - z.y) < 14 && x > z.x0 - 14 && x < z.x1 + 14 : Math.abs(x - z.x) < 14 && y > Math.min(z.y0, z.y1) - 14 && y < Math.max(z.y0, z.y1) + 14);
      if (z) { sec.sel = z; return; }
      if (!sec.sel) return;
      // punto tocado: primero sobre lo que se ve del modelo; si no hay nada, sobre el plano del corte
      v2.set(x / r.width * 2 - 1, -y / r.height * 2 + 1); rc.setFromCamera(v2, camSec);
      let p = rc.intersectObjects(TODAS.filter((o) => o.visible), false)[0]?.point;
      if (!p) { p = new THREE.Vector3(); if (!rc.ray.intersectPlane(new THREE.Plane().setFromNormalAndCoplanarPoint(sec.n, sec.A), p)) return; }
      const t = p.clone().sub(sec.A).dot(sec.u);
      if (sec.sel.tipo === 'h') { const c = sec.med.cadenas[sec.sel.i]; c.ts = [...c.ts, t].sort((a, b) => a - b); }
      else sec.extraY = [...(sec.extraY || []), { y: p.y, t }];
    });
  }
  estado.seccion = seccion; estado.cerrarSeccion = cerrarSeccion;
  let COMP = null, AO = null;
  const compositor = () => { if (COMP) return COMP; const r = cont.getBoundingClientRect();
    const rt = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, stencilBuffer: true, samples: 4 });
    COMP = new EffectComposer(ren, rt); COMP.addPass(new RenderPass(esc, cam));
    AO = new GTAOPass(esc, cam, r.width, r.height); AO.normalMaterial.clippingPlanes = PLANOS;   // respeta los cortes
    AO.updateGtaoMaterial({ radius: 1.4, distanceExponent: 1.6, thickness: 2.0, scale: 1.25, samples: 16 });
    AO.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 7, rings: 2, samples: 16 }); AO.blendIntensity = 0.85;
    { const ro = AO.renderOverride.bind(AO);   // 18 dic: la sombra de ambiente solo con la casa (el piso y las ayudas dejaban una mancha negra en el fondo)
      AO.renderOverride = (r, mat, ...a) => { if (mat !== AO.normalMaterial) return ro(r, mat, ...a); const otros = esc.children.filter((c) => c !== modelo && !c.isLight), s = otros.map((o) => o.visible);
        otros.forEach((o) => (o.visible = false)); ro(r, mat, ...a); otros.forEach((o, i) => (o.visible = s[i])); }; }
    COMP.addPass(AO); COMP.addPass(new OutputPass()); COMP.setPixelRatio(ren.getPixelRatio()); COMP.setSize(r.width, r.height); return COMP; };
  const tam = () => { const r = cont.getBoundingClientRect(); ren.setSize(r.width, r.height); COMP?.setSize(r.width, r.height); cam.aspect = r.width / Math.max(1, r.height); cam.updateProjectionMatrix(); encuadreSec(); };
  new ResizeObserver(tam).observe(cont); tam();
  ren.clippingPlanes = [];
  // 7 dic 2026: la sombra del sol solo se recalcula cuando cambia algo que la mueve (hora, cortes, muebles, vista), no en cada cuadro
  ren.shadowMap.autoUpdate = false; let firmaSombra = '';
  ren.setAnimationLoop(() => { if (!cont.classList.contains('on')) return;
    if (Math.abs(ren.domElement.clientWidth - cont.clientWidth) > 1 || Math.abs(ren.domElement.clientHeight - cont.clientHeight) > 1) tam();   // 25 dic: al volver de la planta el dibujo quedaba de otro tamaño que las cotas
    const fs = PLANOS.map((p) => p.constant.toFixed(3) + p.normal.x.toFixed(3) + p.normal.z.toFixed(3)).join() + sol.position.toArray().map((v) => v.toFixed(2)).join() + conMuebles + vista + (modelo ? 1 : 0) + PLAFONES.map((p) => +p.visible).join('');
    if (fs !== firmaSombra) { firmaSombra = fs; ren.shadowMap.needsUpdate = true; }
    actualizaRelleno(); UPROF.value = !sec && corte.constant < 500 ? 40 : 0.6; UPROF_M.value = corte.constant < 500 ? 40 : -1;   // 25 dic: en los cortes verticales no se pintan de negro los muebles abiertos
    // 18 dic (Arquitecto DEC, regla): con cualquier corte activo las luces interiores bajan 50 % para no sumarse a la luz solar
    const kCorte = (sec || caja || [corte, corteL, corteT].some((p) => p.constant < 999)) ? 0.5 : 1;
    const escalaLuzInt = (f) => LUZ_INT?.forEach((l) => { const u = l.userData; if (u.ult == null || Math.abs(l.intensity - u.ult) > 1e-6) u.ib = l.intensity; l.intensity = u.ib * f; u.ult = l.intensity; });
    if (sec) escalaLuzInt(kCorte);
    const _tapas = capasRelleno.map((g) => g.tapa.material);
    if (sec) { colorCorte(false, _tapas); ctlSec.update(); if (sec.lineas) renderLineas(); else { cuadroPlano(); ren.render(esc, camSec); } pintaCotas(); return; }
    if (viaje) { const k = Math.min(1, (performance.now() - viaje.t0) / 650), e = k * k * (3 - 2 * k);
      cam.position.lerpVectors(viaje.p0, viaje.p1, e); ctl.target.lerpVectors(viaje.q0, viaje.q1, e); if (k >= 1) viaje = null; }
    ctl.update(); tamJaladeras(); actualizaSombrasC();
    // 18 dic (Arquitecto DEC: «de cerca, demasiada exposición»): de lejos igual que antes; al acercarse baja la luz interior y la exposición
    if (vista === 'maqueta') { const d = cam.position.distanceTo(ctl.target), f = Math.min(1, Math.max(0.3, (d - 2) / 16));
      escalaLuzInt(f * kCorte);
      const e0 = 1.05; ren.toneMappingExposure = e0 * (0.84 + 0.16 * f) * autoExpo.k * EXPO_AMB; }
    colorCorte(vista === 'maqueta', _tapas);
    if (vista === 'maqueta') { compositor().render(); medirExpo(); } else ren.render(esc, cam); });
  // 18 dic (Arquitecto DEC, regla): a ninguna hora del sol la maqueta se quema a blancos ni se va a negros.
  // Cada 12 cuadros se mide la imagen ya dibujada (64×40) y se corrige la exposición poco a poco:
  // blancos quemados > 1.5 % o casa muy clara → baja; casa oscura (sin contar el fondo negro neutro) → sube. Tope 0.55–1.9.
  // 18 dic 2026 (Arquitecto DEC: «baja exposición ambiental de maqueta viva en 20 % luz menos expuesta»): exposición ×0.8 y la banda
  // de la exposición automática baja en la misma proporción, para que no la regrese sola. Se ajusta con datos.json → maqueta.exposicion_ambiental.
  const EXPO_AMB = M.exposicion_ambiental ?? 0.8;
  const autoExpo = { k: 1, n: 0, cv: null, cx: null }; window.__autoExpo = autoExpo;
  function medirExpo() { if (++autoExpo.n % 12) return;
    if (!autoExpo.cv) { autoExpo.cv = document.createElement('canvas'); autoExpo.cv.width = 64; autoExpo.cv.height = 40; autoExpo.cx = autoExpo.cv.getContext('2d', { willReadFrequently: true }); }
    let d; try { autoExpo.cx.drawImage(ren.domElement, 0, 0, 64, 40); d = autoExpo.cx.getImageData(0, 0, 64, 40).data; } catch (e) { return; }
    let blanco = 0, casa = 0, oscuro = 0, suma = 0;
    for (let i = 0; i < d.length; i += 4) { const r = d[i], g = d[i + 1], b = d[i + 2], l = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
      if (Math.max(r, g, b) >= 250) blanco++;
      if (l < 0.09 && Math.abs(r - b) < 5) continue;   // fondo negro neutro: no cuenta como casa
      casa++; suma += l; if (l < 0.14) oscuro++; }
    const tot = d.length / 4, pB = blanco / tot, media = casa ? suma / casa : 0.5, pO = casa ? oscuro / casa : 0;
    autoExpo.ult = { t: Math.round(performance.now()), pB: +pB.toFixed(3), media: +media.toFixed(3), pO: +pO.toFixed(3), casa };
    let k = autoExpo.k;
    if (pB > 0.015 || media > 0.80 * EXPO_AMB) k *= 0.96; else if ((media < 0.60 * EXPO_AMB || pO > 0.12) && pB < 0.008) k *= 1.03; else if (k > 1 && media > 0.72 * EXPO_AMB) k *= 0.99;
    autoExpo.k = Math.min(1.9, Math.max(0.55, k)); }
  // ⟲ Vista inicial (16 dic): vuelve al encuadre 3/4 de toda la casa; conserva nivel, corte, muebles y sol
  estado.vistaInicial = () => { if (!encuadreInicial) return; if (sec) cerrarSeccion(); const v = encuadreInicial();
    viaje = { t0: performance.now(), p0: cam.position.clone(), p1: v.p, q0: ctl.target.clone(), q1: v.t }; };
  // al girar el equipo (vertical ↔ horizontal) la casa completa se vuelve a encuadrar para el nuevo formato
  estado.reencuadrar = () => { if (!encuadreInicial || sec) return; tam(); const v = encuadreInicial(); viaje = null; cam.position.copy(v.p); ctl.target.copy(v.t); ctl.update(); };
  // para la grabación de sesión: leer y poner la vista de la maqueta (cámara, corte y hora del sol)
  const setCorte = (h) => { cont.querySelectorAll('#cortes button[data-h]').forEach((x) => x.classList.toggle('on', x.dataset.h === h)); corte.constant = h === 'todo' ? 1000 : CORTES[h]; revisaCorte(); };
  Object.assign(estado, { ren, esc, cam, ctl, ponerSol, setCorte,
    leer: () => ({ p: cam.position.toArray().map((v) => +v.toFixed(2)), t: ctl.target.toArray().map((v) => +v.toFixed(2)),
                   c: cont.querySelector('#cortes button[data-h].on')?.dataset.h || 'todo', h: +hora.value, cl: +sL.value, ct: +sT.value, mo: mes ? +mes.value : null, cj: caja ? ['x0', 'x1', 'y0', 'y1', 'z0', 'z1'].map((k) => +caja[k].toFixed(2)) : null, il: INV.l ? 1 : 0, it: INV.t ? 1 : 0, mu: conMuebles ? 1 : 0, vi: vista }),
    poner: (m) => { if (!m) return; cam.position.fromArray(m.p); ctl.target.fromArray(m.t); ctl.update(); setCorte(m.c); if (mes && m.mo != null && +mes.value !== m.mo) { mes.value = m.mo; mesTxt.textContent = MESES[m.mo]; ponerSol(+hora.value); }
      if (+hora.value !== m.h) { hora.value = m.h; ponerSol(m.h); }
      if ('cj' in m) { caja = m.cj ? Object.fromEntries(['x0', 'x1', 'y0', 'y1', 'z0', 'z1'].map((k, i) => [k, m.cj[i]])) : null; aplicarCaja(); }
      if (m.mu != null && !!m.mu !== conMuebles) ponMuebles(!!m.mu);
      if (m.vi && m.vi !== vista) ponVista(m.vi);
      if (m.cl != null) { sL.value = m.cl; sT.value = m.ct; INV.l = !!m.il; INV.t = !!m.it; muestraEje(m.ct < 100); const on = m.cl < 100 || m.ct < 100; cont.querySelector('#filaCorte').classList.toggle('on', on); cont.querySelector('#btnCorte').classList.toggle('on', on); ponCorteLT(); } } });
}
