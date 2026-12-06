// lucide-fast.js — lucide.createIcons を軽くする（lucide の読み込み直後に実行する）
//
// lucide.createIcons は、次の 2 点のせいで、呼ぶたびにページ全体のアイコンを作り直してしまう。
//   1) nodes / el を指定しても無視され、ページ全体が対象になる（root だけが効く）
//   2) 変換済みの svg にも data-lucide が残るため、毎回、全部が作り直される
// プリセットが多いと DOM が数万要素になり、1 回の呼び出しで数十 ms かかる。再生ボタンや音量バーなどの操作のたびに呼ばれて、
// 映像がカクつく原因になっていた。ここで、必要なものだけを処理するようにする。
(function () {
  if (!window.lucide || !window.lucide.createIcons) return;
  const orig = window.lucide.createIcons.bind(window.lucide);
  const BULK = 40; // 未変換の数がこれを超えるときは、全体を 1 回で処理する（初回描画・プリセット一覧の描き直し）

  // アイコン名を書き換えただけの svg、または未変換の <i> か
  const needsRender = el =>
    el.tagName !== 'svg' || !el.classList.contains('lucide-' + el.getAttribute('data-lucide'));

  window.lucide.createIcons = function (options) {
    const opts = options || {};
    const { nodes, el, ...rest } = opts;
    const scopes = new Set();
    const addScope = n => {
      if (!n) return;
      // アイコン自身が対象のときは、その親の中で処理する（root の子孫しか探されないため）
      scopes.add(n.matches && n.matches('[data-lucide]') ? (n.parentElement || document) : n);
    };
    if (opts.root) {
      scopes.add(opts.root);
    } else if (nodes || el) {
      [].concat(nodes || [], el || []).forEach(addScope);
    } else {
      const stale = [...document.querySelectorAll('[data-lucide]')].filter(needsRender);
      if (!stale.length) return;
      if (stale.length > BULK) return orig(opts);
      stale.forEach(addScope);
    }
    scopes.forEach(root => orig({ ...rest, root }));
  };
})();
