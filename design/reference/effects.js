/* Design layer shared by every variant. The approved structure (app.js) is untouched; this only decorates it. */
(function () {
  const THEMES = window.__THEMES__, ALLICONS = window.__ICONS__, DEF = window.__DEFAULT_THEME__, root = document.documentElement;
  const store = { get(key) { try { return localStorage.getItem('ossledger.' + key); } catch (e) { return null; } }, set(key, v) { try { localStorage.setItem('ossledger.' + key, v); } catch (e) { /* storage unavailable */ } } };
  let V, ICONS;
  function setVariant(name, mode) { V = THEMES[name] || THEMES[DEF]; ICONS = ALLICONS[V.name]; root.dataset.variant = V.name; root.dataset.theme = mode || store.get('mode') || V.theme; }
  const RM = matchMedia('(prefers-reduced-motion: reduce)').matches, qs = new URLSearchParams(location.search);
  setVariant(qs.get('variant') || store.get('variant') || DEF, qs.get('theme'));
  const main = document.getElementById('main'), nav = document.getElementById('nav'), side = document.querySelector('.side');

  /* ---- theme switch and the way back to the other designs ---- */
  const ctl = document.createElement('div'); ctl.className = 'fx-ctl';
  ctl.innerHTML = `<button id="fx-theme" type="button" aria-label="Switch between dark and light"></button><a class="btn" href="#/settings">Themes</a>`;
  side.querySelector('.brand').after(ctl);
  const tbtn = ctl.querySelector('#fx-theme');
  const paintTheme = () => { tbtn.innerHTML = (root.dataset.theme === 'dark' ? ICONS.sun : ICONS.moon) + `<span>${root.dataset.theme === 'dark' ? 'Light' : 'Dark'}</span>`; };
  const rerender = () => dispatchEvent(new HashChangeEvent('hashchange'));
  tbtn.addEventListener('click', () => { root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark'; store.set('mode', root.dataset.theme); paintTheme(); kick(); if (location.hash.startsWith('#/settings')) rerender(); }); paintTheme();
  let onTheme = () => {};
  document.addEventListener('click', (e) => { const t = e.target.closest && e.target.closest('[data-theme-pick],[data-mode-pick]'); if (!t) return;
    if (t.dataset.themePick) { store.set('variant', t.dataset.themePick); setVariant(t.dataset.themePick); onTheme(); } else { store.set('mode', t.dataset.modePick); root.dataset.theme = t.dataset.modePick; }
    paintTheme(); kick(); rerender(); });

  /* ---- icons on the navigation (Keyline Icons, MIT) ---- */
  const NAVICON = { overview: 'layout-dashboard', prs: 'git-pull-request', work: 'compass', pods: 'users', stats: 'chart-column', lessons: 'lightbulb', alerts: 'bell', settings: 'settings' };
  const decorNav = () => nav.querySelectorAll('a').forEach((a) => { if (!a.querySelector('svg')) { const k = (a.getAttribute('href') || '').split('/')[1]; if (ICONS[NAVICON[k]]) a.insertAdjacentHTML('afterbegin', ICONS[NAVICON[k]]); } });
  new MutationObserver(decorNav).observe(nav, { childList: true }); decorNav();

  /* ---- page-enter choreography, number count-up, optional heading scramble ---- */
  const fmt = (v, dec) => v.toLocaleString('en-GB', { minimumFractionDigits: dec, maximumFractionDigits: dec });
  function countUp() {
    main.querySelectorAll('.t-v').forEach((el) => { const m = el.textContent.match(/^([\d,]+(?:\.\d+)?)(.*)$/); if (!m) return; const end = parseFloat(m[1].replace(/,/g, '')), dec = (m[1].split('.')[1] || '').length, t0 = performance.now(), dur = 700;
      (function step(now) { if (!el.isConnected) return; const k = Math.min(1, (now - t0) / dur), e = 1 - Math.pow(1 - k, 3); el.textContent = fmt(end * e, dec) + m[2]; if (k < 1) requestAnimationFrame(step); else el.textContent = m[1] + m[2]; })(t0); });
  }
  function scramble(el) { const txt = el.textContent, G = '<>/\\[]{}=+*#_01', t0 = performance.now(), dur = 380;
    (function step(now) { if (!el.isConnected) return; const k = Math.min(1, (now - t0) / dur), cut = Math.floor(txt.length * k); el.textContent = txt.slice(0, cut) + [...txt.slice(cut)].map((c) => c === ' ' ? ' ' : G[Math.floor(Math.random() * G.length)]).join(''); if (k < 1) requestAnimationFrame(step); else el.textContent = txt; })(t0); }
  let enterT;
  function enter() { if (RM) return; main.classList.remove('enter'); void main.offsetWidth; [...main.children].forEach((c, i) => c.style.setProperty('--i', i)); main.querySelectorAll('.tile').forEach((c, i) => c.style.setProperty('--j', i));
    main.classList.add('enter'); clearTimeout(enterT); enterT = setTimeout(() => main.classList.remove('enter'), 1300); countUp(); const h = main.querySelector('h1'); if (V.scramble && h && !h.children.length) scramble(h); }
  addEventListener('hashchange', () => requestAnimationFrame(enter)); requestAnimationFrame(enter);

  /* ---- sliding markers: one marker glides from the last tab (or menu item) to the current one ---- */
  const mem = {};
  function slide(box, slot, group) { const cur = box.querySelector('[aria-current]'); if (!cur || box.querySelector(':scope > .fx-ind')) return;
    const ind = document.createElement('i'); ind.className = 'fx-ind'; ind.setAttribute('aria-hidden', 'true'); box.appendChild(ind);
    const to = { x: cur.offsetLeft, y: cur.offsetTop, w: cur.offsetWidth, h: cur.offsetHeight, g: group }, from = mem[slot] && mem[slot].g === group ? mem[slot] : to;
    const put = (p) => { ind.style.setProperty('--ix', p.x + 'px'); ind.style.setProperty('--iy', p.y + 'px'); ind.style.setProperty('--iw', p.w + 'px'); ind.style.setProperty('--ih', p.h + 'px'); };
    put(from); if ((from.x !== to.x || from.y !== to.y) && !RM) { void ind.offsetWidth; ind.classList.add('go'); } put(to); mem[slot] = to; }
  const slideNav = () => slide(nav, 'nav', 'nav');
  new MutationObserver(slideNav).observe(nav, { childList: true }); slideNav();

  /* ---- charts fill when they scroll into view, one column after another ---- */
  let lastHash = null;
  const io = RM || !('IntersectionObserver' in window) ? null : new IntersectionObserver((es) => es.forEach((x) => { if (x.isIntersecting) { x.target.classList.remove('fx-wait'); x.target.classList.add('fx-go'); io.unobserve(x.target); } }), { root: main, threshold: .15 });
  function charts() { const fresh = location.hash !== lastHash; lastHash = location.hash; if (!io || !fresh) return;
    main.querySelectorAll('.chart,.stackbar,.heat,.spark,td > .bar').forEach((el) => { [...el.children].forEach((c, n) => c.style.setProperty('--k', n)); el.classList.add('fx-wait'); io.observe(el); }); }
  function afterRender() { const tabs = main.querySelector('.tabs'); if (tabs) slide(tabs, 'tabs', (location.hash.split('/')[1] || '')); charts(); }
  new MutationObserver(afterRender).observe(main, { childList: true }); afterRender();

  /* ---- loading: a bar across the top on every page change, and a real progress state on "Sync now" ---- */
  const loadBar = document.createElement('div'); loadBar.id = 'fx-load'; loadBar.setAttribute('aria-hidden', 'true'); loadBar.innerHTML = '<i></i>'; document.body.appendChild(loadBar);
  const runLoad = () => { if (RM) return; loadBar.classList.remove('run'); void loadBar.offsetWidth; loadBar.classList.add('run'); };
  addEventListener('hashchange', runLoad); runLoad();
  document.addEventListener('click', (e) => { const b = e.target.closest && e.target.closest('.ph button[data-demo]'); if (!b || !/Sync/.test(b.textContent) && !b.classList.contains('busy')) return; e.stopPropagation(); e.preventDefault(); if (b.classList.contains('busy')) return;
    b.classList.add('busy'); b.innerHTML = '<span class="fx-prog"><i></i></span><span class="fx-pt">Syncing 0%</span>'; const bar = b.querySelector('i'), txt = b.querySelector('.fx-pt'), t0 = performance.now(), dur = RM ? 1 : 2200;
    (function step(now) { if (!b.isConnected) return; const k = Math.min(1, (now - t0) / dur), p = Math.round((1 - Math.pow(1 - k, 2)) * 100); bar.style.width = p + '%'; txt.textContent = 'Syncing ' + p + '%';
      if (k < 1) return requestAnimationFrame(step); b.classList.add('done'); b.innerHTML = ICONS.check + '<span class="fx-pt">Synced just now</span>'; setTimeout(() => { if (b.isConnected) { b.classList.remove('busy', 'done'); b.textContent = 'Sync now'; } }, 2600); })(t0); }, true);
  if (!RM) document.addEventListener('pointerdown', (e) => { if (!V.ring || !(e.target.closest && e.target.closest('button,.btn,.tile,#nav a,.tabs a'))) return; const s = document.createElement('span'); s.className = 'fx-ring'; s.style.left = e.clientX + 'px'; s.style.top = e.clientY + 'px'; document.body.appendChild(s); setTimeout(() => s.remove(), 650); });

  /* ---- pointer: light position for cards, tilt for tiles, sparks on buttons ---- */
  let lit = null;
  document.addEventListener('pointermove', (e) => { const c = e.target.closest && e.target.closest('.card,.tile,.side');
    if (lit && lit !== c) { lit.style.removeProperty('--mx'); lit.style.removeProperty('--my'); lit.style.removeProperty('--rx'); lit.style.removeProperty('--ry'); }
    lit = c; if (!c) return; const r = c.getBoundingClientRect(), x = e.clientX - r.left + c.scrollLeft, y = e.clientY - r.top + c.scrollTop; c.style.setProperty('--mx', x + 'px'); c.style.setProperty('--my', y + 'px');
    if (V.tilt && !RM && c.classList.contains('tile')) { c.style.setProperty('--ry', ((x / r.width - .5) * 9).toFixed(2) + 'deg'); c.style.setProperty('--rx', ((.5 - y / r.height) * 9).toFixed(2) + 'deg'); } }, { passive: true });
  if (!RM) document.addEventListener('pointerdown', (e) => { if (!V.spark || !(e.target.closest && e.target.closest('button,.btn,.tile,#nav a,.tabs a'))) return; const s = document.createElement('span'); s.className = 'fx-spark'; s.style.left = e.clientX + 'px'; s.style.top = e.clientY + 'px'; for (let i = 0; i < 8; i++) { const b = document.createElement('i'); b.style.setProperty('--a', i * 45 + 'deg'); s.appendChild(b); } document.body.appendChild(s); setTimeout(() => s.remove(), 600); });

  /* ---- background shader: one canvas, pointer + click + scroll + theme as inputs ---- */
  const cv = document.createElement('canvas'); cv.id = 'fx-bg'; cv.setAttribute('aria-hidden', 'true'); document.body.prepend(cv);
  let kick = () => {};
  const gl = cv.getContext('webgl', { antialias: false, alpha: false, powerPreference: 'low-power' });
  if (!gl) { root.classList.add('no-gl'); return; }
  const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) { console.error('shader: ' + gl.getShaderInfoLog(s)); return null; } return s; };
  const HEAD = 'precision highp float;uniform vec2 uRes;uniform float uTime;uniform vec2 uMouse;uniform vec3 uClick;uniform float uTheme;uniform float uScroll;uniform float uPx;' +
    'float hash(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}float noise(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(hash(i),hash(i+vec2(1.,0.)),f.x),mix(hash(i+vec2(0.,1.)),hash(i+vec2(1.,1.)),f.x),f.y);}' +
    'float fbm(vec2 p){float a=.5,s=0.;for(int i=0;i<4;i++){s+=a*noise(p);p=p*2.03+vec2(17.3,9.1);a*=.5;}return s;}\n';
  const vs = sh(gl.VERTEX_SHADER, 'attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}');
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  const progs = {}; let U = null;
  function useTheme() { let P = progs[V.name]; if (!P) { const fs = sh(gl.FRAGMENT_SHADER, HEAD + V.frag); if (!vs || !fs) return false; const pr = gl.createProgram(); gl.attachShader(pr, vs); gl.attachShader(pr, fs); gl.bindAttribLocation(pr, 0, 'p'); gl.linkProgram(pr);
      const u = {}; ['uRes', 'uTime', 'uMouse', 'uClick', 'uTheme', 'uScroll', 'uPx'].forEach((n) => { u[n] = gl.getUniformLocation(pr, n); }); P = progs[V.name] = { pr, u }; } gl.useProgram(P.pr); U = P.u; return true; }
  if (!useTheme()) { root.classList.add('no-gl'); return; }
  const S = { mx: .5, my: .6, tx: .5, ty: .6, cx: .5, cy: .5, ct: -99, theme: root.dataset.theme === 'light' ? 1 : 0, scroll: 0, px: 1 };
  function size() { const dpr = Math.min(devicePixelRatio || 1, 1.5), sc = V.pixel ? V.scale : dpr * (V.scale || .6); cv.width = Math.max(2, Math.round(innerWidth * sc)); cv.height = Math.max(2, Math.round(innerHeight * sc)); S.px = sc; gl.viewport(0, 0, cv.width, cv.height); }
  addEventListener('resize', () => { size(); kick(); }); size(); onTheme = () => { if (useTheme()) size(); };
  addEventListener('pointermove', (e) => { S.tx = e.clientX / innerWidth; S.ty = 1 - e.clientY / innerHeight; }, { passive: true });
  addEventListener('pointerdown', (e) => { S.cx = e.clientX / innerWidth; S.cy = 1 - e.clientY / innerHeight; S.ct = performance.now() / 1000; }, { passive: true });
  const T0 = performance.now(); let raf = 0, lost = false;
  function frame(now) { raf = 0; if (lost) return; const t = (now - T0) / 1000, target = root.dataset.theme === 'light' ? 1 : 0;
    S.mx += (S.tx - S.mx) * .07; S.my += (S.ty - S.my) * .07; S.theme += (target - S.theme) * (RM ? 1 : .08); S.scroll += (main.scrollTop / 1000 - S.scroll) * .1;
    gl.uniform2f(U.uRes, cv.width, cv.height); gl.uniform1f(U.uTime, RM ? 12 : t); gl.uniform2f(U.uMouse, S.mx, S.my); gl.uniform3f(U.uClick, S.cx, S.cy, RM ? 99 : now / 1000 - S.ct); gl.uniform1f(U.uTheme, S.theme); gl.uniform1f(U.uScroll, S.scroll); gl.uniform1f(U.uPx, S.px);
    gl.drawArrays(gl.TRIANGLES, 0, 3); if (!RM && !document.hidden) raf = requestAnimationFrame(frame); }
  kick = () => { if (!raf) raf = requestAnimationFrame(frame); };
  document.addEventListener('visibilitychange', kick);
  cv.addEventListener('webglcontextlost', (e) => { e.preventDefault(); lost = true; root.classList.add('no-gl'); });
  cv.addEventListener('webglcontextrestored', () => location.reload());
  kick();
})();
