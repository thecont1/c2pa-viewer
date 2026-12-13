(function () {
    var KEY = 'creds-theme';
    var root = document.documentElement;
    try {
        var saved = localStorage.getItem(KEY) || localStorage.getItem('c2pa-theme');
        if (saved === 'dark' || saved === 'light') root.setAttribute('data-theme', saved);
    } catch (e) {}

    function apply() {
        var dark = root.getAttribute('data-theme') === 'dark';
        var btn = document.getElementById('theme-toggle');
        if (btn) {
            btn.textContent = dark ? 'light' : 'dark';
            btn.setAttribute('aria-pressed', dark ? 'true' : 'false');
        }
    }

    document.addEventListener('DOMContentLoaded', function () {
        var btn = document.getElementById('theme-toggle');
        if (!btn) return;
        btn.addEventListener('click', function () {
            var next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
            root.setAttribute('data-theme', next);
            try { localStorage.setItem(KEY, next); } catch (e) {}
            apply();
        });
        apply();
    });
})();
