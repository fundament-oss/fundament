// Shows the test-environment banner when the deployment names a PoC to point
// at (pocUrl in /config/config.js). A classic script, loaded right after the
// banner element by src/components/EnvironmentBanner.astro.
(function () {
  const pocUrl = window.fundamentConfig && window.fundamentConfig.pocUrl;
  const banner = document.getElementById('environment-banner');
  if (!pocUrl || !banner) return;

  banner.setAttribute('href', pocUrl);
  banner.hidden = false;
  if (!banner.classList.contains('environment-banner--fixed')) return;

  /* Measured rather than assumed: it has no height until it upgrades. */
  const root = document.documentElement;
  root.setAttribute('data-environment-banner', '');
  new ResizeObserver(() => {
    root.style.setProperty('--environment-banner-height', `${banner.offsetHeight}px`);
  }).observe(banner);
})();
