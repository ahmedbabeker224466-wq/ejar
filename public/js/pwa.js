// Installed app and push notifications on this device. The buttons live in
// [data-device] blocks (home of the landlord and tenant areas, and the
// notification settings). Without JavaScript or support the blocks stay hidden.
(function () {
  'use strict';

  var installEvent = null;
  var standalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  var ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
  var pushReady = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(function () {});

  window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault();
    installEvent = e;
    refresh();
  });

  function keyBytes(b64) {
    var s = (b64 + '===='.slice((b64.length + 3) % 4)).replace(/-/g, '+').replace(/_/g, '/');
    var raw = atob(s);
    var out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
    return out;
  }

  function post(url, body) {
    return fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) })
      .then(function (r) { return r.json().catch(function () { return { ok: false }; }); });
  }

  function say(box, text) {
    var el = box.querySelector('[data-device-status]');
    if (el) el.textContent = text;
  }

  function currentSubscription() {
    if (!pushReady) return Promise.resolve(null);
    return navigator.serviceWorker.ready.then(function (reg) { return reg.pushManager.getSubscription(); });
  }

  function refresh() {
    document.querySelectorAll('[data-device]').forEach(function (box) {
      var install = box.querySelector('[data-install]');
      var iosHelp = box.querySelector('[data-install-ios]');
      var enable = box.querySelector('[data-push-enable]');
      var disable = box.querySelector('[data-push-disable]');
      var test = box.querySelector('[data-push-test]');
      if (install) install.hidden = !installEvent || standalone;
      // iPhone: no install prompt; push works only after "Add to Home Screen".
      if (iosHelp) iosHelp.hidden = !(ios && !standalone);
      currentSubscription().then(function (sub) {
        var on = Boolean(sub) && Notification.permission === 'granted';
        var canPush = pushReady && !(ios && !standalone);
        if (enable) enable.hidden = !canPush || on;
        if (disable) disable.hidden = !on;
        if (test) test.hidden = !on;
        var hidden = box.hasAttribute('data-device-optional') && standalone && on;
        box.hidden = hidden || (!canPush && !(iosHelp && !iosHelp.hidden) && !(install && !install.hidden));
        if (Notification && Notification.permission === 'denied') say(box, 'الإشعارات محظورة في إعدادات المتصفح لهذا الموقع. فعّلها من إعدادات المتصفح ثم أعد المحاولة.');
        else if (on) say(box, 'الإشعارات مفعّلة على هذا الجهاز.');
      });
    });
  }

  document.addEventListener('click', function (e) {
    var box = e.target.closest('[data-device]');
    if (!box) return;
    if (e.target.closest('[data-install]') && installEvent) {
      installEvent.prompt();
      installEvent.userChoice.finally(function () { installEvent = null; refresh(); });
    }
    if (e.target.closest('[data-push-enable]')) {
      Notification.requestPermission().then(function (perm) {
        if (perm !== 'granted') { refresh(); return null; }
        return fetch('/push/key', { credentials: 'same-origin' }).then(function (r) { return r.json(); }).then(function (k) {
          return navigator.serviceWorker.ready.then(function (reg) {
            return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(k.key) });
          });
        }).then(function (sub) { return post('/push/subscribe', sub.toJSON()); })
          .then(function (res) { say(box, res.ok ? 'تم التفعيل. ستصلك التذكيرات على هذا الجهاز.' : 'تعذر التفعيل. حاول مرة أخرى.'); refresh(); });
      }).catch(function () { say(box, 'تعذر التفعيل على هذا المتصفح.'); });
    }
    if (e.target.closest('[data-push-disable]')) {
      currentSubscription().then(function (sub) {
        if (!sub) return refresh();
        return post('/push/unsubscribe', { endpoint: sub.endpoint }).then(function () { return sub.unsubscribe(); })
          .then(function () { say(box, 'أُوقفت الإشعارات على هذا الجهاز.'); refresh(); });
      });
    }
    if (e.target.closest('[data-push-test]')) {
      post('/push/test').then(function (res) { say(box, res.ok ? 'أُرسل إشعار تجريبي. يصل خلال ثوانٍ.' : 'تعذر إرسال الإشعار التجريبي.'); });
    }
  });

  document.addEventListener('DOMContentLoaded', refresh);
})();
