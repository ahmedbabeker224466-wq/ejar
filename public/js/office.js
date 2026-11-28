// Office area: slide-in navigation drawer on small screens.
(function () {
  'use strict';
  document.documentElement.classList.add('js');

  document.addEventListener('DOMContentLoaded', function () {
    var toggle = document.getElementById('office-menu-toggle');
    var nav = document.getElementById('office-nav');
    var backdrop = document.getElementById('office-backdrop');
    if (!toggle || !nav || !backdrop) return;

    function setOpen(open) {
      document.body.classList.toggle('nav-open', open);
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      backdrop.hidden = !open;
      if (open) {
        var first = nav.querySelector('a');
        if (first) first.focus();
      }
    }

    toggle.addEventListener('click', function () {
      setOpen(!document.body.classList.contains('nav-open'));
    });
    var more = document.querySelector('[data-open-menu]');
    if (more) more.addEventListener('click', function () { setOpen(true); });
    backdrop.addEventListener('click', function () {
      setOpen(false);
    });
    // Choosing a link closes the panel at once (also for same-page links), and
    // a page restored from the back/forward cache never comes back with it open.
    nav.addEventListener('click', function (event) {
      if (event.target.closest('a')) setOpen(false);
    });
    window.addEventListener('pageshow', function (event) {
      if (event.persisted) setOpen(false);
    });
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && document.body.classList.contains('nav-open')) {
        setOpen(false);
        toggle.focus();
      }
    });
  });
})();

// A link to an anchor inside a closed <details> opens that <details> first.
(function () {
  function reveal() {
    var id = decodeURIComponent(location.hash.slice(1));
    var el = id && document.getElementById(id);
    if (!el) return;
    var d = el.closest('details');
    while (d) { d.open = true; d = d.parentElement && d.parentElement.closest('details'); }
    el.scrollIntoView({ block: 'start' });
  }
  window.addEventListener('hashchange', reveal);
  document.addEventListener('DOMContentLoaded', reveal);
})();
