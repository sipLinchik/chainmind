/* Chainmind landing v1: static glass backdrops that follow the mouse, reveals, tabs, live mocks. No dependencies. */
(() => {
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];

  /* ---------- static glass backdrops (GPT recolour of the template background) that follow the mouse ----------
     The image drifts a few px (parallax) and a soft light follows the cursor. Only the backdrop moves:
     the dashboard screenshot never gets a transform, so its text stays crisp. */
  function backdrop(host, opts = {}) {
    const img = $('.bgimg', host), sheen = $('.sheen', host);
    if (!img || reduce || !matchMedia('(hover: hover)').matches) return;
    const amp = opts.amp ?? 18;
    let tx = 0, ty = 0, cx = 0, cy = 0, lx = 0.6, ly = 0.4, clx = 0.6, cly = 0.4, on = 0, con = 0, raf = 0;
    const step = () => {
      cx += (tx - cx) * 0.05; cy += (ty - cy) * 0.05; clx += (lx - clx) * 0.08; cly += (ly - cly) * 0.08; con += (on - con) * 0.06;
      img.style.transform = `translate3d(${cx.toFixed(2)}px, ${cy.toFixed(2)}px, 0) scale(1.06)`;
      if (sheen) { sheen.style.setProperty('--x', `${(clx * 100).toFixed(2)}%`); sheen.style.setProperty('--y', `${(cly * 100).toFixed(2)}%`); sheen.style.opacity = con.toFixed(3); }
      raf = (Math.abs(tx - cx) + Math.abs(ty - cy) + Math.abs(lx - clx) + Math.abs(ly - cly) + Math.abs(on - con) > 0.002) ? requestAnimationFrame(step) : 0;
    };
    const kick = () => { if (!raf) raf = requestAnimationFrame(step); };
    host.addEventListener('pointermove', e => {
      const rc = host.getBoundingClientRect(); const px = (e.clientX - rc.left) / rc.width, py = (e.clientY - rc.top) / rc.height;
      tx = (0.5 - px) * amp; ty = (0.5 - py) * amp * 0.6; lx = px; ly = py; on = 1; kick();
    }, { passive: true });
    host.addEventListener('pointerleave', () => { tx = 0; ty = 0; on = 0; kick(); });
    img.style.transform = 'scale(1.06)';
  }
  backdrop($('#stage'));
  backdrop($('#cta'), { amp: 12 });

  /* ---------- reveal: blur + rise, headings word by word ---------- */
  $$('[data-words]').forEach(el => {
    let i = 0;
    const wrap = node => {
      [...node.childNodes].forEach(n => {
        if (n.nodeType === 3) {
          const frag = document.createDocumentFragment();
          n.textContent.split(/(\s+)/).forEach(part => {
            if (!part) return;
            if (/^\s+$/.test(part)) { frag.append(part); return; }
            const s = document.createElement('span'); s.className = 'w'; s.textContent = part; s.style.transitionDelay = `${(i++ * 0.04).toFixed(2)}s`; frag.append(s);
          });
          n.replaceWith(frag);
        } else if (n.nodeType === 1) wrap(n);
      });
    };
    wrap(el);
  });
  const io = new IntersectionObserver(es => es.forEach(e => { if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); } }), { rootMargin: '0px 0px -8% 0px', threshold: 0.08 });
  $$('.rv, [data-words], .split').forEach(el => io.observe(el));

  /* ---------- pause CSS loops (pulses, blinks, orbit) in sections that are off screen ---------- */
  const pauseObs = new IntersectionObserver(es => es.forEach(e => e.target.classList.toggle('paused', !e.isIntersecting)), { rootMargin: '200px 0px' });
  $$('main > section, footer').forEach(s => pauseObs.observe(s));

  /* ---------- nav: solid on scroll, active section, mobile menu ---------- */
  const nav = $('#nav');
  const onScroll = () => nav.classList.toggle('solid', scrollY > 8);
  addEventListener('scroll', onScroll, { passive: true }); onScroll();
  new IntersectionObserver(([e]) => nav.classList.toggle('dark-under', e.isIntersecting), { rootMargin: '0px 0px -92% 0px' }).observe($('#verify'));
  const links = $$('.links a');
  const secs = links.map(a => $(a.getAttribute('href')));
  const secObs = new IntersectionObserver(es => es.forEach(e => {
    if (e.isIntersecting) links.forEach(a => a.classList.toggle('on', a.getAttribute('href') === '#' + e.target.id));
  }), { rootMargin: '-45% 0px -50% 0px' });
  secs.forEach(s => s && secObs.observe(s));
  const burger = $('#burger'), mnav = $('#mnav');
  burger.addEventListener('click', () => { const o = mnav.classList.toggle('open'); burger.setAttribute('aria-expanded', o); nav.classList.add('solid'); });
  $$('a', mnav).forEach(a => a.addEventListener('click', () => { mnav.classList.remove('open'); burger.setAttribute('aria-expanded', 'false'); }));

  /* ---------- capabilities: sticky nav follows the cards ---------- */
  const capLinks = $$('.caps-nav a');
  const capObs = new IntersectionObserver(es => es.forEach(e => {
    if (e.isIntersecting) capLinks.forEach(a => a.classList.toggle('on', a.getAttribute('href') === '#' + e.target.id));
  }), { rootMargin: '-40% 0px -55% 0px' });
  $$('.cap').forEach(c => capObs.observe(c));

  /* ---------- decision log: live stream while visible ---------- */
  const dots = $('#dots'), log = $('#log');
  const cells = [];
  for (let i = 0; i < 144; i++) { const d = document.createElement('i'); const r = Math.random(); d.className = r < .14 ? 'b' : r < .22 ? 's' : r < .55 ? 'k' : ''; dots.append(d); cells.push(d); }
  const feed = [
    ['buy', 'WIF', 'top 10 hold 24%, insiders 6%: entry'],
    ['skip', 'BOME', 'top 10 hold 46%, over the 30% limit'],
    ['sell', 'POPCAT', 'take profit 2x hit'],
    ['skip', 'MOODENG', 'volume under the rule minimum'],
    ['buy', 'BONK', 'inside rules, insiders 8%'],
    ['sell', 'MEW', 'stop loss 30%'],
    ['skip', 'PNUT', 'dev wallet sold in the last hour'],
    ['buy', 'JUP', 'liquidity and holders inside rules: entry'],
  ];
  let fi = 0, logTimer = 0;
  const push = () => {
    const [a, s, w] = feed[fi++ % feed.length];
    const li = document.createElement('li');
    li.innerHTML = `<span class="act ${a}">${a}</span><span class="sym"><img src="assets/tok/${s.toLowerCase()}.webp" width="18" height="18" alt="">${s}</span><span class="why">${w}</span><span class="ago">now</span>`;
    log.prepend(li);
    $$('li', log).forEach((x, i) => { const ago = x.querySelector('.ago'); if (i > 0) ago.textContent = `${i * 7 + 2}s ago`; });
    while (log.children.length > 4) log.lastChild.remove();
    const c = cells[(Math.random() * cells.length) | 0]; c.className = a === 'buy' ? 'b' : a === 'sell' ? 's' : 'k';
  };
  for (let i = 0; i < 4; i++) push();
  if (!reduce) new IntersectionObserver(([e]) => { clearInterval(logTimer); if (e.isIntersecting) logTimer = setInterval(push, 2200); }).observe(log);

  /* ---------- economics chart: hairline bars under a soft curve, coloured by fee share ---------- */
  const csvg = $('#chart-svg');
  if (csvg) {
    const N = 260, W = 1000, H = 300, ns = 'http://www.w3.org/2000/svg';
    csvg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    const yAt = x => H * (0.30 + 0.16 * Math.sin(x * Math.PI * 1.15 + 0.35) + 0.07 * Math.sin(x * Math.PI * 3.3 + 1.2));
    const grads = [['ga', '#8526E9'], ['gb', '#B58CF5'], ['gc', '#0F0A18']];
    let s = '<defs>' + grads.map(([id, c]) => `<linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${c}" stop-opacity=".85"/><stop offset="1" stop-color="${c}" stop-opacity=".08"/></linearGradient>`).join('') + '</defs>';
    for (let i = 0; i < N; i++) {
      const x = (i + 0.5) / N, top = yAt(x), g = x < 0.5 ? 'ga' : x < 0.9 ? 'gb' : 'gc';
      s += `<rect class="bar" x="${(x * W - 0.6).toFixed(1)}" y="${top.toFixed(1)}" width="1.2" height="${(H - top).toFixed(1)}" fill="url(#${g})" style="transition-delay:${400 + i * 3}ms"/>`;
    }
    s += `<line class="sep" x1="500" y1="0" x2="500" y2="${H}"/><line class="sep" x1="900" y1="0" x2="900" y2="${H}"/>`;
    let d = ''; for (let i = 0; i <= 100; i++) { const x = i / 100; d += `${i ? 'L' : 'M'}${(x * W).toFixed(1)} ${yAt(x).toFixed(1)}`; }
    s += `<path class="curve" d="${d}"/>`;
    csvg.innerHTML = s;
  }

  /* ---------- count-up numbers in stats ---------- */
  $$('.stats .v').forEach(el => {
    const m = el.firstChild && /^([\d.]+)(.*)$/.exec(el.firstChild.textContent);
    if (!m || reduce) return;
    const target = parseFloat(m[1]), dec = (m[1].split('.')[1] || '').length, tail = m[2];
    const node = el.firstChild; node.textContent = (0).toFixed(dec) + tail;
    const run = () => { const t0 = performance.now(); const f = now => { const p = Math.min(1, (now - t0) / 1400); const e = 1 - Math.pow(1 - p, 4); node.textContent = (target * e).toFixed(dec) + tail; if (p < 1) requestAnimationFrame(f); }; requestAnimationFrame(f); };
    new IntersectionObserver(([e], o) => { if (e.isIntersecting) { run(); o.disconnect(); } }, { threshold: 0.6 }).observe(el);
  });

  /* ---------- chat: the strategy is sent, Chainmind types, rules appear one by one ---------- */
  const chat = $('#chat');
  if (chat && !reduce) {
    const parts = [...chat.children];
    const rules = $$('.rules li', chat);
    const typing = document.createElement('div'); typing.className = 'typing-b'; typing.hidden = true;
    typing.innerHTML = '<span class="typing"><i></i><i></i><i></i></span>';
    chat.insertBefore(typing, parts[2]);
    const placeTyping = () => { typing.style.top = parts[2].offsetTop + 'px'; };
    const reset = () => { chat.classList.add('seq'); parts.forEach(p => p.classList.add('hid')); rules.forEach(r => r.classList.add('hid')); typing.hidden = true; };
    const later = (ms, fn) => setTimeout(fn, ms);
    let playing = false;
    const play = () => {
      if (playing) return; playing = true; reset();
      later(250, () => parts[0].classList.remove('hid'));
      later(900, () => { parts[1].classList.remove('hid'); placeTyping(); typing.hidden = false; });
      later(2300, () => { typing.hidden = true; parts[2].classList.remove('hid'); rules.forEach((r, i) => later(250 + i * 280, () => r.classList.remove('hid'))); });
      later(2300 + 250 + rules.length * 280 + 200, () => { parts[3].classList.remove('hid'); playing = false; });
    };
    reset();
    new IntersectionObserver(([e]) => { if (e.isIntersecting) play(); }, { threshold: 0.45 }).observe(chat);
  }

  /* ---------- fee flow: wires drawn from real node positions ---------- */
  const flow = $('#flow');
  const wires = () => {
    const svg = $('.wires', flow), fr = flow.getBoundingClientRect();
    if (!fr.width) return;
    svg.setAttribute('viewBox', `0 0 ${fr.width} ${fr.height}`);
    const box = n => { const r = n.getBoundingClientRect(); return { l: r.left - fr.left, r: r.right - fr.left, y: r.top - fr.top + r.height / 2, t: r.top - fr.top, b: r.bottom - fr.top, cx: r.left - fr.left + r.width / 2 }; };
    const src = box($('[data-n=src]', flow)), hub = box($('[data-n=hub]', flow));
    const seg = (a, b) => {
      if (b.l < a.r) { const my = (a.b + b.t) / 2; return `M${a.cx} ${a.b} C${a.cx} ${my} ${b.cx} ${my} ${b.cx} ${b.t}`; }
      const mx = (a.r + b.l) / 2; return `M${a.r} ${a.y} C${mx} ${a.y} ${mx} ${b.y} ${b.l} ${b.y}`;
    };
    const ds = [seg(src, hub), ...$$('[data-n=out]', flow).map(n => seg(hub, box(n)))];
    svg.innerHTML = ds.map((d, i) => `<path class="wire" d="${d}"/><path class="pulse" d="${d}" style="animation-delay:${(i * 0.35).toFixed(2)}s"/>`).join('');
  };
  wires(); new ResizeObserver(wires).observe(flow);

  /* ---------- who it's for: tabs with tick ruler, auto-advance ---------- */
  const tabs = $$('#tabs .tab'), panes = tabs.map(t => $('#' + t.getAttribute('aria-controls')));
  const tickOn = $('#tickon'), tickBar = $('#tickbar');
  let cur = 0, timer = 0, startT = 0, paused = false; const DUR = 7000;
  const placeTick = () => { const t = tabs[cur]; const rc = t.getBoundingClientRect(), pr = t.parentElement.getBoundingClientRect(); tickOn.style.left = `${rc.left - pr.left + rc.width / 2}px`; tickBar.style.left = `${rc.left - pr.left}px`; tickBar.dataset.w = rc.width; };
  const show = i => {
    cur = i;
    tabs.forEach((t, j) => { t.classList.toggle('on', j === i); t.setAttribute('aria-selected', j === i); });
    panes.forEach((p, j) => { p.hidden = j !== i; p.classList.toggle('pane-in', j === i); });
    placeTick(); startT = performance.now();
  };
  tabs.forEach((t, i) => t.addEventListener('click', () => show(i)));
  $('#tabs').addEventListener('keydown', e => { if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { const n = (cur + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length; show(n); tabs[n].focus(); } });
  const usesSec = $('#for-you');
  usesSec.addEventListener('pointerenter', () => { paused = true; }); usesSec.addEventListener('pointerleave', () => { paused = false; startT = performance.now() - (parseFloat(tickBar.dataset.p) || 0) * DUR; });
  let usesVisible = false;
  new IntersectionObserver(([e]) => { usesVisible = e.isIntersecting; if (usesVisible) { startT = performance.now(); loop(); } }, { threshold: 0.3 }).observe(usesSec);
  function loop() {
    if (!usesVisible || reduce) return;
    if (!paused) {
      const p = Math.min(1, (performance.now() - startT) / DUR); tickBar.dataset.p = p;
      tickBar.style.width = `${p * (+tickBar.dataset.w || 0)}px`;
      if (p >= 1) show((cur + 1) % tabs.length);
    }
    timer = requestAnimationFrame(loop);
  }
  addEventListener('resize', placeTick); placeTick();

  /* ---------- how it works: typing prompt ---------- */
  const typed = $('#typed');
  const phrases = ['Snipe new pump.fun coins where bundle is under 20%', 'Buy coins called by accounts older than a year', 'Skip if wallets linked to the caller already bought'];
  if (reduce) typed.textContent = phrases[0];
  else {
    let pi = 0, ci = 0, del = false, tt = 0;
    const tick = () => {
      const s = phrases[pi];
      ci += del ? -1 : 1; typed.textContent = s.slice(0, ci);
      let d = del ? 18 : 42;
      if (!del && ci === s.length) { del = true; d = 1800; }
      else if (del && ci === 0) { del = false; pi = (pi + 1) % phrases.length; d = 400; }
      tt = setTimeout(tick, d);
    };
    new IntersectionObserver(([e]) => { clearTimeout(tt); if (e.isIntersecting) tick(); }).observe(typed);
  }

  /* ---------- faq accordion ---------- */
  $$('.qa button').forEach(b => b.addEventListener('click', () => {
    const qa = b.parentElement, open = !qa.classList.contains('open');
    $$('.qa').forEach(x => { x.classList.remove('open'); $('button', x).setAttribute('aria-expanded', 'false'); });
    if (open) { qa.classList.add('open'); b.setAttribute('aria-expanded', 'true'); }
  }));

  /* ---------- copy curl ---------- */
  $('#copy').addEventListener('click', async e => {
    const lbl = $('span', e.currentTarget);
    try { await navigator.clipboard.writeText($('#curl').textContent); lbl.textContent = 'Copied'; } catch { lbl.textContent = 'Select it'; }
    setTimeout(() => { lbl.textContent = 'Copy'; }, 1600);
  });
})();

/* Running lights along the grid guide lines (Accrue "Animated Line": 1px track, 56px gradient streak, 260 px/s, linear;
   left rail runs down, right rail runs up). Chainmind: brand gradient, 1-3 at a time, a new one every few seconds,
   only on lines that are on screen. transform-only (compositor), off for prefers-reduced-motion. */
(() => {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches || !Element.prototype.animate) return;
  const SPEED = 260, LEN = 56, MAX = 3;            // px/s and streak length from the template
  const layer = document.createElement('div');
  layer.className = 'rails'; layer.setAttribute('aria-hidden', 'true');
  document.body.appendChild(layer);
  let lines = [], live = 0, timer = 0;

  // collect guide lines in page coordinates: frame rails (the long verticals) + horizontal/vertical section rules
  const collect = () => {
    const sx = scrollX, sy = scrollY, out = [];
    const frames = [...document.querySelectorAll('.frame')];
    if (frames.length) {
      const r = frames[0].getBoundingClientRect();
      const top = frames[0].getBoundingClientRect().top + sy;
      const last = frames[frames.length - 1].getBoundingClientRect();
      const bot = last.bottom + sy;
      out.push({ v: 1, x: Math.round(r.left + sx), a: top, b: bot, dir: 1, rail: 1 });
      out.push({ v: 1, x: Math.round(r.right + sx) - 1, a: top, b: bot, dir: -1, rail: 1 });
    }
    for (const el of document.querySelectorAll('main *')) {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      if (el.classList.contains('rule') && r.width >= 560) { out.push({ v: 0, y: Math.round(r.top + sy), a: r.left + sx, b: r.right + sx }); continue; }
      if (parseFloat(cs.borderTopWidth) >= 1 && cs.borderTopStyle === 'solid' && r.width >= 560)
        out.push({ v: 0, y: Math.round(r.top + sy), a: r.left + sx, b: r.right + sx });
      if (parseFloat(cs.borderBottomWidth) >= 1 && cs.borderBottomStyle === 'solid' && r.width >= 560)
        out.push({ v: 0, y: Math.round(r.bottom + sy) - 1, a: r.left + sx, b: r.right + sx });
      if (parseFloat(cs.borderRightWidth) >= 1 && cs.borderRightStyle === 'solid' && r.height >= 200)
        out.push({ v: 1, x: Math.round(r.right + sx) - 1, a: r.top + sy, b: r.bottom + sy });
    }
    const seen = new Set();
    lines = out.filter(l => { const k = l.v ? `v${l.x}:${Math.round(l.a)}` : `h${l.y}:${Math.round(l.a)}`; if (seen.has(k)) return false; seen.add(k); return true; });
    layer.style.height = document.documentElement.scrollHeight + 'px';
  };

  const fire = () => {
    const vt = scrollY, vb = vt + innerHeight;
    const vis = lines.filter(l => l.v ? (l.a < vb && l.b > vt) : (l.y > vt + 40 && l.y < vb - 40));
    if (!vis.length || live >= MAX || document.hidden) return;
    // the two long rails are picked more often, like the template where they always run
    const rails = vis.filter(l => l.rail), rest = vis.filter(l => !l.rail);
    const l = (rails.length && (Math.random() < .55 || !rest.length)) ? rails[Math.random() * rails.length | 0] : rest[Math.random() * rest.length | 0];
    const c = document.createElement('i');
    let from, to, dist;
    if (l.v) {
      const a = Math.max(l.a, vt) - LEN, b = Math.min(l.b, vb);
      const dir = l.dir || (Math.random() < .5 ? 1 : -1);
      c.className = 'comet v' + (dir < 0 ? ' up' : '');
      dist = b - a;
      from = dir > 0 ? `translate3d(${l.x}px,${a}px,0)` : `translate3d(${l.x}px,${b}px,0)`;
      to = dir > 0 ? `translate3d(${l.x}px,${b}px,0)` : `translate3d(${l.x}px,${a}px,0)`;
    } else {
      const dir = Math.random() < .5 ? 1 : -1, a = l.a - LEN, b = l.b;
      c.className = 'comet h' + (dir < 0 ? ' back' : '');
      dist = b - a;
      from = `translate3d(${dir > 0 ? a : b}px,${l.y}px,0)`;
      to = `translate3d(${dir > 0 ? b : a}px,${l.y}px,0)`;
    }
    layer.appendChild(c); live++;
    const an = c.animate([{ transform: from }, { transform: to }], { duration: dist / SPEED * 1000, easing: 'linear' });
    an.onfinish = an.oncancel = () => { c.remove(); live--; };
  };
  const loop = () => { fire(); timer = setTimeout(loop, 1800 + Math.random() * 2600); };
  let rt = 0;
  addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(collect, 250); });
  addEventListener('load', () => { collect(); setTimeout(collect, 2500); timer = setTimeout(loop, 1200); });
})();

/* Buy $CHAINMIND: the button shows only once the CA is live (/v1/platform token.buyUrl, set by deploy/launch.sh go). */
(function () {
  fetch('/v1/platform', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (p) {
    var u = p && p.token && p.token.buyUrl;
    if (!u) return;
    document.querySelectorAll('[data-buy]').forEach(function (a) { a.href = u; a.hidden = false; });
  }).catch(function () {});
})();
