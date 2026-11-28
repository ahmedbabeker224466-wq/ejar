// In-page tabs: [data-tabs] holds links [data-tab=x] and panels [data-panel=x].
// The hash picks the panel (#tab-x, or the id of anything inside a panel, so a
// redirect to #payments or #invite opens the right tab). Without this script
// every panel simply shows, one under the other.
(function () {
  'use strict';
  var groups = document.querySelectorAll('[data-tabs]');
  if (!groups.length) return;

  function panelFor(group, hash) {
    if (!hash || hash.length < 2) return null;
    var target = null;
    try { target = document.getElementById(decodeURIComponent(hash.slice(1))); } catch (e) { target = null; }
    if (!target || !group.contains(target)) return null;
    return target.closest('[data-panel]');
  }

  function show(group, name, focusTab) {
    var tabs = group.querySelectorAll('[data-tab]');
    var panels = group.querySelectorAll('[data-panel]');
    for (var i = 0; i < panels.length; i++) panels[i].hidden = panels[i].getAttribute('data-panel') !== name;
    for (var j = 0; j < tabs.length; j++) {
      var on = tabs[j].getAttribute('data-tab') === name;
      tabs[j].setAttribute('aria-selected', on ? 'true' : 'false');
      tabs[j].classList.toggle('is-on', on);
      if (on && focusTab) tabs[j].focus();
    }
  }

  function sync(group, scroll) {
    var panel = panelFor(group, location.hash);
    var first = group.querySelector('[data-panel]');
    show(group, panel ? panel.getAttribute('data-panel') : first.getAttribute('data-panel'));
    if (panel && scroll && !/^#tab-/.test(location.hash)) {
      var el = document.getElementById(location.hash.slice(1));
      if (el) el.scrollIntoView();
    }
  }

  for (var g = 0; g < groups.length; g++) {
    (function (group) {
      group.classList.add('is-js');
      group.addEventListener('click', function (e) {
        var tab = e.target.closest('[data-tab]');
        if (!tab || !group.contains(tab)) return;
        e.preventDefault();
        var name = tab.getAttribute('data-tab');
        history.replaceState(null, '', '#tab-' + name);
        show(group, name);
      });
      sync(group, true);
      window.addEventListener('hashchange', function () { sync(group, true); });
    })(groups[g]);
  }
})();
