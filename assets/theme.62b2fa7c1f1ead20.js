/* Apply before paint; share the display preference across all club pages. */
(() => {
  'use strict';
  const key = 'poker-stats-theme';
  const rootI18n = globalThis.PokerI18n;
  const root = document.documentElement;
  const system = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null;
  let preference;
  try { preference = localStorage.getItem(key); } catch { /* Storage may be unavailable. */ }
  if (preference !== 'light' && preference !== 'dark') preference = null;

  function apply(theme) {
    root.dataset.theme = theme;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = theme === 'dark' ? '#0c120f' : '#f5f4ed';
    const icon = document.getElementById('site-icon');
    if (icon) icon.setAttribute('href', theme === 'dark' ? icon.dataset.darkIcon : icon.dataset.lightIcon);
    const button = document.getElementById('theme-toggle');
    if (button) {
      button.textContent = rootI18n.t(theme === 'dark' ? 'common-theme-light' : 'common-theme-dark');
      button.setAttribute('aria-label', rootI18n.t(theme === 'dark' ? 'common-switch-light' : 'common-switch-dark'));
    }
  }

  rootI18n.subscribe(() => apply(root.dataset.theme));
  const systemTheme = () => system?.matches ? 'dark' : 'light';
  apply(preference || systemTheme());
  system?.addEventListener('change', () => {
    if (!preference) apply(systemTheme());
  });

  function setup() {
    apply(preference || systemTheme());
    document.getElementById('theme-toggle')?.addEventListener('click', () => {
      preference = root.dataset.theme === 'dark' ? 'light' : 'dark';
      try { localStorage.setItem(key, preference); } catch { /* Still switch for this page. */ }
      apply(preference);
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', setup, { once: true });
  else setup();
})();
