// Darstellung: Automatisch (wie das Gerät), Hell oder Dunkel. Gilt für dieses Gerät.
// Läuft im <head> direkt nach dem Stylesheet, damit beim Öffnen nichts kurz in der falschen Farbe aufblitzt.
// Die Dunkel-Regeln in style.css stehen in @media (prefers-color-scheme: dark). Bei Hell oder Dunkel wird diese
// Bedingung durch „immer“ bzw. „nie“ ersetzt, bei Automatisch kommt sie zurück.
(function () {
  const DARK = '(prefers-color-scheme: dark)', ON = '(min-width: 0px)', OFF = '(max-width: 0px)';
  const BG = { light: '#F2F5F2', dark: '#0D1210' };
  const sys = matchMedia(DARK);
  let rules = null;

  function collect() {
    rules = [];
    const walk = list => {
      for (const r of list) {
        if (r.media && r.conditionText !== undefined && /prefers-color-scheme/.test(r.media.mediaText)) rules.push({ r, orig: r.media.mediaText });
        if (r.cssRules) walk(r.cssRules);
      }
    };
    for (const sh of document.styleSheets) { try { walk(sh.cssRules); } catch { /* fremdes Stylesheet */ } }
  }

  function read() { try { const v = JSON.parse(localStorage.getItem('hk.theme')); return v === 'light' || v === 'dark' ? v : 'auto'; } catch { return 'auto'; } }

  window.themeMode = read;
  window.isDark = () => (read() === 'auto' ? sys.matches : read() === 'dark');

  window.applyTheme = function (mode = read()) {
    if (!rules) collect();
    for (const { r, orig } of rules) {
      const want = mode === 'auto' ? orig : orig.replace(/\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)/g, (_, s) => ((s === 'dark') === (mode === 'dark') ? ON : OFF));
      if (r.media.mediaText !== want) r.media.mediaText = want;
    }
    const root = document.documentElement;
    root.dataset.theme = mode;
    root.style.colorScheme = mode === 'auto' ? '' : mode; // Datums- und Uhrzeitfelder, Scrollleisten
    root.style.background = mode === 'auto' ? '' : BG[mode];
    for (const m of document.querySelectorAll('meta[name=theme-color]')) {
      const forLight = /light/.test(m.media);
      m.content = mode === 'auto' ? (forLight ? BG.light : BG.dark) : BG[mode];
    }
    document.dispatchEvent(new Event('hk-theme'));
  };

  sys.addEventListener?.('change', () => { if (read() === 'auto') document.dispatchEvent(new Event('hk-theme')); });
  if (read() !== 'auto') window.applyTheme();
})();
