/* NIJI VOICE — 부트 가드.
 * 모듈이 뜨지 못하면 흰 화면 대신 안내를 띄운다.
 * (인라인 스크립트 대신 파일로 두어 CSP script-src 에서 'unsafe-inline' 을 쓰지 않는다) */
window.__errors = [];
window.addEventListener('error', function (e) {
  window.__errors.push(String((e && (e.message || e.error)) || 'error'));
});
window.addEventListener('unhandledrejection', function (e) {
  window.__errors.push('promise: ' + String((e.reason && e.reason.message) || e.reason));
});
var bootTries = 0;
function purgeAndReload() {
  try {
    if ('caches' in window) caches.keys().then(function (ks) { ks.forEach(function (k) { caches.delete(k); }); });
  } catch (e) {}
  var u = new URL(location.href);
  u.searchParams.set('r', String(Date.now()));
  location.replace(u.toString());
}
(function bootCheck() {
  bootTries++;
  var b = document.getElementById('bootError');
  if (window.__appReady) { if (b) b.hidden = true; try { sessionStorage.removeItem('bootRetried'); } catch (e) {} return; }
  if (bootTries < 5) { setTimeout(bootCheck, 4000); return; }
  var retried = false;
  try { retried = sessionStorage.getItem('bootRetried') === '1'; } catch (e) {}
  if (!retried) {
    try { sessionStorage.setItem('bootRetried', '1'); } catch (e) {}
    purgeAndReload();
    return;
  }
  if (b && b.hidden) {
    b.hidden = false;
    var why = (window.__errors && window.__errors[0]) || '';
    b.innerHTML = '<span>앱을 불러오지 못했어요.' + (why ? '<br><small>' + String(why).slice(0, 120).replace(/[<>]/g, '') + '</small>' : '') + '</span>' +
      '<button type="button" id="bootRetry">다시 시도</button>';
    var r = document.getElementById('bootRetry');
    if (r) r.addEventListener('click', function () { b.hidden = true; bootTries = 0; bootCheck(); purgeAndReload(); });
  }
})();
