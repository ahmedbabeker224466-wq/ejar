// First-run tour of the office panel: a dialog that walks through the main
// sections and highlights each one in the menu. Shown once per browser
// (remembered in localStorage when available) and reopened from the setup card.
(function () {
  'use strict';
  var dialog = document.querySelector('[data-tour]');
  if (!dialog || typeof dialog.showModal !== 'function') return;
  var steps = dialog.querySelectorAll('[data-tour-step]');
  var next = dialog.querySelector('[data-tour-next]');
  var prev = dialog.querySelector('[data-tour-prev]');
  var KEY = 'mi3aad.tour.v1';
  var at = 0;

  function seen() { try { return localStorage.getItem(KEY) === '1'; } catch (e) { return false; } }
  function remember() { try { localStorage.setItem(KEY, '1'); } catch (e) { /* storage blocked */ } }

  function mark(href) {
    var links = document.querySelectorAll('#office-nav a');
    for (var i = 0; i < links.length; i++) links[i].classList.toggle('is-tour', links[i].getAttribute('href') === href);
  }

  function show(i) {
    at = Math.max(0, Math.min(steps.length - 1, i));
    for (var j = 0; j < steps.length; j++) steps[j].hidden = j !== at;
    prev.disabled = at === 0;
    next.textContent = at === steps.length - 1 ? next.getAttribute('data-last') : next.getAttribute('data-label');
    mark(steps[at].getAttribute('data-nav'));
  }

  function close() {
    remember();
    mark(null);
    if (dialog.open) dialog.close();
  }

  next.addEventListener('click', function () { if (at === steps.length - 1) close(); else show(at + 1); });
  prev.addEventListener('click', function () { show(at - 1); });
  dialog.querySelector('[data-tour-skip]').addEventListener('click', close);
  dialog.addEventListener('cancel', function () { remember(); mark(null); });

  var opener = document.querySelector('[data-tour-open]');
  if (opener) opener.addEventListener('click', function () { show(0); dialog.showModal(); });

  if (!seen()) { show(0); dialog.showModal(); }
})();
