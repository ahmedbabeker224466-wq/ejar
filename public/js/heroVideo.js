// Home page hero video: loads only when motion is welcome and data saving is
// off; otherwise the still poster stays. No autoplay attribute, so nothing
// downloads before this script decides.
(function () {
  var video = document.querySelector('[data-hero-video]');
  if (!video) return;
  var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var conn = navigator.connection || {};
  if (reduce || conn.saveData || /(^|-)2g$/.test(conn.effectiveType || '')) return;
  var sources = video.querySelectorAll('source[data-src]');
  for (var i = 0; i < sources.length; i++) sources[i].src = sources[i].getAttribute('data-src');
  video.muted = true;
  video.load();
  video.addEventListener('canplay', function () {
    var p = video.play();
    if (p && p.catch) p.catch(function () {});
  }, { once: true });
  video.addEventListener('playing', function () { video.classList.add('is-playing'); }, { once: true });
})();
