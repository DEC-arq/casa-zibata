/* DEC Arquitectos · capa de movimiento (paquete del 18 dic 2026). Aditiva: observa clases y no cancela clics. */
(() => {
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const motionPreview = document.documentElement.dataset.motionPreview === 'true';
  const canAnimate = () => !reduceMotion.matches || motionPreview;

  const animateActiveView = (view) => {
    if (!view || !canAnimate()) return;
    view.classList.remove('dec-saliendo', 'dec-entrando');
    void view.offsetWidth;
    view.classList.add('dec-entrando');
    window.setTimeout(() => view.classList.remove('dec-entrando'), 560);
  };

  const animateLeavingView = (view) => {
    if (!view || view.classList.contains('dec-saliendo')) return;
    if (!canAnimate()) return;
    view.classList.remove('dec-entrando');
    view.classList.add('dec-saliendo');
    window.setTimeout(() => view.classList.remove('dec-saliendo'), 350);
  };

  // Observa el estado que ya controla la aplicación. No cancela ni sustituye su navegación.
  const attachViewObserver = () => {
    const views = [...document.querySelectorAll('.vista')];
    if (!views.length) return;
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.attributeName !== 'class') continue;
        const view = record.target;
        const wasActive = (record.oldValue || '').split(/\s+/).includes('on');
        const isActive = view.classList.contains('on');
        // Kit real (18 dic): solo cuando cambia «on». Sin esto, la clase dec-entrando volvía a disparar al observador en un ciclo sin fin y colgaba la página.
        if (isActive && !wasActive) animateActiveView(view);
        else if (wasActive && !isActive) animateLeavingView(view);
      }
    });
    views.forEach((view) => observer.observe(view, {
      attributes: true,
      attributeFilter: ['class'],
      attributeOldValue: true,
    }));
  };

  // Efecto de salida/entrada sobre los paneles de nivel y modo; el clic original sigue su curso.
  const attachPlanTransitions = () => {
    let transitioning = false;
    document.addEventListener('click', (event) => {
      const button = event.target.closest('#niveles button, #modos button');
      if (!button || transitioning || !canAnimate()) return;
      const targets = [
        document.querySelector('#vPlanta .lienzo'),
        document.querySelector('#ficha'),
      ].filter(Boolean);
      if (!targets.length) return;

      transitioning = true;
      const exits = targets.map((target) => target.animate([
        { opacity: 1, transform: 'perspective(900px) scale(1) rotateY(0deg)', filter: 'blur(0)' },
        { opacity: 0, transform: 'perspective(900px) translateY(10px) scale(.92) rotateY(-3deg)', filter: 'blur(2px)' },
      ], { duration: 210, easing: 'cubic-bezier(.55,0,.82,.3)', fill: 'forwards' }));

      window.setTimeout(() => {
        exits.forEach((animation) => animation.cancel());
        targets.forEach((target) => target.animate([
          { opacity: 0, transform: 'perspective(900px) translateY(-8px) scale(.92) rotateY(3deg)', filter: 'blur(2px)' },
          { opacity: 1, transform: 'perspective(900px) translateY(0) scale(1.015) rotateY(0)', filter: 'blur(0)', offset: .78 },
          { opacity: 1, transform: 'none', filter: 'none' },
        ], { duration: 500, easing: 'cubic-bezier(.16,1,.3,1)' }));
        window.setTimeout(() => { transitioning = false; }, 510);
      }, 215);
    }, true);
  };

  // Este selector solo activa un cambio cromático visual si el integrador añade ese control opcional.
  const attachPaletteDemo = () => {
    document.querySelectorAll('[data-dec-palette-toggle]').forEach((button) => {
      button.addEventListener('click', () => {
        const graphite = document.body.dataset.decPalette !== 'grafito';
        document.body.dataset.decPalette = graphite ? 'grafito' : 'naranja';
        button.setAttribute('aria-pressed', String(graphite));
        button.querySelector('[data-palette-label]')?.replaceChildren(
          document.createTextNode(graphite ? 'Acento grafito' : 'Acento naranja'),
        );
      });
    });
  };

  const start = () => {
    attachViewObserver();
    attachPlanTransitions();
    attachPaletteDemo();
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
