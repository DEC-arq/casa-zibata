// Vista limpia / modo presentación (plantilla DEC Visual, 16 dic 2026).
// Un solo componente para plantas y maqueta: oculta encabezado, menús, listas y herramientas; la vista ocupa ~100 % de la pantalla
// y queda UN botón discreto para volver a los controles. La pantalla completa del navegador es una opción aparte y combinable.
//
// Uso:
//   import { vistaLimpia, pantallaCompleta } from './vista_limpia.js';
//   const vl = vistaLimpia({
//     vista: document.getElementById('vPlanta'),      // la sección que se queda en pantalla
//     boton: document.getElementById('btnLimpiaPl'),  // botón que la abre (en la barra de la vista)
//     capas: [{ id: 'nombres', texto: 'Nombres', on: true }, ...],   // interruptores propios de la vista (opcional)
//     alCambiarCapa: (id, on) => {}, alCambiar: (on) => {},
//     pantallaCompleta: true,                           // ofrecer el botón de pantalla completa del navegador (datos.json → ui.vista_limpia)
//   });
//   vl.abrir(); vl.cerrar(); vl.activa(); vl.ponerCapa(id, on);
//
// Qué se oculta: todo lo marcado con la clase .vl-ocultar y el <header> de la página. Esc (escritorio) sale de la vista limpia.
// iPhone (Safari) no tiene pantalla completa para páginas: el botón no aparece y la vista limpia usa 100dvh.

const CSS = `
body.vl-on > header, body.vl-on .vl-ocultar { display: none !important; }
body.vl-on main { position: fixed; inset: 0; height: 100dvh; z-index: 40; }
.vl-mini { position: absolute; right: max(12px, env(safe-area-inset-right)); top: max(12px, env(safe-area-inset-top)); z-index: 45; display: none; flex-direction: column; align-items: flex-end; gap: 8px; font: 600 16px/1.2 var(--f-texto, system-ui); }
.vista.vl-activa .vl-mini { display: flex; }
.vl-mini > button.vl-abre { min-width: 56px; min-height: 56px; border-radius: 999px; border: 1px solid rgba(255,255,255,.35); background: rgba(21,24,22,.62); color: #F3EFE6; font-size: 22px; backdrop-filter: blur(4px); box-shadow: 0 2px 10px rgba(0,0,0,.18); cursor: pointer; opacity: .78; transition: opacity .2s; }
.vl-mini > button.vl-abre:hover, .vl-mini > button.vl-abre:focus-visible { opacity: 1; }
.vl-mini > button.vl-fuera { min-height: 48px; padding: 0 20px; border: 0; border-radius: 999px; background: var(--tc, #B4532A); color: #fff; font: 700 16px/1 var(--f-texto, system-ui); box-shadow: 0 2px 10px rgba(0,0,0,.25); cursor: pointer; }
.vl-hoja { display: none; flex-direction: column; gap: 6px; min-width: 240px; padding: 10px; border-radius: 14px; background: rgba(248,247,243,.97); border: 1px solid var(--linea, #D6D3CA); box-shadow: 0 8px 28px rgba(0,0,0,.2); }
.vl-mini.abierta .vl-hoja { display: flex; }
.vl-hoja small { color: var(--tinta2, #4A504C); font-weight: 700; font-size: 13px; letter-spacing: .08em; text-transform: uppercase; padding: 4px 6px 0; }
.vl-hoja button { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-height: 48px; padding: 10px 14px; border-radius: 10px; border: 1px solid var(--linea, #D6D3CA); background: #fff; color: var(--tinta, #1B1F1D); font: 600 16px/1.2 var(--f-texto, system-ui); cursor: pointer; text-align: left; }
.vl-hoja button[aria-pressed=true] { border-color: var(--tc, #B4532A); color: var(--tc, #B4532A); box-shadow: inset 0 0 0 1px var(--tc, #B4532A); }
.vl-hoja button[aria-pressed=true]::after { content: '✓'; }
.vl-hoja button.vl-sale { background: var(--tc, #B4532A); border-color: var(--tc, #B4532A); color: #fff; }
`;
let cssPuesto = false;
const ponCSS = () => { if (cssPuesto) return; cssPuesto = true; const s = document.createElement('style'); s.id = 'css-vista-limpia'; s.textContent = CSS; document.head.appendChild(s); };

// ---------- pantalla completa del navegador (separada de la vista limpia)
export const pantallaCompleta = {
  soportada: () => !!(document.fullscreenEnabled || document.webkitFullscreenEnabled),   // iPhone Safari: false
  activa: () => !!(document.fullscreenElement || document.webkitFullscreenElement),
  pedir() { const d = document.documentElement; const f = d.requestFullscreen || d.webkitRequestFullscreen; try { const r = f?.call(d, { navigationUI: 'hide' }); r?.catch?.(() => {}); } catch {} },
  salir() { const f = document.exitFullscreen || document.webkitExitFullscreen; try { const r = f?.call(document); r?.catch?.(() => {}); } catch {} },
  alternar() { this.activa() ? this.salir() : this.pedir(); },
  alCambiar(fn) { document.addEventListener('fullscreenchange', fn); document.addEventListener('webkitfullscreenchange', fn); },
};

const todas = [];
export function vistaLimpia({ vista, boton, capas = [], acciones = [], alCambiarCapa = () => {}, alCambiar = () => {}, pantallaCompleta: conFS = true }) {
  ponCSS();
  const estadoCapas = Object.fromEntries(capas.map((c) => [c.id, c.on !== false]));
  const mini = document.createElement('div'); mini.className = 'vl-mini';
  mini.innerHTML = `<button class="vl-abre" type="button" aria-expanded="false" aria-label="Mostrar menús" title="Mostrar menús (Esc para salir)">☰</button>
    <div class="vl-hoja" role="menu">
      <button class="vl-sale" type="button" data-vl="salir">Mostrar los controles <span aria-hidden="true">↩</span></button>
      ${capas.length ? '<small>Ver sobre la vista</small>' + capas.map((c) => `<button type="button" data-capa="${c.id}" aria-pressed="${estadoCapas[c.id]}">${c.texto}</button>`).join('') + (capas.length > 1 ? '<button type="button" data-vl="ninguna">Ocultar todos los rótulos</button>' : '') : ''}
      ${acciones.map((a, i) => `<button type="button" data-acc="${i}">${a.texto}</button>`).join('')}
      ${conFS && pantallaCompleta.soportada() ? '<small>Pantalla</small><button type="button" data-vl="fs" aria-pressed="false">Pantalla completa</button>' : ''}
    </div>`;
  vista.appendChild(mini);
  // 28 dic (Arquitecto DEC): «ya no hay cómo regresar»: botón de salida siempre a la vista
  const sale = document.createElement('button'); sale.type = 'button'; sale.className = 'vl-fuera'; sale.textContent = '✕ Salir de pantalla completa'; sale.onclick = () => { cerrar(); if (pantallaCompleta.activa()) pantallaCompleta.salir(); }; mini.prepend(sale);
  const abre = mini.querySelector('.vl-abre'), btnFS = mini.querySelector('[data-vl=fs]');
  const hoja = (on) => { mini.classList.toggle('abierta', on); abre.setAttribute('aria-expanded', on); abre.textContent = on ? '✕' : '☰'; abre.setAttribute('aria-label', on ? 'Ocultar menús' : 'Mostrar menús'); abre.title = on ? 'Ocultar menús' : 'Mostrar menús (Esc para salir)'; };
  abre.onclick = () => hoja(!mini.classList.contains('abierta'));
  mini.querySelector('[data-vl=salir]').onclick = () => cerrar();
  mini.querySelectorAll('[data-capa]').forEach((b) => b.onclick = () => ponerCapa(b.dataset.capa, !estadoCapas[b.dataset.capa]));
  const btnNinguna = mini.querySelector('[data-vl=ninguna]'); if (btnNinguna) btnNinguna.onclick = () => capas.forEach((c) => ponerCapa(c.id, false));
  mini.querySelectorAll('[data-acc]').forEach((b) => b.onclick = () => { hoja(false); acciones[+b.dataset.acc].fn(); });
  if (btnFS) btnFS.onclick = () => pantallaCompleta.alternar();
  const marcaFS = () => btnFS?.setAttribute('aria-pressed', pantallaCompleta.activa());
  pantallaCompleta.alCambiar(marcaFS);   // la salida de pantalla completa (Esc, gesto) deja todo consistente: la vista limpia sigue como estaba
  let on = false;
  function abrir() { if (on) return; todas.forEach((o) => o !== api && o.cerrar()); on = true; document.body.classList.add('vl-on'); vista.classList.add('vl-activa'); hoja(false); marcaFS(); alCambiar(true); dispatchEvent(new Event('resize')); }
  function cerrar() { if (!on) return; on = false; document.body.classList.remove('vl-on'); vista.classList.remove('vl-activa'); hoja(false); alCambiar(false); dispatchEvent(new Event('resize')); }
  function ponerCapa(id, v) { estadoCapas[id] = !!v; mini.querySelector(`[data-capa="${id}"]`)?.setAttribute('aria-pressed', !!v); alCambiarCapa(id, !!v); }
  if (boton) boton.onclick = () => abrir();
  const api = { abrir, cerrar, activa: () => on, ponerCapa, capa: (id) => estadoCapas[id], capas: estadoCapas };
  todas.push(api);
  return api;
}
// Esc sale de la vista limpia (si el navegador está en pantalla completa, el primer Esc lo usa el navegador para salir de ella)
addEventListener('keydown', (e) => { if (e.key !== 'Escape' || document.getElementById('visor360')?.classList.contains('on')) return; todas.forEach((o) => o.activa() && o.cerrar()); });
