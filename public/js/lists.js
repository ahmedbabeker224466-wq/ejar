// Lists in the office area:
//  - filter bars marked data-auto apply as soon as a choice changes (and after
//    a short pause while typing in the search box); their «عرض» button is then hidden
//  - tables inside a form marked data-bulk get "select all" and a live count,
//    and the bulk buttons stay disabled until something is selected.
(function () {
  'use strict';
  var forms = document.querySelectorAll('form[data-auto]');
  for (var i = 0; i < forms.length; i++) {
    (function (form) {
      form.classList.add('is-auto');
      var timer = null;
      var submit = function () { if (form.requestSubmit) form.requestSubmit(); else form.submit(); };
      form.addEventListener('change', function (e) { if (e.target.tagName === 'SELECT') submit(); });
      var search = form.querySelector('input[type="search"]');
      if (search) {
        var start = search.value;
        search.addEventListener('input', function () {
          clearTimeout(timer);
          timer = setTimeout(function () { if (search.value.trim() !== start.trim()) submit(); }, 700);
        });
      }
    })(forms[i]);
  }

  var bulks = document.querySelectorAll('form[data-bulk]');
  for (var b = 0; b < bulks.length; b++) {
    (function (form) {
      var all = form.querySelector('[data-bulk-all]');
      var count = form.querySelector('[data-bulk-count]');
      var boxes = function () { return form.querySelectorAll('input[name="ids"]'); };
      var tools = form.querySelectorAll('.bulk__tools button, .bulk__tools select');
      var update = function () {
        var list = boxes();
        var n = 0;
        for (var k = 0; k < list.length; k++) if (list[k].checked) n += 1;
        for (var t = 0; t < tools.length; t++) tools[t].disabled = n === 0;
        if (count) {
          count.hidden = n === 0;
          count.textContent = (document.documentElement.lang === 'en' ? 'Selected: ' : 'المحدد: ') + n;
        }
        if (all) {
          all.checked = n > 0 && n === list.length;
          all.indeterminate = n > 0 && n < list.length;
        }
        form.classList.toggle('has-selection', n > 0);
      };
      if (all) all.addEventListener('change', function () {
        var list = boxes();
        for (var k = 0; k < list.length; k++) list[k].checked = all.checked;
        update();
      });
      form.addEventListener('change', function (e) { if (e.target.name === 'ids') update(); });
      update();
    })(bulks[b]);
  }
})();

// A link to #id of a closed <details> opens it (e.g. «+ جديد» -> new task form).
(function () {
  'use strict';
  function openTarget() {
    if (location.hash.length < 2) return;
    var el = document.getElementById(location.hash.slice(1));
    if (el && el.tagName === 'DETAILS') { el.open = true; el.scrollIntoView(); }
  }
  openTarget();
  window.addEventListener('hashchange', openTarget);
  // Close the «+ جديد» menu when clicking elsewhere.
  document.addEventListener('click', function (e) {
    var menus = document.querySelectorAll('details.quicknew[open]');
    for (var i = 0; i < menus.length; i++) if (!menus[i].contains(e.target)) menus[i].open = false;
  });
})();
