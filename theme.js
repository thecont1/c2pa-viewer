(function () {
  var KEY = 'creds-theme';
  var root = document.documentElement;
  try {
    var saved = localStorage.getItem(KEY) || localStorage.getItem('c2pa-theme') || localStorage.getItem('theme');
    if (saved === 'dark' || saved === 'light') root.setAttribute('data-theme', saved);
  } catch (e) {}

  function ready(fn) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fn);
    else fn();
  }

  ready(function () {
    var btn = document.getElementById('theme-toggle');

    function apply() {
      var dark = root.getAttribute('data-theme') === 'dark';
      if (!btn) return;
      btn.textContent = dark ? 'light' : 'dark';
      btn.setAttribute('aria-pressed', dark ? 'true' : 'false');
      btn.setAttribute('aria-label', dark ? 'Switch to light theme' : 'Switch to dark theme');
    }

    if (btn) {
      btn.addEventListener('click', function () {
        var next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
        root.setAttribute('data-theme', next);
        try { localStorage.setItem(KEY, next); } catch (e) {}
        apply();
      });
      apply();
    }

    document.querySelectorAll('a[data-app-url]').forEach(function (link) {
      link.addEventListener('click', function (event) {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        window.open(link.getAttribute('data-app-url'), '_blank', 'noopener,width=1280,height=840');
      });
    });

    var switcher = document.querySelector('[data-service-switcher]');
    if (!switcher) return;
    var trigger = switcher.querySelector('.service-trigger');
    var menu = switcher.querySelector('.service-menu');
    var links = Array.prototype.slice.call(menu.querySelectorAll('a'));

    function openMenu() {
      menu.hidden = false;
      trigger.setAttribute('aria-expanded', 'true');
    }

    function closeMenu(restoreFocus) {
      if (menu.hidden) return;
      menu.hidden = true;
      trigger.setAttribute('aria-expanded', 'false');
      if (restoreFocus) trigger.focus();
    }

    trigger.addEventListener('click', function () {
      if (menu.hidden) openMenu(); else closeMenu(false);
    });

    trigger.addEventListener('keydown', function (event) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        event.stopPropagation();
        openMenu();
        links[0].focus();
      }
    });

    switcher.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') closeMenu(true);
      var index = links.indexOf(document.activeElement);
      if (index === -1) return;
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        links[(index + 1) % links.length].focus();
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        links[(index - 1 + links.length) % links.length].focus();
      } else if (event.key === 'Home') {
        event.preventDefault();
        links[0].focus();
      } else if (event.key === 'End') {
        event.preventDefault();
        links[links.length - 1].focus();
      }
    });

    document.addEventListener('click', function (event) {
      if (!switcher.contains(event.target)) closeMenu(false);
    });

    document.addEventListener('focusin', function (event) {
      if (!switcher.contains(event.target)) closeMenu(false);
    });
  });
})();
