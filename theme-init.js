/* движок стекла: safari / full / clone; ?glass=... — принудительно для тестов */
(function () {
  var f = (new URLSearchParams(location.search).get('glass') || '').toLowerCase();
  if (f === 'safari' || f === 'full' || f === 'clone') {
    document.documentElement.dataset.glass = f;
    return;
  }
  var u = navigator.userAgent;
  var ios = /iPad|iPhone|iPod/.test(u) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  var ff = !ios && /Firefox|FxiOS/i.test(u);
  var sf = ios || (/Safari/i.test(u) && !/Chrome|Chromium|CriOS|Edg|OPR|Android|Firefox|FxiOS/i.test(u));
  document.documentElement.dataset.glass = sf ? 'safari' : ff ? 'full' : 'clone';
})();

/* тема применяется до первой отрисовки, чтобы не было вспышки */
(function () {
  try {
    var ok = ['dark', 'black', 'light', 'copper', 'neon', 'ocean', 'sakura', 'simple'];
    var t = localStorage.getItem('papuz-theme') || 'dark';
    if (ok.indexOf(t) < 0) t = 'dark';
    document.documentElement.dataset.theme = t;
    var c = {
      dark: '#05080a', black: '#000000', light: '#f2f6f0', copper: '#0e0906',
      neon: '#07050d', ocean: '#040b12', sakura: '#fbf4f7', simple: '#101010'
    };
    var m = document.querySelector('meta[name="theme-color"]');
    if (m) m.setAttribute('content', c[t]);

    var patterns = ['cosmos', 'games', 'nature', 'music', 'food', 'animals', 'travel', 'party'];
    var legacy = { dots: 'cosmos', waves: 'nature', grid: 'games', diag: 'music', rings: 'food', plaid: 'travel', zigzag: 'party', aurora: 'cosmos' };

    /* один раз включаем «Космос» всем, у кого не было обоев. Тему не трогаем;
       после миграции явное «без обоев» снова уважается. */
    var wallMigrated = 'papuz-wall-default-v1';
    try {
      if (!localStorage.getItem(wallMigrated)) {
        var before = localStorage.getItem('papuz-wallpaper');
        var hasWall = !!before && before !== 'none' && (legacy[before] || patterns.indexOf(before) >= 0);
        if (!hasWall) {
          localStorage.setItem('papuz-wallpaper', 'cosmos');
          localStorage.setItem('papuz-wall-tone', 'theme');
        }
        localStorage.setItem(wallMigrated, '1');
      }
    } catch (e) { /* приватный режим: обои по умолчанию останутся в памяти */ }

    var wp = localStorage.getItem('papuz-wallpaper') || 'cosmos';
    if (legacy[wp]) wp = legacy[wp];
    if (wp !== 'none' && patterns.indexOf(wp) < 0) wp = 'none';
    if (wp !== 'none') document.documentElement.dataset.wallpaper = wp;

    var tones = ['light', 'dark', 'theme', 'colorful'];
    var wt = localStorage.getItem('papuz-wall-tone') || 'theme';
    if (tones.indexOf(wt) < 0) wt = 'theme';
    document.documentElement.dataset.wallTone = wt;

    if (localStorage.getItem('papuz-design') === 'legacy') {
      document.documentElement.dataset.design = 'legacy';
    }
    if (localStorage.getItem('papuz-ny') !== '0') {
      document.documentElement.dataset.ny = 'on';
    }
  } catch (e) { /* приватный режим */ }
})();
