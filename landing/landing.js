(function () {
  var form = document.getElementById('check-form');
  var input = document.getElementById('uri');
  var help = document.getElementById('uri-help');
  if (!form || !input || !help) return;

  var originalHelp = help.textContent;

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    var value = input.value.trim();
    if (value && !/^https?:\/\//i.test(value)) {
      value = 'https://' + value.replace(/^\/+/, '');
    }

    var normalized = null;
    try {
      var url = new URL(value);
      var publicHost = url.hostname === 'localhost' || url.hostname.indexOf('.') !== -1;
      if ((url.protocol === 'http:' || url.protocol === 'https:') && publicHost && !/\s/.test(value)) {
        normalized = url.href;
      }
    } catch (error) {}

    if (!normalized) {
      input.setAttribute('aria-invalid', 'true');
      help.textContent = value ? 'That does not look like an image URL.' : 'Paste an image link first.';
      help.classList.add('error');
      input.focus();
      return;
    }

    input.removeAttribute('aria-invalid');
    help.textContent = originalHelp;
    help.classList.remove('error');
    input.value = normalized;
    form.submit();
  });

  input.addEventListener('input', function () {
    input.removeAttribute('aria-invalid');
    help.textContent = originalHelp;
    help.classList.remove('error');
  });
})();
