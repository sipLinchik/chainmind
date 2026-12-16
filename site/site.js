// X button: the project X link comes from the API (PROJECT_X_URL), so it changes without a redeploy.
(function () {
  var b = document.getElementById('xbtn');
  if (!b) return;
  fetch('/v1/platform').then(function (r) { return r.json(); }).then(function (p) {
    if (p && p.xUrl) { b.href = p.xUrl; b.removeAttribute('aria-disabled'); b.classList.remove('off'); } else { b.title = 'X account coming soon'; }
  }).catch(function () {});
})();
