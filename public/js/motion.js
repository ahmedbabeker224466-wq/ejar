// Home page motion: reveal on scroll and the stacked reminder notifications on
// the story photos. Does nothing when the visitor prefers reduced motion; the
// page then shows everything at once (and the last notification of each stack).
(function () {
  if (!('IntersectionObserver' in window)) return;
  if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  document.documentElement.classList.add('has-motion');

  var targets = document.querySelectorAll('.mk-sec .mk-head, .mk-units > li, .mk-tile');
  var units = 0;
  for (var i = 0; i < targets.length; i++) {
    var el = targets[i];
    el.classList.add('mk-reveal');
    if (el.matches('.mk-units > li')) el.style.setProperty('--d', (units++ % 3) * 120 + 'ms');
    else if (el.hasAttribute('data-d')) el.style.setProperty('--d', el.getAttribute('data-d') + 'ms');
  }
  var io = new IntersectionObserver(function (entries) {
    entries.forEach(function (e) {
      if (!e.isIntersecting) return;
      e.target.classList.add('is-in');
      io.unobserve(e.target);
      var stack = e.target.querySelector('[data-notes]');
      if (stack) startStack(stack, parseInt(getComputedStyle(e.target).getPropertyValue('--d'), 10) || 0);
    });
  }, { threshold: 0.18, rootMargin: '0px 0px -8% 0px' });
  for (var j = 0; j < targets.length; j++) io.observe(targets[j]);

  // One notification arrives after another; older ones sink behind. The stack
  // replays while the photo is on screen.
  function startStack(stack, delay) {
    var notes = stack.querySelectorAll('.mk-note');
    var step = -1;
    var visible = true;
    new IntersectionObserver(function (es) { visible = es[0].isIntersecting; }).observe(stack);
    function show() {
      if (!visible || document.hidden) return setTimeout(show, 800);
      step += 1;
      if (step >= notes.length) {
        for (var k = 0; k < notes.length; k++) notes[k].className = 'mk-note';
        step = -1;
        return setTimeout(show, 700);
      }
      for (var n = 0; n < notes.length; n++) {
        var age = step - n;
        notes[n].className = 'mk-note' + (age === 0 ? ' is-on' : age === 1 ? ' is-back' : age === 2 ? ' is-back2' : '');
      }
      setTimeout(show, step === notes.length - 1 ? 4200 : 2200);
    }
    setTimeout(show, 900 + delay);
  }
})();
