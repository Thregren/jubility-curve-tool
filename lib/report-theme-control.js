(function () {
  'use strict';

  const root = document.documentElement;
  const key = 'yyj.reportTheme';
  const labels = JSON.parse(document.currentScript.dataset.themes);
  const exists = (id) => Object.hasOwn(labels, id);
  const defaultId = root.dataset.theme;
  let selected = defaultId;

  // Storage may be disabled for local HTML or by a browser preference.
  try {
    const saved = localStorage.getItem(key);
    if (exists(saved)) selected = saved;
  } catch {}
  root.dataset.theme = selected;

  document.addEventListener('DOMContentLoaded', () => {
    const picker = document.getElementById('theme-picker');
    const trigger = document.getElementById('theme-open');
    const current = document.getElementById('theme-current');
    const choices = [...picker.querySelectorAll('[data-theme-preview]')];
    const downloads = document.getElementById('report-downloads');

    function apply(id) {
      root.dataset.theme = id;
      current.textContent = labels[id];
      choices.forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.themePreview === id)));
    }

    apply(selected);
    trigger.addEventListener('click', () => {
      downloads.open = false;
      picker.showModal();
      choices.find((button) => button.dataset.themePreview === root.dataset.theme)?.focus();
    });
    picker.addEventListener('click', (event) => {
      if (event.target === picker) {
        picker.close();
        return;
      }
      const choice = event.target.closest('[data-theme-preview]');
      if (!choice) return;
      const id = choice.dataset.themePreview;
      apply(id);
      try { localStorage.setItem(key, id); } catch {}
    });
    picker.addEventListener('close', () => trigger.focus());

    document.addEventListener('click', (event) => {
      if (downloads.open && !downloads.contains(event.target)) downloads.open = false;
    });
    downloads.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !downloads.open) return;
      downloads.open = false;
      downloads.querySelector('summary').focus();
    });
  }, { once: true });
})();
