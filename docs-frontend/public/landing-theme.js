// The theme of the landing pages: applies the choice from the theme cookie
// (see theme-cookie.js) and keeps the appearance menu in step with it. A classic
// script, loaded at the end of src/layouts/Landing.astro.
(function () {
  const htmlEl = document.documentElement;
  const media = window.matchMedia('(prefers-color-scheme: dark)');

  /* 'auto' rather than 'system', because that is the word Starlight and
     theme-cookie.js use. The menu says System, which is what a reader
     expects to see. */
  function paint(choice) {
    const isDark = choice === 'dark' || (choice === 'auto' && media.matches);
    htmlEl.dataset.scheme = isDark ? 'dark' : 'light';
    htmlEl.classList.toggle('dark', isDark);

    const menu = document.getElementById('appearance-menu');
    if (!menu) return;
    menu.querySelectorAll('nldd-menu-item[data-scheme]').forEach((item) => {
      item.toggleAttribute('selected', item.dataset.scheme === choice);
    });
  }

  let choice = window.fundamentTheme.choice();
  paint(choice);

  /* Following the system means following it while the page is open, not only
     at load: a laptop that switches at sunset switches this page with it. */
  media.addEventListener('change', () => {
    if (choice === 'auto') paint(choice);
  });

  document.addEventListener('select', (event) => {
    const item = event.target.closest && event.target.closest('nldd-menu-item[data-scheme]');
    if (!item) return;
    choice = item.dataset.scheme;
    window.fundamentTheme.store(choice);
    paint(choice);
  });

  /* Pick up a choice made in another Fundament frontend while this tab was
     in the background. */
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    choice = window.fundamentTheme.choice();
    paint(choice);
  });
})();
