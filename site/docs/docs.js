// Chainmind docs reader (GitBook layout). Pages come from the API (/v1/docs, /v1/docs/:slug):
// pages of hidden updates are listed only while the update is on, so a switched-off update has
// no link, no page and no search hit. Where /v1 is not served (preview), the static copy in
// /docs/content/ is used: pages.json lists public pages only.
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var nav = $('nav'), page = $('page'), toc = $('toc'), pn = $('pn'), side = $('side'), scrim = $('scrim');
  var dlg = $('search'), q = $('q'), results = $('results');
  var pages = [], cache = {}, mode = 'api', sel = 0, spy = null;
  var BASE = '/docs/';
  var esc = function (s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); };
  var slugOf = function () { var s = location.pathname.replace(/^\/docs\/?/, '').replace(/\/$/, ''); return s || (pages[0] && pages[0].slug) || 'introduction'; };
  var json = function (u) { return fetch(u, { headers: { accept: 'application/json' } }).then(function (r) { if (!r.ok) throw new Error(r.status); var ct = r.headers.get('content-type') || ''; if (ct.indexOf('json') < 0) throw new Error('not json'); return r.json(); }); };
  var stripFm = function (raw) { var m = raw.match(/^---\n([\s\S]*?)\n---\n?/); return m ? raw.slice(m[0].length) : raw; };

  // ---------- data: API first, static copy second ----------
  function loadIndex() {
    return json('/v1/docs').then(function (d) { mode = 'api'; return d.pages || []; })
      .catch(function () { return json(BASE + 'content/pages.json').then(function (d) { mode = 'static'; return d.pages; }); });
  }
  function loadPage(slug) {
    if (mode === 'api') return json('/v1/docs/' + encodeURIComponent(slug));
    var i = pages.findIndex(function (p) { return p.slug === slug; });
    if (i < 0) return Promise.reject(new Error('404'));
    var p = pages[i], link = function (x) { return x ? { slug: x.slug, title: x.title } : null; };
    return fetch(BASE + 'content/' + p.file).then(function (r) { if (!r.ok) throw new Error(r.status); return r.text(); })
      .then(function (raw) { return { slug: p.slug, title: p.title, section: p.section, markdown: stripFm(raw), prev: link(pages[i - 1]), next: link(pages[i + 1]) }; });
  }
  function md(slug) { return cache[slug] != null ? Promise.resolve(cache[slug]) : loadPage(slug).then(function (d) { cache[d.slug] = d.markdown; return d.markdown; }); }

  // ---------- sidebar ----------
  function renderNav() {
    var html = '', section = null, cur = slugOf();
    pages.forEach(function (p) {
      if (p.section !== section) { section = p.section; html += '<h5>' + esc(section) + '</h5>'; }
      html += '<a href="' + BASE + p.slug + '" data-slug="' + p.slug + '"' + (p.slug === cur ? ' class="on" aria-current="page"' : '') + '>' + esc(p.title) + '</a>';
    });
    nav.innerHTML = html;
  }

  // ---------- page ----------
  function render(d, push, hash) {
    cache[d.slug] = d.markdown;
    var html = window.marked.parse(d.markdown)
      .replace(/href="(?!https?:|\/|#|mailto:)([^"]+)"/g, 'href="' + BASE + '$1"')
      .replace(/<table>/g, '<div class="tbl"><table>').replace(/<\/table>/g, '</table></div>')
      .replace(/<a href="https?:/g, '<a target="_blank" rel="noopener" href="https:');
    page.className = 'page' + (d.slug === 'faq' ? ' faq' : '');
    page.innerHTML = '<p class="crumb">' + esc(d.section || '') + '</p>' + html;
    void page.offsetWidth; page.classList.add('in');
    pn.innerHTML = (d.prev ? '<a href="' + BASE + d.prev.slug + '" data-slug="' + d.prev.slug + '"><small>Previous</small><span><svg><use href="#i-back"/></svg>' + esc(d.prev.title) + '</span></a>' : '') +
      (d.next ? '<a class="next" href="' + BASE + d.next.slug + '" data-slug="' + d.next.slug + '"><small>Next</small><span>' + esc(d.next.title) + '<svg><use href="#i-arrow"/></svg></span></a>' : '');
    var hs = page.querySelectorAll('h2, h3'), t = '';
    hs.forEach(function (h, i) {
      h.id = h.textContent.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || ('s' + i);
      h.insertAdjacentHTML('beforeend', '<a class="anchor" href="#' + h.id + '" aria-label="Link to this section">#</a>');
      if (h.tagName === 'H2') t += '<a href="#' + h.id + '" data-h="' + h.id + '">' + esc(h.firstChild.textContent) + '</a>';
    });
    toc.innerHTML = t ? '<b><svg width="12" height="12"><use href="#i-page"/></svg>On this page</b>' + t + '<a class="back" href="#top-of-page"><svg><use href="#i-back"/></svg>Back to top</a>' : '';
    document.title = d.title + ' · Chainmind docs';
    if (push) history.pushState({}, '', BASE + d.slug);
    renderNav(); closeSide();
    if (hash && document.getElementById(hash.slice(1))) document.getElementById(hash.slice(1)).scrollIntoView();
    else window.scrollTo(0, 0);
    watchToc();
  }
  function show(slug, push, hash) {
    loadPage(slug).then(function (d) { render(d, push, hash); }).catch(function () {
      page.className = 'page in';
      page.innerHTML = '<p class="crumb">Docs</p><h1>Page not found</h1><p>This page does not exist. <a href="' + BASE + '">Back to the docs</a></p>';
      toc.innerHTML = ''; pn.innerHTML = ''; renderNav();
    });
  }

  // TOC scroll spy
  function watchToc() {
    if (spy) spy.disconnect();
    var links = toc.querySelectorAll('a[data-h]'); if (!links.length || !('IntersectionObserver' in window)) return;
    var vis = {};
    spy = new IntersectionObserver(function (es) {
      es.forEach(function (e) { vis[e.target.id] = e.isIntersecting; });
      var hs = page.querySelectorAll('h2'), cur = hs[0] && hs[0].id;
      hs.forEach(function (h) { if (h.getBoundingClientRect().top < 140) cur = h.id; });
      links.forEach(function (a) { a.classList.toggle('on', a.dataset.h === cur); });
    }, { rootMargin: '-56px 0px -60% 0px', threshold: [0, 1] });
    page.querySelectorAll('h2').forEach(function (h) { spy.observe(h); });
    links[0].classList.add('on');
  }

  // ---------- mobile drawer ----------
  function openSide() { side.classList.add('open'); scrim.classList.add('on'); $('menu').setAttribute('aria-expanded', 'true'); }
  function closeSide() { side.classList.remove('open'); scrim.classList.remove('on'); $('menu').setAttribute('aria-expanded', 'false'); }
  $('menu').addEventListener('click', function () { side.classList.contains('open') ? closeSide() : openSide(); });
  scrim.addEventListener('click', closeSide);

  // ---------- search (titles + full text) ----------
  var loadedAll = false;
  function loadAll() { if (loadedAll) return; loadedAll = true; pages.forEach(function (p) { md(p.slug).then(function () { if (!dlg.hidden) runSearch(); }).catch(function () {}); }); }
  function openSearch() { loadAll(); dlg.hidden = false; q.value = ''; runSearch(); setTimeout(function () { q.focus(); }, 10); closeSide(); }
  function closeSearch() { dlg.hidden = true; }
  function hl(s, w) { var t = esc(s); if (!w) return t; return t.replace(new RegExp('(' + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'ig'), '<mark>$1</mark>'); }
  function plain(m) { return m.replace(/^#+\s.*$/gm, '').replace(/^\s*(?:[-*]|\d+\.)\s+/gm, '').replace(/\]\([^)]*\)/g, '').replace(/^\s*\|?\s*-{3}.*$/gm, '').replace(/[*_`>|#\[]/g, ' ').replace(/\s+([,.:;])/g, '$1').replace(/\s+/g, ' ').trim(); }
  function runSearch() {
    var w = q.value.trim().toLowerCase(), out = [];
    pages.forEach(function (p) {
      var txt = cache[p.slug] != null ? plain(cache[p.slug]) : '';
      if (!w) { out.push({ p: p, snip: txt.slice(0, 96), score: 0 }); return; }
      var inT = p.title.toLowerCase().indexOf(w), inB = txt.toLowerCase().indexOf(w);
      if (inT < 0 && inB < 0) return;
      var snip = inB >= 0 ? (inB > 30 ? '...' : '') + txt.slice(Math.max(0, inB - 30), inB + 80) : txt.slice(0, 96);
      out.push({ p: p, snip: snip, score: inT >= 0 ? 2 : 1 });
    });
    out.sort(function (a, b) { return b.score - a.score; });
    sel = 0;
    results.innerHTML = out.length ? out.map(function (r, i) {
      return '<li role="option"' + (i === 0 ? ' class="on"' : '') + '><a href="' + BASE + r.p.slug + '" data-slug="' + r.p.slug + '"><svg><use href="#i-page"/></svg><span><span class="sec">' + esc(r.p.section) + '</span><b>' + hl(r.p.title, w) + '</b>' + (r.snip ? '<small>' + hl(r.snip, w) + '</small>' : '') + '</span></a></li>';
    }).join('') : '<li class="empty">Nothing found for "' + esc(q.value) + '".</li>';
  }
  function move(d) { var li = results.querySelectorAll('li[role=option]'); if (!li.length) return; li[sel].classList.remove('on'); sel = (sel + d + li.length) % li.length; li[sel].classList.add('on'); li[sel].scrollIntoView({ block: 'nearest' }); }
  q.addEventListener('input', runSearch);
  q.addEventListener('keydown', function (e) {
    if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
    else if (e.key === 'Enter') { var a = results.querySelector('li.on a'); if (a) { e.preventDefault(); closeSearch(); show(a.dataset.slug, true); } }
  });
  $('search-open').addEventListener('click', openSearch);
  $('search-open-2').addEventListener('click', openSearch);
  dlg.addEventListener('mousedown', function (e) { if (e.target === dlg) closeSearch(); });
  document.addEventListener('keydown', function (e) {
    if ((e.key === 'k' || e.key === 'K') && (e.metaKey || e.ctrlKey)) { e.preventDefault(); dlg.hidden ? openSearch() : closeSearch(); }
    else if (e.key === '/' && dlg.hidden && !/input|textarea/i.test(document.activeElement.tagName)) { e.preventDefault(); openSearch(); }
    else if (e.key === 'Escape') { if (!dlg.hidden) closeSearch(); else closeSide(); }
  });
  if (/Mac|iPhone|iPad/.test(navigator.platform)) document.querySelectorAll('.search-btn kbd').forEach(function (k) { k.textContent = '⌘K'; });

  // ---------- links ----------
  document.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('a');
    if (!a || e.metaKey || e.ctrlKey || e.shiftKey || a.target === '_blank') return;
    var href = a.getAttribute('href') || '';
    if (href === '#top-of-page') { e.preventDefault(); window.scrollTo({ top: 0, behavior: 'smooth' }); return; }
    if (href.charAt(0) === '#') return;
    if (href.indexOf(BASE) !== 0) return;
    e.preventDefault(); closeSearch();
    var rest = href.slice(BASE.length), h = rest.indexOf('#');
    show((h >= 0 ? rest.slice(0, h) : rest) || (pages[0] && pages[0].slug), true, h >= 0 ? rest.slice(h) : '');
  });
  window.addEventListener('popstate', function () { show(slugOf(), false, location.hash); });

  loadIndex().then(function (list) {
    pages = list; renderNav(); show(slugOf(), false, location.hash);
  }).catch(function () { page.innerHTML = '<p>Docs are not available right now. Try again in a minute.</p>'; });
})();

/* Buy $CHAINMIND: the button shows only once the CA is live (/v1/platform token.buyUrl, set by deploy/launch.sh go). */
(function () {
  fetch('/v1/platform', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (p) {
    var u = p && p.token && p.token.buyUrl;
    if (!u) return;
    document.querySelectorAll('[data-buy]').forEach(function (a) { a.href = u; a.hidden = false; });
  }).catch(function () {});
})();
