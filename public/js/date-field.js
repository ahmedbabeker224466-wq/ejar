// Date fields: Chrome draws the empty "dd/mm/yyyy" hint of a date input with
// the Arabic letters reversed when the browser language is Arabic, and no CSS
// fixes it. The native input stays (same value, same calendar); its text is
// hidden and a plain label on top shows the chosen date or a clear hint.
(function () {
  'use strict';
  var en = (document.documentElement.lang || '').indexOf('en') === 0;
  var hint = en ? 'Select a date' : 'اختر التاريخ';

  function enhance(input) {
    if (input.dataset.df) return;
    input.dataset.df = '1';
    var wrap = document.createElement('span');
    wrap.className = 'df';
    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);
    var label = document.createElement('span');
    label.className = 'df__label';
    label.setAttribute('aria-hidden', 'true');
    wrap.appendChild(label);

    function sync() {
      var v = input.value;
      if (v) {
        label.textContent = v;
        wrap.classList.remove('is-empty');
      } else {
        label.textContent = hint;
        wrap.classList.add('is-empty');
      }
    }
    function open() {
      if (input.disabled || input.readOnly) return;
      try { if (input.showPicker) input.showPicker(); } catch (e) { /* not allowed here */ }
    }
    input.addEventListener('input', sync);
    input.addEventListener('change', sync);
    input.addEventListener('click', open);
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
    });
    if (input.form) input.form.addEventListener('reset', function () { setTimeout(sync, 0); });
    sync();
  }

  function run() {
    var list = document.querySelectorAll('input[type="date"]');
    for (var i = 0; i < list.length; i++) enhance(list[i]);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run);
  else run();
})();
