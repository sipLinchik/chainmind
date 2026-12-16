// GitBook-style docs reader. Pages come from the API (/v1/docs): pages of hidden updates are listed
// only while the update is on, so a switched-off update has no link, no page and no search hit.
(function () {
  var left = document.getElementById('toc-left'), page = document.getElementById('page'), toc = document.getElementById('toc');
  var q = document.getElementById('q'), side = document.getElementById('side');
  var pages = [], cache = {};
  var slugOf = function () { var s = location.pathname.replace(/^\/docs\/?/, '').replace(/\/$/, ''); return s || (pages[0] && pages[0].slug) || 'introduction'; };
  var esc = function (s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); };

  function renderNav(filter) {
    var html = '', section = null, f = (filter || '').toLowerCase(), cur = slugOf();
    pages.forEach(function (p) {
      if (f && p.title.toLowerCase().indexOf(f) < 0 && (cache[p.slug] || '').toLowerCase().indexOf(f) < 0) return;
      if (p.section !== section) { section = p.section; html += '<h5>' + esc(section) + '</h5>'; }
      html += '<a href="/docs/' + p.slug + '" data-slug="' + p.slug + '"' + (p.slug === cur ? ' class="on"' : '') + '>' + esc(p.title) + '</a>';
    });
    left.innerHTML = html || '<p class="muted">Nothing found.</p>';
  }

  function show(slug, push) {
    fetch('/v1/docs/' + encodeURIComponent(slug)).then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); }).then(function (d) {
      cache[d.slug] = d.markdown;
      // internal links are written as relative slugs: "quick-start" -> /docs/quick-start
      var html = window.marked.parse(d.markdown).replace(/href="(?!https?:|\/|#|mailto:)([^"]+)"/g, 'href="/docs/$1"');
      var pn = '<div class="pn">' + (d.prev ? '<a href="/docs/' + d.prev.slug + '" data-slug="' + d.prev.slug + '"><small>Previous</small>' + esc(d.prev.title) + '</a>' : '<span></span>') +
        (d.next ? '<a class="next" href="/docs/' + d.next.slug + '" data-slug="' + d.next.slug + '"><small>Next</small>' + esc(d.next.title) + '</a>' : '<span></span>') + '</div>';
      page.innerHTML = html + pn;
      var hs = page.querySelectorAll('h2'), t = '';
      hs.forEach(function (h, i) { h.id = h.id || ('s' + i + '-' + h.textContent.toLowerCase().replace(/[^a-z0-9]+/g, '-')); t += '<a href="#' + h.id + '">' + esc(h.textContent) + '</a>'; });
      toc.innerHTML = hs.length ? '<b>On this page</b>' + t : '';
      document.title = d.title + ' · Chainmind docs';
      if (push) history.pushState({}, '', '/docs/' + d.slug);
      renderNav(q.value); side.classList.remove('open'); window.scrollTo(0, 0);
    }).catch(function () {
      page.innerHTML = '<h1>Page not found</h1><p><a href="/docs">Back to the docs</a></p>';
      toc.innerHTML = '';
    });
  }

  document.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('a[href^="/docs/"]');
    if (!a || e.metaKey || e.ctrlKey) return;
    e.preventDefault(); show(a.getAttribute('href').slice(6), true);
  });
  window.addEventListener('popstate', function () { show(slugOf(), false); });
  q.addEventListener('input', function () { renderNav(q.value); });
  document.getElementById('menu').addEventListener('click', function () { side.classList.toggle('open'); });

  fetch('/v1/docs').then(function (r) { return r.json(); }).then(function (d) {
    pages = d.pages || []; renderNav('');
    show(slugOf(), false);
    // page texts for full-text search are loaded the first time the search box is used
    q.addEventListener('focus', function () {
      pages.forEach(function (p) { if (cache[p.slug]) return; fetch('/v1/docs/' + p.slug).then(function (r) { return r.json(); }).then(function (x) { cache[x.slug] = x.markdown; renderNav(q.value); }).catch(function () {}); });
    }, { once: true });
  }).catch(function () { page.innerHTML = '<p class="muted">Docs are not available right now. Try again in a minute.</p>'; });
})();
