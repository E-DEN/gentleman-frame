// app.js — エントリーポイント (ES Module)
import { state } from './state.js';
import { canvas, loaded, mediaType, vid, _vidBitmap, _compositeT,
         overlayCanvas, effectsHidden, elFilterBars } from './canvas.js';
import { _applyCompositeT } from './playback.js';
import { invalidateCanvasRect } from './drag.js';
// 以下のモジュールはインポート時にトップレベル初期化コードを実行する
import { rainOverlay, getCssColorFilter } from './render.js';
import { swapVideos } from './controls.js';
import './media.js';
import './presets.js';
import './sortable.js';

// --- シアターモード & 全画面 ---
const appBody    = document.querySelector('.app-body');
const panel      = document.querySelector('.panel');
const theaterBtn = document.getElementById('theaterBtn');
const fsBtn      = document.getElementById('fullscreenBtn');

// --- リシンク ---
document.getElementById('resyncBtn').addEventListener('click', async () => {
  await _applyCompositeT(_compositeT);
  // drawImage(video) 直接参照のため rAF ループが次フレームで自動的に最新フレームを描画する。
  // 別途ビットマップ更新は不要。
});

// --- スクリーンショット保存 ---
document.getElementById('screenshotBtn').addEventListener('click', () => {
  const now = new Date();
  const pad = n => String(n).padStart(2, '0');
  const ts = `${now.getFullYear()}-${pad(now.getMonth()+1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
  const filename = `gentleman-frame_${ts}.png`;

  // 全レイヤーを合成: mainCanvas（canvas エフェクト済）+ 雨 + スマホ/メガネ枠
  const shot  = document.createElement('canvas');
  shot.width  = canvas.width;
  shot.height = canvas.height;
  const sCtx  = shot.getContext('2d');

  // effectsWrap の CSS フィルター（全体に掛けている明るさ/コントラスト/彩度/色相）を 2D context で再現。
  // 内のみ・外のみのものは mainCanvas に焼き込み済み
  const cssFilter = getCssColorFilter();
  if (cssFilter) sCtx.filter = cssFilter;
  sCtx.drawImage(canvas, 0, 0);       // mainCanvas（映像＋blur/vignette 等の canvas エフェクト）
  sCtx.drawImage(rainOverlay, 0, 0, shot.width, shot.height);  // 雨ガラスオーバーレイ（WebGL。4K 級では半分の解像度なので拡大して重ねる）
  sCtx.filter = 'none';

  // overlayCanvas（スマホ枠・メガネ枠・マスクボーダー）CSS filter 対象外
  sCtx.drawImage(overlayCanvas, 0, 0, shot.width, shot.height);

  // シネマバー（barsOverlay の CSS background をキャンバスで再現。枠より手前）
  if (!effectsHidden) {
    const barsAmt = parseFloat(elFilterBars.value);
    if (barsAmt > 0) {
      const pct  = (barsAmt / 10) * 18;
      const barH = Math.round(shot.height * pct / 100);
      sCtx.fillStyle = '#000';
      sCtx.fillRect(0, 0, shot.width, barH);
      sCtx.fillRect(0, shot.height - barH, shot.width, barH);
    }
  }

  shot.toBlob(blob => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }, 'image/png');
});

function setTheater(enable) {
  appBody.classList.toggle('theater', enable);
  panel.classList.toggle('collapsed', enable);
  invalidateCanvasRect(); // パネル開閉でcanvasの表示位置が変わるためキャッシュを破棄
  theaterBtn.innerHTML = enable
    ? '<i data-lucide="panel-right-open"></i>'
    : '<i data-lucide="panel-right-close"></i>';
  theaterBtn.title = t(enable ? 'theater-close' : 'theater-open');
  lucide.createIcons();
}

// --- 右パネル幅ドラッグ調整 ---
(function () {
  const handle = document.getElementById('panelResizeHandle');
  const KEY = 'gf-panel-width';
  const DEF = 402, MIN = 240, MAX = 720;
  const THEATER_IN = MIN / 2, THEATER_OUT = MIN / 2 - 30; // MIN からの押し込み量（ヒステリシス）。幅の半分まで縮めると隠れる
  const clamp = w => Math.min(MAX, Math.max(MIN, Math.round(w)));
  const apply = w => {
    panel.classList.add('resizing');
    if (w === DEF) document.documentElement.style.removeProperty('--panel-w');
    else document.documentElement.style.setProperty('--panel-w', w + 'px');
    invalidateCanvasRect();
  };
  const saved = parseInt(localStorage.getItem(KEY), 10);
  if (saved) {
    apply(clamp(saved));
    requestAnimationFrame(() => panel.classList.remove('resizing'));
  }
  let startX = 0, startW = 0, raf = 0, curW = DEF;
  handle.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault();
    startX = e.clientX;
    startW = curW = panel.offsetWidth;
    handle.setPointerCapture(e.pointerId);
    handle.classList.add('dragging');
    panel.classList.add('resizing');
    document.body.classList.add('panel-resizing');
  });
  handle.addEventListener('pointermove', e => {
    if (!handle.hasPointerCapture(e.pointerId)) return;
    const raw = startW + startX - e.clientX;
    const inTheater = appBody.classList.contains('theater');
    if (!inTheater && raw < MIN - THEATER_IN) setTheater(true);
    else if (inTheater && raw > MIN - THEATER_OUT) setTheater(false);
    curW = clamp(raw);
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; apply(curW); });
  });
  const end = e => {
    if (!handle.hasPointerCapture(e.pointerId)) return;
    handle.releasePointerCapture(e.pointerId);
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    apply(curW);
    handle.classList.remove('dragging');
    panel.classList.remove('resizing');
    document.body.classList.remove('panel-resizing');
    localStorage.setItem(KEY, curW);
  };
  handle.addEventListener('pointerup', end);
  handle.addEventListener('pointercancel', end);
  handle.addEventListener('dblclick', () => {
    apply(DEF);
    localStorage.removeItem(KEY);
    requestAnimationFrame(() => panel.classList.remove('resizing'));
  });
})();

// --- 原寸表示 ---
const actualSizeBtn = document.getElementById('actualSizeBtn');
const canvasWrap    = document.getElementById('canvasWrap');

const videoArea  = document.getElementById('videoArea');
const mainCanvas = document.getElementById('mainCanvas');

function setActualSize(enable) {
  const isFs = !!document.fullscreenElement;
  if (isFs) {
    // フルスクリーン時: mainCanvas / videoArea に直接サイズを指定
    if (enable) {
      mainCanvas.style.setProperty('width',  `${canvas.width}px`,  'important');
      mainCanvas.style.setProperty('height', `${canvas.height}px`, 'important');
      videoArea.style.width = `${canvas.width}px`;
    } else {
      mainCanvas.style.removeProperty('width');
      mainCanvas.style.removeProperty('height');
      videoArea.style.width = '';
    }
  } else {
    if (enable) {
      canvasWrap.style.setProperty('--canvas-w', `${canvas.width}px`);
    }
    canvasWrap.classList.toggle('actual-size', enable);
  }
  invalidateCanvasRect(); // mainCanvas の表示サイズが変わるためキャッシュを破棄
  _setActualSizeIcon(enable);
}

function _setActualSizeIcon(enable) {
  actualSizeBtn.innerHTML = enable
    ? '<i data-lucide="scan-search"></i>'
    : '<i data-lucide="scan"></i>';
  actualSizeBtn.title = t(enable ? 'actual-size-close' : 'actual-size-open');
  lucide.createIcons();
}

// アイコン（ON/OFF）を実際の状態に合わせる。フルスクリーンの出入りで原寸が解除されるのにアイコンだけ ON で残るのを防ぐ
function _syncActualSizeIcon() {
  const active = document.fullscreenElement
    ? !!mainCanvas.style.getPropertyValue('width')
    : canvasWrap.classList.contains('actual-size');
  _setActualSizeIcon(active);
}

actualSizeBtn.addEventListener('click', () => {
  const isFs = !!document.fullscreenElement;
  const isActive = isFs
    ? !!mainCanvas.style.getPropertyValue('width')
    : canvasWrap.classList.contains('actual-size');
  setActualSize(!isActive);
});

theaterBtn.addEventListener('click', () => {
  setTheater(!appBody.classList.contains('theater'));
});

let _wasTheaterBeforeFs = false;

fsBtn.addEventListener('click', () => {
  if (!document.fullscreenElement) {
    _wasTheaterBeforeFs = appBody.classList.contains('theater');
    const target = document.getElementById('canvasWrap');
    (target.requestFullscreen || target.webkitRequestFullscreen || (() => {})).call(target).catch(() => {});
  } else {
    document.exitFullscreen().catch(() => {});
  }
});

// フルスクリーン時カーソル/トランスポート自動非表示
const _fsWrap = document.getElementById('canvasWrap');
let _fsIdleTimer = null;
let _fsIsIdle = false;

function _setFsIdle(idle) {
  if (_fsIsIdle === idle) return;
  _fsIsIdle = idle;
  _fsWrap.classList.toggle('fs-idle', idle);
}
let _fsResetRafId = null;
function _resetFsIdle() {
  clearTimeout(_fsIdleTimer);
  // classList 変更を rAF に委譲してキャンバス描画との干渉を防ぐ
  if (_fsResetRafId === null) {
    _fsResetRafId = requestAnimationFrame(() => {
      _fsResetRafId = null;
      _setFsIdle(false);
    });
  }
  if (document.fullscreenElement) {
    _fsIdleTimer = setTimeout(() => _setFsIdle(true), 3000);
  }
}
_fsWrap.addEventListener('mousemove', (e) => {
  // ブラウザのネイティブ UI ゾーン（上部 ~100px）での動きは無視
  if (e.clientY < 100) return;
  _resetFsIdle();
});
_fsWrap.addEventListener('mousedown', _resetFsIdle);

// フルスクリーン時、表示サイズがすでに原寸と同じなら原寸ボタンを隠す
function _updateActualSizeBtnVisibility() {
  if (!document.fullscreenElement) return;
  const displayed = Math.round(mainCanvas.getBoundingClientRect().width);
  actualSizeBtn.style.display = (displayed === canvas.width) ? 'none' : '';
}

document.addEventListener('fullscreenchange', () => {
  const isFs = !!document.fullscreenElement;
  fsBtn.innerHTML = isFs ? '<i data-lucide="minimize"></i>' : '<i data-lucide="maximize"></i>';
  fsBtn.title = t(isFs ? 'fs-close' : 'fs-open');
  theaterBtn.style.display = isFs ? 'none' : '';
  if (!isFs) {
    // フルスクリーン解除: フルスクリーン原寸をリセット
    mainCanvas.style.removeProperty('width');
    mainCanvas.style.removeProperty('height');
    videoArea.style.width = '';
    actualSizeBtn.style.display = '';
    _syncActualSizeIcon();
    setTheater(_wasTheaterBeforeFs);
    clearTimeout(_fsIdleTimer);
    _setFsIdle(false);
  } else {
    _syncActualSizeIcon();
    // requestAnimationFrame でレイアウト確定後に判定
    requestAnimationFrame(_updateActualSizeBtnVisibility);
    _resetFsIdle();
  }
  lucide.createIcons();
});

window.addEventListener('resize', _updateActualSizeBtnVisibility);

// --- 原寸表示のパン（スクロール）---
// 画面より大きいときは、中クリックドラッグ、または何もない場所の左ドラッグで動かせる。
// 中クリックの動画入れ替えは、動かさずに離したときだけ（ドラッグ開始では入れ替えない）
(function () {
  const area = document.querySelector('.canvas-area');
  const scroller = () => (document.fullscreenElement ? canvasWrap : area);
  const pannable = () => {
    const el = scroller();
    return el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1;
  };
  canvasWrap.addEventListener('mousedown', e => {
    if (e.button !== 0 && e.button !== 1) return;
    if (e.target !== canvas && !(e.button === 1 && e.target.closest('#videoArea'))) return;
    const mid = e.button === 1;
    const can = pannable();
    if (mid) e.preventDefault(); // 中クリックの自動スクロールを抑止
    if (!can && !mid) return;
    // 左ボタンは、マスク・ハンドルの操作や追従モード中は譲る（canvas 側の処理が先に走る）
    if (!mid && (state.drag.active || state.followMode !== 'none')) return;
    const el = scroller();
    // 中ボタンは押し込みで手がぶれやすいので、クリック扱いの許容距離を広げる
    const threshold = mid ? 10 : 4;
    let lastX = e.clientX, lastY = e.clientY, moved = false;
    const onMove = ev => {
      if (!moved && Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < threshold) return;
      if (!moved) { moved = true; lastX = ev.clientX; lastY = ev.clientY; if (can) document.body.classList.add('canvas-panning'); }
      if (!can) return;
      el.scrollLeft -= ev.clientX - lastX;
      el.scrollTop  -= ev.clientY - lastY;
      lastX = ev.clientX; lastY = ev.clientY;
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      document.body.classList.remove('canvas-panning');
      if (moved && can) {
        // ドラッグの後に出る click で再生・停止しないようにする
        const stop = ev => { ev.stopPropagation(); ev.preventDefault(); };
        window.addEventListener('click', stop, { capture: true, once: true });
        setTimeout(() => window.removeEventListener('click', stop, true), 0);
        invalidateCanvasRect();
      } else if (mid && !moved) {
        swapVideos();
      }
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });
})();

document.getElementById('canvasWrap').addEventListener('dblclick', () => {
  if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
  } else {
    _wasTheaterBeforeFs = appBody.classList.contains('theater');
    const target = document.getElementById('canvasWrap');
    (target.requestFullscreen || target.webkitRequestFullscreen || (() => {})).call(target).catch(() => {});
  }
});

// --- Card collapse (カード折りたたみ) ---
(function () {
  const STORAGE_KEY = 'gf-card-collapsed';
  const getSaved = () => { try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}'); } catch(e) { return {}; } };
  const saved = getSaved();
  document.querySelectorAll('.card[data-card-id]').forEach(card => {
    const id = card.dataset.cardId;
    const titleEl = card.querySelector('.card-title');
    if (!titleEl) return;
    const updateIcon = (collapsed) => {};
    if (saved[id]) {
      card.classList.add('card--collapsed');
      updateIcon(true);
    }
    titleEl.addEventListener('click', e => {
      if (!e.target.closest('.card-title-label')) return;
      const isCollapsed = card.classList.toggle('card--collapsed');
      updateIcon(isCollapsed);
      // カードを閉じる時に loaded ゾーンのアニメーションを凍結する
      if (isCollapsed) {
        card.querySelectorAll('.drop-zone.loaded').forEach(z => {
          z.style.animation = 'none';
        });
      }
      const s = getSaved();
      if (isCollapsed) s[id] = true; else delete s[id];
      localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
    });
  });
})();

lucide.createIcons();

// --- ブラウザのデフォルトファイルオープン防止 ---
// ドロップゾーン外にファイルをドロップしたときブラウザがファイルを
// 開いてしまわないよう、document レベルで dragover/drop を抑制する。
document.addEventListener('dragover', e => e.preventDefault());
document.addEventListener('drop',     e => e.preventDefault());
