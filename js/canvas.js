// canvas.js — キャンバス・DOM要素・共有ユーティリティ
import { state } from './state.js';
import { connectAudioElements, alignAudio, isAudioGraphReady, resetAudioAlign } from './spectrum.js';
import { _glassesInitSize, _drawOverlays } from './render.js';

// --- ファイルハンドル（File System Access API + IndexedDB） ---
export const _currentHandle  = [null, null];
export const _loadedFileName = ['', ''];
export const _loadedPageUrl  = ['', '']; // Iwara等ページURLを記憶（リンク表示用）
export const _loadedSrcUrl   = ['', '']; // 実際にロードしたURL（プリセット復元用）

export const _IDB = (() => {
  const DB = 'gentleFrameDB', ST = 'fileHandles';
  let db = null;
  const open = () => db ? Promise.resolve(db) : new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = e => e.target.result.createObjectStore(ST);
    r.onsuccess = e => { db = e.target.result; res(db); };
    r.onerror = rej;
  });
  return {
    set: async (k, v) => { const d = await open(); return new Promise((res,rej) => { const tx=d.transaction(ST,'readwrite'); tx.objectStore(ST).put(v,k); tx.oncomplete=res; tx.onerror=rej; }); },
    get: async (k)    => { const d = await open(); return new Promise((res,rej) => { const tx=d.transaction(ST,'readonly');  const r=tx.objectStore(ST).get(k); r.onsuccess=()=>res(r.result); r.onerror=rej; }); },
    del: async (k)    => { const d = await open(); return new Promise((res,rej) => { const tx=d.transaction(ST,'readwrite'); tx.objectStore(ST).delete(k); tx.oncomplete=res; tx.onerror=rej; }); },
  };
})();

// --- ハンドル ---
export const HANDLE_SZ = 3; // canvas座標の半サイズ

export function getHandles(m) {
  const cx = m.x + m.w / 2, cy = m.y + m.h / 2;
  const r  = m.x + m.w,     b  = m.y + m.h;
  return [
    { id: 'tl', x: m.x, y: m.y, cur: 'nw-resize' },
    { id: 'tc', x: cx,  y: m.y, cur: 'n-resize'  },
    { id: 'tr', x: r,   y: m.y, cur: 'ne-resize' },
    { id: 'ml', x: m.x, y: cy,  cur: 'w-resize'  },
    { id: 'mr', x: r,   y: cy,  cur: 'e-resize'  },
    { id: 'bl', x: m.x, y: b,   cur: 'sw-resize' },
    { id: 'bc', x: cx,  y: b,   cur: 's-resize'  },
    { id: 'br', x: r,   y: b,   cur: 'se-resize' },
  ];
}

// --- 動画 / 画像 要素 ---
export const vid = [document.createElement('video'), document.createElement('video')];
export const img = [document.createElement('img'), document.createElement('img')];
export const mediaType = ['video', 'video']; // 'video' | 'image'

// requestVideoFrameCallback でフレーム到着タイミングに drawImage(video) → オフスクリーン Canvas。
// rAF はその Canvas から描画することで GPU 同期コストを rAF の外側に移動させる。
// - createImageBitmap と違い非同期 Promise / GC オーバーヘッドなし
// - drawImage(video) 直接描画と違い rAF がブロックされない
export const _vidBitmap = [null, null];          // 互換用（常に null）
export const _vidBitmapPending = [false, false];  // 互換用
const _vidFrameCvs = [document.createElement('canvas'), document.createElement('canvas')];
const _vidFrameCtx = _vidFrameCvs.map(c => c.getContext('2d'));
const _vidFrameReady = [false, false];
const _vidFrameTs  = [0, 0]; // rVFC が最後にフレームを書き込んだ timestamp (ms)
export function _startBitmapCapture(i) {
  if (!('requestVideoFrameCallback' in HTMLVideoElement.prototype)) return;
  function onFrame() {
    const w = vid[i].videoWidth, h = vid[i].videoHeight;
    if (w && h) {
      if (_vidFrameCvs[i].width !== w || _vidFrameCvs[i].height !== h) {
        _vidFrameCvs[i].width = w; _vidFrameCvs[i].height = h;
      }
      try { _vidFrameCtx[i].drawImage(vid[i], 0, 0); _vidFrameReady[i] = true; _vidFrameTs[i] = performance.now(); } catch (_) {}
    }
    vid[i].requestVideoFrameCallback(onFrame);
  }
  vid[i].requestVideoFrameCallback(onFrame);
}
export function _stopBitmapCapture(i) {
  _vidFrameReady[i] = false;
  if (_vidBitmap[i]) { _vidBitmap[i].close(); _vidBitmap[i] = null; }
}

// rVFC フレームの鮮度チェック閾値 (ms)。
// ドラッグ中に Chrome が compositor を占有すると rVFC が停止するため、
// 閾値を超えた場合は vid[i] への直接描画にフォールバックして凍結を防ぐ。
const _RVFC_STALE_MS = 100;
// rVFC が最後に取り込んだフレームの時刻。描画スキップの判定（新フレームが来たか）に使う
export function getVidFrameTs(i) { return _vidFrameTs[i]; }
export function getMediaSrc(i) {
  if (mediaType[i] === 'image') return img[i];
  if (_vidFrameReady[i] && (performance.now() - _vidFrameTs[i]) < _RVFC_STALE_MS) {
    return _vidFrameCvs[i]; // rVFC が新鮮: オフスクリーン Canvas を使用
  }
  return vid[i]; // rVFC が stale: 直接描画にフォールバック
}

export const loaded = [false, false];
export const visHidden = [false, false];
export const _isMuted = [false, false]; // muted 属性の代わりに volume=0 で管理する状態
export let maskHidden = false;
export let effectsHidden = false;

vid.forEach(v => {
  v.loop = false;
  v.playsInline = true;
  v.preload = 'auto';
});

// --- Canvas + オフスクリーン ---
export const canvas  = document.getElementById('mainCanvas');
export const displayCtx = canvas.getContext('2d');
// 描画は renderCvs (desynchronized) で行い、rAF 末尾に displayCtx へ1回ブリット。
// → レンダリングはコンポジターのGPUキュー競合に影響されない (スタッタリング回避)。
// → 表示側は vsync aligned な rAF でブリットするのでテアリングなし。
export const renderCvs = document.createElement('canvas');
renderCvs.width  = canvas.width;
renderCvs.height = canvas.height;
export const ctx     = renderCvs.getContext('2d', { desynchronized: true });
export const canvasWrap     = document.getElementById('canvasWrap');
export const effectsWrap    = document.getElementById('effectsWrap');
export const svgGblurEl     = document.getElementById('svgGblur');
export const maskDropOverlay = document.getElementById('maskDropOverlay');
// anchorCanvas: CSS mix-blend-mode:difference で映像のみとネガポジ反転合成
// z-index:4 = overlayCanvas(枠)より下なので枠の色を巻き込まない
export const anchorCanvas   = document.getElementById('anchorCanvas');
export const anchorCtx      = anchorCanvas.getContext('2d');
// overlayCanvas: effectsWrap 外側に配置 → CSS filter (hue-rotate 等) の影響を受けない
// 枠・リサイズハンドル・スマホ枠をここに描画
export const overlayCanvas  = document.getElementById('overlayCanvas');
export const overlayCtx     = overlayCanvas.getContext('2d');
export let _dispW = canvas.width;   // Canvas CSSピクセル表示サイズ
export let _dispH = canvas.height;

// 前景合成用オフスクリーンキャンバス（初期化時に1度だけ生成）
export const offCvs  = document.createElement('canvas');
offCvs.width  = canvas.width;
offCvs.height = canvas.height;
export const offCtx  = offCvs.getContext('2d');

// Canvas バッファ解像度を CSS 表示サイズに同期してアップスケール時のぼかしを防ぐ
export let _canvasAR = 1920 / 1080; // 現在のアスペクト比
export let _prevBufW = 1920, _prevBufH = 1080; // バッファ変更前のサイズ（マスク比率スケール用）

// CSS変数キャッシュ (getComputedStyleを毎フレーム呼ばないため)
export let _cachedAccent = '';
export let _cachedBg = '';
export let _maskOverlayCache = { left: '', top: '', width: '', height: '', borderRadius: '' };
export function _readCssVars() {
  const s = getComputedStyle(document.documentElement);
  _cachedAccent = s.getPropertyValue('--accent').trim();
  _cachedBg = s.getPropertyValue('--bg').trim() || '#080810';
}
_readCssVars();

// _syncMaskSliders / _syncOffsetSliders で使うため DOM キャッシュブロックより先に宣言
export const elMaskW    = document.getElementById('maskW');
export const elMaskH    = document.getElementById('maskH');
export const elMaskOffX = document.getElementById('maskOffX');
export const elMaskOffY = document.getElementById('maskOffY');
export const elMaskZoom = document.getElementById('maskZoom');

export function _syncAllBuffers(w, h) {
  canvas.width  = w; canvas.height = h;
  renderCvs.width = w; renderCvs.height = h;
  offCvs.width  = w; offCvs.height = h;
  syncOverlayRes();
}

// 枠・ハンドルなどを描くオーバーレイ（overlayCanvas / anchorCanvas）は、画面に出る大きさ（実ピクセル）の約 1.25 倍までの解像度にする。
// 4K のバッファと同じ大きさで持つと、薄い線を描くだけなのに 4K 級の面が 2 枚増え、重いプリセットで GPU のメモリが足りなくなって
// 枠の移動やリサイズがカクつく。描画コードはバッファ座標のまま書けるよう、コンテキストに縮小の変換を掛けておく
// 枠・アンカーのオーバーレイを全消去する（プリセット読込など、前の枠を確実に消したいとき）。次の描画で描き直される
export function clearOverlays() {
  for (const [c, x] of [[overlayCanvas, overlayCtx], [anchorCanvas, anchorCtx]]) {
    x.save();
    x.setTransform(1, 0, 0, 1, 0, 0);
    x.clearRect(0, 0, c.width, c.height);
    x.restore();
  }
}
export function syncOverlayRes() {
  const w = canvas.width, h = canvas.height;
  if (!w || !h) return;
  const cssW = canvas.clientWidth || canvas.getBoundingClientRect().width;
  const want = cssW * (window.devicePixelRatio || 1) * 1.25;
  const s = want > 0 ? Math.min(1, Math.max(0.15, want / w)) : 1;
  const ow = Math.max(2, Math.round(w * s)), oh = Math.max(2, Math.round(h * s));
  let resized = false;
  for (const [c, x] of [[overlayCanvas, overlayCtx], [anchorCanvas, anchorCtx]]) {
    if (c.width !== ow || c.height !== oh) { c.width = ow; c.height = oh; resized = true; } // 大きさを変えると変換が戻る
    else if (c._srcW !== w || c._srcH !== h) { // 大きさは同じでバッファの解像度だけ変わった: 旧い縮尺で描いた枠が消せなくなるため全消去
      x.setTransform(1, 0, 0, 1, 0, 0);
      x.clearRect(0, 0, c.width, c.height);
      resized = true;
    }
    c._srcW = w; c._srcH = h;
    x.setTransform(ow / w, 0, 0, oh / h, 0, 0);
  }
  return resized;
}
// 解像度を変えると枠が消えるので、次の描画を待たずに同じフレーム内で描き直す（パネルのドラッグ中などのチラつき防止）
new ResizeObserver(() => { if (syncOverlayRes()) _drawOverlays(); }).observe(canvas);

export function _syncMaskSliders() {
  // W と H は固定レンジ [10, 790] → 400 がスライダーの中央になる。
  // 790 超の値はキャンバス上のドラッグで設定可能。テキスト欄は実際値を表示。
  elMaskW.value = Math.min(Math.round(state.mask.w), +elMaskW.max);
  elMaskH.value = Math.min(Math.round(state.mask.h), +elMaskH.max);
  document.getElementById('maskWVal').value = Math.round(state.mask.w);
  document.getElementById('maskHVal').value = Math.round(state.mask.h);
  updateSliderFill(elMaskW);
  updateSliderFill(elMaskH);
  _syncOffsetSliders();
}

// maskOffXVal / maskOffYVal は _syncOffsetSliders から頻繁に参照するためキャッシュ
const _elOffXVal = document.getElementById('maskOffXVal');
const _elOffYVal = document.getElementById('maskOffYVal');
// min/max はキャンバスリサイズ時のみ変化するため前回値をキャッシュして比較
let _offHalfW = -1, _offHalfH = -1;
export function _syncOffsetSliders() {
  const cw = canvas.width, ch = canvas.height;
  const cx = Math.round((cw - state.mask.w) / 2);
  const cy = Math.round((ch - state.mask.h) / 2);
  const offX = state.mask.x - cx;
  const offY = state.mask.y - cy;
  const halfW = Math.floor(cw / 2);
  const halfH = Math.floor(ch / 2);
  if (halfW !== _offHalfW) { elMaskOffX.min = -halfW; elMaskOffX.max = halfW; _offHalfW = halfW; }
  if (halfH !== _offHalfH) { elMaskOffY.min = -halfH; elMaskOffY.max = halfH; _offHalfH = halfH; }
  elMaskOffX.value = offX;
  elMaskOffY.value = offY;
  _elOffXVal.value = offX;
  _elOffYVal.value = offY;
  updateSliderFill(elMaskOffX);
  updateSliderFill(elMaskOffY);
}

// pending マスク設定をバッファ座標に変換して適用
export function _applyMaskFromPm(pm, cw, ch) {
  if (!pm || !pm.srcW || !pm.srcH || pm.x == null) return false;
  const sx = cw / pm.srcW, sy = ch / pm.srcH;
  state.mask.w = Math.max(1, Math.min(Math.round(pm.w * sx), cw));
  state.mask.h = Math.max(1, Math.min(Math.round(pm.h * sy), ch));
  state.mask.x = Math.max(0, Math.min(Math.round(pm.x * sx), cw - state.mask.w));
  state.mask.y = Math.max(0, Math.min(Math.round(pm.y * sy), ch - state.mask.h));
  return true;
}

// 処理解像度の上限（短辺のピクセル数。0 = 元の解像度のまま）。GPU が足りないとき（ゲームと同時に使うときなど）に下げる。
// 下限は 240。保存はこの端末のブラウザ（localStorage）。プリセットには含めない
const _BUF_CAP_KEY = 'gf-buf-cap';
const BUF_CAP_MIN = 240;
const _normCap = v => (v > 0 ? Math.max(BUF_CAP_MIN, Math.round(v)) : 0);
export let _bufCap = _normCap(parseInt(localStorage.getItem(_BUF_CAP_KEY) || '0', 10) || 0);
let _nativeW = 0, _nativeH = 0; // 読み込んだ背景の元の大きさ（上限を変えたとき、同じ元の大きさから計算し直す）
export function setNativeSize(w, h) {
  _nativeW = w; _nativeH = h;
  document.dispatchEvent(new Event('gf-native-size'));
}
// 元の解像度の短辺（動画・画像を読み込むまでは 0）
export function getSourceShortSide() { return _nativeW && _nativeH ? Math.min(_nativeW, _nativeH) : 0; }
export function setBufCap(v) {
  _bufCap = _normCap(v);
  try { localStorage.setItem(_BUF_CAP_KEY, String(_bufCap)); } catch {}
  setCanvasAspectRatio(_nativeW || canvas.width, _nativeH || canvas.height);
  document.dispatchEvent(new Event('gf-native-size')); // スライダーの表示を更新する
}

export function setCanvasAspectRatio(w, h) {
  if (!w || !h) return;
  const prevAR = _canvasAR;
  _canvasAR = w / h;
  canvasWrap.style.setProperty('--ar', `${w}/${h}`);

  // 上限があれば、縦横比はそのままで短辺を上限に縮める（上限より小さい映像は大きくしない）
  if (_bufCap > 0) {
    const s = Math.min(1, _bufCap / Math.min(w, h));
    w = Math.max(2, Math.round(w * s));
    h = Math.max(2, Math.round(h * s));
  }

  const arChangedBig = _canvasInitialized && Math.abs(prevAR - _canvasAR) / Math.max(prevAR, _canvasAR) > 0.1;

  _syncAllBuffers(w, h);

  if (!_canvasInitialized || arChangedBig || _pendingMask) {
    // 初回 or AR 大幅変化: pending があればそちら、なければデフォルト中央
    _canvasInitialized = true;
    const pm = _pendingMask;
    _pendingMask = null;
    if (!_applyMaskFromPm(pm, w, h)) {
      if (state.mask.shape === 'phone') {
        const targetW = 360, targetH = 780;
        let newW = Math.min(targetW, w);
        let newH = Math.round(newW * targetH / targetW);
        if (newH > h) { newH = h; newW = Math.round(newH * targetW / targetH); }
        state.mask.w = newW; state.mask.h = newH;
      } else if (state.mask.shape === 'glasses') {
        const _gs = _glassesInitSize(w, h);
        state.mask.w = _gs.w; state.mask.h = _gs.h;
      } else {
        state.mask.w = Math.min(400, w);
        state.mask.h = Math.min(400, h);
      }
      state.mask.x = Math.round((w - state.mask.w) / 2);
      state.mask.y = Math.round((h - state.mask.h) / 2);
    }
  } else {
    // 動画解像度変化: 比率を維持してマスクをスケール
    const sx = w / _prevBufW;
    const sy = h / _prevBufH;
    state.mask.x = Math.round(state.mask.x * sx);
    state.mask.y = Math.round(state.mask.y * sy);
    state.mask.w = Math.round(state.mask.w * sx);
    state.mask.h = Math.round(state.mask.h * sy);
  }
  _prevBufW = w;
  _prevBufH = h;
  _syncMaskSliders();
}

export let _canvasInitialized = false; // setCanvasAspectRatio が一度でも呼ばれたか（動画ロード済みフラグ）
export let _bufferSynced      = false; // 初回CSS表示サイズへのバッファ同期済みか
export let _pendingMask = null; // applySettings から設定。次回 setCanvasAspectRatio で適用される
export function setPendingMask(v) { _pendingMask = v; }
export let _activePresetIdx = null; // 現在適用中のプリセットのインデックス
export const _missingFiles  = new Set(); // 「presetId_slot」形式: このセッションでファイル未発見だったスロット
export const _resolvedFiles = new Set(); // 「presetId_slot」形式: このセッションでファイルロード成功したスロット
export const _pendingFiles  = new Set(); // 「presetId_slot」形式: ダイアログで未選択のままOKしたスロット
export let _shiftHeld = false; // Shift押下状態（削除ボタンアイコン切り替え用）
export const _setDelBtnIcon = (btn, icon) => {
  if (!btn) return;
  btn.innerHTML = `<i data-lucide="${icon}"></i>`;
  lucide.createIcons({ nodes: [btn] });
};
document.addEventListener('keydown', e => {
  if (e.key !== 'Shift' || _shiftHeld) return;
  _shiftHeld = true;
  document.querySelector('.preset-item-delete:hover') && _setDelBtnIcon(document.querySelector('.preset-item-delete:hover'), 'trash-2');
  document.querySelector('.fqp-custom-del:hover') && _setDelBtnIcon(document.querySelector('.fqp-custom-del:hover'), 'trash-2');
});
document.addEventListener('keyup', e => {
  if (e.key !== 'Shift') return;
  _shiftHeld = false;
  document.querySelector('.preset-item-delete:hover') && _setDelBtnIcon(document.querySelector('.preset-item-delete:hover'), 'x');
  document.querySelector('.fqp-custom-del:hover') && _setDelBtnIcon(document.querySelector('.fqp-custom-del:hover'), 'x');
});

// 初回同期: バッファ解像度はFHD(1920x1080)固定。CSS表示サイズは _dispW/_dispH で追跡。
export function initCanvasUI() {
  const r = canvas.getBoundingClientRect();
  const iw = Math.round(r.width), ih = Math.round(r.height);
  const BUF_W = 1920, BUF_H = 1080;
  _syncAllBuffers(BUF_W, BUF_H);
  _prevBufW = BUF_W; _prevBufH = BUF_H;
  if (iw > 0) { _dispW = iw; _dispH = Math.round(iw / _canvasAR); }
  if (state.mask.shape === 'phone') {
    const _tW = 360, _tH = 780;
    let _mw = Math.min(_tW, BUF_W);
    let _mh = Math.round(_mw * _tH / _tW);
    if (_mh > BUF_H) { _mh = BUF_H; _mw = Math.round(_mh * _tW / _tH); }
    state.mask.w = _mw; state.mask.h = _mh;
  } else if (state.mask.shape === 'glasses') {
    const _gs = _glassesInitSize(BUF_W, BUF_H);
    state.mask.w = _gs.w; state.mask.h = _gs.h;
  } else {
    state.mask.w = Math.min(400, BUF_W); state.mask.h = Math.min(400, BUF_H);
  }
  state.mask.x = Math.round((BUF_W - state.mask.w) / 2);
  state.mask.y = Math.round((BUF_H - state.mask.h) / 2);
  _bufferSynced = true;
  _syncMaskSliders();
  document.getElementById('phoneUiRow').style.display = state.mask.shape === 'phone' ? '' : 'none';
  const _isGlasses = state.mask.shape === 'glasses';
  document.getElementById('glassesUiRow').style.display = _isGlasses ? '' : 'none';
  const _isFrameShape = state.mask.shape === 'phone' || _isGlasses;
  document.getElementById('frameBlurRow').style.display = _isFrameShape ? '' : 'none';
  document.getElementById('frameTintRow').style.display = _isFrameShape ? '' : 'none';
  if (_isGlasses) {
    const _gsi = state.mask.glassesStyle || 0;
    document.querySelectorAll('.glasses-ui-btn[data-gstyle]').forEach(b =>
      b.classList.toggle('active', parseInt(b.dataset.gstyle) === _gsi));
  }
  _updateArLockBtn();
  _updateFgFixedBtn();
}

// ResizeObserver: _dispW/_dispH の追跡のみ。バッファ・マスクは変更しない。
// 動画ロード前後・ズーム変更・ウィンドウリサイズのいずれでも値を固定。
new ResizeObserver(entries => {
  const w = Math.round(entries[0].contentRect.width);
  if (!w) return;
  _dispW = w;
  _dispH = Math.round(w / _canvasAR);
  if (_bufferSynced) return; // 初回同期済みなら何もしない
  // フォールバック: getBoundingClientRect が 0 だった極稀なケース
  const h = _dispH;
  const BUF_W = 1920, BUF_H = 1080;
  _syncAllBuffers(BUF_W, BUF_H);
  _prevBufW = BUF_W; _prevBufH = BUF_H;
  if (state.mask.shape === 'phone') {
    const _tW = 360, _tH = 780;
    let _mw = Math.min(_tW, BUF_W);
    let _mh = Math.round(_mw * _tH / _tW);
    if (_mh > BUF_H) { _mh = BUF_H; _mw = Math.round(_mh * _tW / _tH); }
    state.mask.w = _mw; state.mask.h = _mh;
  } else if (state.mask.shape === 'glasses') {
    const _gs = _glassesInitSize(BUF_W, BUF_H);
    state.mask.w = _gs.w; state.mask.h = _gs.h;
  } else {
    state.mask.w = Math.min(400, BUF_W); state.mask.h = Math.min(400, BUF_H);
  }
  state.mask.x = Math.round((BUF_W - state.mask.w) / 2);
  state.mask.y = Math.round((BUF_H - state.mask.h) / 2);
  _bufferSynced = true;
  _syncMaskSliders();
  _updateArLockBtn();
  _updateFgFixedBtn();
}).observe(canvas);

// 頻繁に参照する DOM 要素をキャッシュ
export const elBorderW = document.getElementById('borderW');
export const elBorderColor = document.getElementById('borderColor');
export const elBorderOpacity = document.getElementById('borderOpacity');
export const elFrameGlow = document.getElementById('frameGlow');
export const elFrameFeather = document.getElementById('frameFeather');
export const elBorderAnim = document.getElementById('borderAnim');
export const elBorderAnimSpeed = document.getElementById('borderAnimSpeed');
export const elBorderAnimBright = document.getElementById('borderAnimBright');
export const elFrameBlur  = document.getElementById('frameBlur');
export const elFrameTint  = document.getElementById('frameTint');
export const elPhoneUiRow = document.getElementById('phoneUiRow');
export const elGlassesUiRow = document.getElementById('glassesUiRow');
export const elSpectrumUiRow = document.getElementById('spectrumUiRow');
export const elSpecBars = document.getElementById('specBars');
export const elSpecAmp  = document.getElementById('specAmp');
export const elSpecGap  = document.getElementById('specGap');
export const elSpecSmooth = document.getElementById('specSmooth');
export const elGlassesStyleBtns = Array.from(document.querySelectorAll('.glasses-ui-btn[data-gstyle]'));
export const elPhoneUiBtnRoT = document.getElementById('phoneUiRoT');
export const elPhoneUiBtnRec = document.getElementById('phoneUiRec');
export const elPhoneUiBtnDot = document.getElementById('phoneUiDot');
export const elPhoneUiBtnSide = document.getElementById('phoneUiSide');
export const elPhoneUiBtnRot90 = document.getElementById('phoneUiRot90');
export const elVol0      = document.getElementById('vol0');
export const elVol1      = document.getElementById('vol1');

// マスター音量（0〜100）と、背景・前景それぞれの音量スライダーを掛け合わせて、動画の volume に反映する
export const masterVolume = { level: 100, muted: false };
export function applyVolumes() {
  const g = masterVolume.muted ? 0 : masterVolume.level / 100;
  [elVol0, elVol1].forEach((el, i) => {
    const v = g * (parseFloat(el.value) / 100) ** 2;
    if (vid[i].volume !== v) vid[i].volume = v;
  });
}
// スライダーのドラッグ中は、動画の volume を触る頻度を抑える（再生中に頻繁に変えると、音声の経路に負荷がかかる）。
// 最後の値は必ず反映する
let _volTimer = 0, _volLast = 0;
export function applyVolumesThrottled(interval = 33) {
  const wait = interval - (performance.now() - _volLast);
  if (wait <= 0) {
    clearTimeout(_volTimer); _volTimer = 0;
    _volLast = performance.now();
    applyVolumes();
  } else if (!_volTimer) {
    _volTimer = setTimeout(() => { _volTimer = 0; _volLast = performance.now(); applyVolumes(); }, wait);
  }
}
export const elOffset0   = document.getElementById('offset0');
export const elOffset1   = document.getElementById('offset1');
export const elFgOpacity = document.getElementById('fgOpacity');
export const elFgPinX       = document.getElementById('fgPinX');
export const elFgPinY       = document.getElementById('fgPinY');
export const elFgPinLerp    = document.getElementById('fgPinLerp');
export const elFgPinOpacity = document.getElementById('fgPinOpacity');
export const elFilterBlur = document.getElementById('filterBlur');
// ぼかしスライダー 1 あたりの σ（px）。最大 10 が σ30
export const BLUR_SIGMA_PER_UNIT = 3;
export const elFilterBrightness = document.getElementById('filterBrightness');
export const elFilterContrast = document.getElementById('filterContrast');
export const elFilterSaturation = document.getElementById('filterSaturation');
export const elFilterHue = document.getElementById('filterHue');
export const elFilterVignette = document.getElementById('filterVignette');
export const elFilterCA = document.getElementById('filterCA');
export const elFilterTemp = document.getElementById('filterTemp');
export const elFilterTint = document.getElementById('filterTint');
export const elFilterHighlight = document.getElementById('filterHighlight');
export const elFilterShadow = document.getElementById('filterShadow');
export const elFilterSharpness = document.getElementById('filterSharpness');
export const elFilterMatte = document.getElementById('filterMatte');
export const elFilterGrain = document.getElementById('filterGrain');
export const elFilterBloom = document.getElementById('filterBloom');
export const elFilterPencil      = document.getElementById('filterPencil');
export const elFilterEmboss      = document.getElementById('filterEmboss');
export const elFilterChalkboard  = document.getElementById('filterChalkboard');
export const elFilterNightVision = document.getElementById('filterNightVision');
export const elFilterAirbrush    = document.getElementById('filterAirbrush');
export const elFilterPolygon     = document.getElementById('filterPolygon');
export const elFilterPixel = document.getElementById('filterPixel');
export const elFilterFlare = document.getElementById('filterFlare');
export const elFilterBars = document.getElementById('filterBars');
export const elFilterFps = document.getElementById('filterFps');
export const elFilterRain = document.getElementById('filterRain');
export const elRainSpeed = document.getElementById('rainSpeed');
export const elRainRefraction = document.getElementById('rainRefraction');
export const elRainShadow = document.getElementById('rainShadow');
export const elProgressFill = document.getElementById('progressFill');
export const elProgressThumb = document.getElementById('progressThumb');
export const elTimeLabel = document.getElementById('timeLabel');
export const elPlayBtn = document.getElementById('playBtn');

export let _playDelayTimers = [];
export let _compositeT = 0;
export let _compositeLastRaf = null;
export let _compositeSeekPending = false;
export let _resyncTimer = null;
export let _autoResyncEnabled = false;
export let _autoResyncInterval = null;
// マスク枠フェードイン: -1=即全表示, 0=動画待ち, >0=フェード開始timestamp
export let _maskBorderFadeStart = -1;
export let _lastBufScale = 1;
export let _lastFgAlpha  = 1;
export function setLastBufScale(v) { _lastBufScale = v; }
export function setLastFgAlpha(v)  { _lastFgAlpha  = v; }
export let _fgFadeStart = -1; // 前景フェードイン開始時刻 (-1:常時表示, 0:非表示待機, >0:フェード中)
export function setMaskBorderFadeStart(v) { _maskBorderFadeStart = v; }
export function setFgFadeStart(v) { _fgFadeStart = v; }
export function setCompositeT(v) { _compositeT = v; }
export function setCompositeLastRaf(v) { _compositeLastRaf = v; }
export function setCompositeSeekPending(v) { _compositeSeekPending = v; }
export function setModalOpen(v) { _modalOpen = v; }
export function setEffectsHidden(v) { effectsHidden = v; }
export function setMaskHidden(v) { maskHidden = v; }

// --- 自動リシンク（背景 vid[0] と前景 vid[1] の再生位置を揃える） ---
// 4K など重い映像（フィルターでの GPU 負荷が高いときも）では、デコードが追いつかず片方だけが止まる（waiting）ことがある。
// 以前は「30ms を超えたらすぐ両方を止めてシークし直す」だったため、止まった結果のずれを直そうとしたシークが
// さらにデコードを止め、リシンクが連鎖して動画が頻繁に止まった。次の方針でこれを防ぐ。
//  1. 片方が止まったら、もう片方も止めて待つ（ずれを作らない）。止まった方が再生できる状態に戻ったら一緒に再開する
//  2. ずれの判定は、両方が再生できる状態（readyState >= 3・シーク中でない・直近に止まっていない）のときだけ行う
//  3. 一過性のずれでは動かない（2 回続けて許容外のときだけ。大きなずれはすぐ）
//  4. 直し方は、先行している方を止めて待つだけ（1 秒以内のずれ）。それ以上のときだけシークし、
//     シークした後は両方が再生できる状態になるのを待ってから一緒に再生する
//  5. 続けて直した場合は間隔を倍々に空ける（直らない環境で何度も止めない）
const _RS_TOL = 0.03;        // この秒数までのずれは許容
const _RS_TOL_TIGHT = 0.02;  // タブから戻った直後だけ使う、厳しい許容（1 コマ程度）
const _RS_BIG = 0.25;        // これ以上のずれは、続けて確認せずすぐ直す
const _RS_MIN_GAP = 1500;    // リシンクどうしの最短間隔（ms）。直した直後にまた必要になるたびに倍にする
const _RS_MAX_GAP = 12000;
const _RS_QUIET = 15000;     // この間リシンク不要なら間隔を元に戻す
const _RS_SETTLE = 1500;     // 直近に止まってから、ずれを判定するまで待つ時間（ms）
const _RS_READY_TIMEOUT = 6000;
const _RS_NUDGE_MAX = 1.0;   // このずれまでは、先行している方を止めて待つだけで直す（シークしない）
const _HOLD_TIMEOUT = 4000;

// _resyncGen: キャンセルトークン。
// _doResync は async のため await 中に pause/seek が割り込むと
// 古いインスタンスが seeked 復帰後に vid[1] を誤操作するレースが生じる。
// _scheduleResync / _cancelResync でインクリメントし、await 後に世代チェックして即 return する。
let _resyncGen = 0;
let _rsGap = _RS_MIN_GAP;
let _rsLastAt = 0;
let _rsBad = 0;
let _rsTight = 0; // タブから戻った直後に、厳しい許容で確認する残り回数
let _lastWaitAt = 0;
let _stallHold = false;
let _stallIdx = 0;
let _holdTimer = null;
let _holdSince = 0;

const _bothVideos = () => loaded[0] && loaded[1] && mediaType[0] === 'video' && mediaType[1] === 'video';
const _canPlay = v => !v.seeking && v.readyState >= 3;

// 再生位置が許容内に収まっているときに、音声のずれ（AAC のフレーム単位で生じる 10ms 前後のずれなど）を
// Web Audio のディレイで揃える。再生位置の同期では、1 コマ（20ms 程度）より細かいずれは直せない。
// AudioContext はユーザー操作を経たページでだけ起動する（未起動だと音が出なくなるため）。
// 位置のオフセットが背景と前景で違うときは、手動で合わせている可能性があるので補正しない
const _AL_INTERVAL = 2500;
const _AL_INTERVAL_STABLE = 10000; // 続けて同じ値が測れたら、確認の間隔を空ける
let _alLastAt = 0;
let _alBusy = false;
let _alPrev = null;
let _alStable = 0;
function _alignAudioMaybe(now) {
  if (_alBusy || now - _alLastAt < (_alStable >= 2 ? _AL_INTERVAL_STABLE : _AL_INTERVAL)) return;
  const [o1, o2] = _getOffsets();
  if (o1 !== o2) { resetAudioAlign(); return; }
  if (!isAudioGraphReady()) {
    if (!navigator.userActivation?.hasBeenActive) return;
    connectAudioElements(vid[0], vid[1]);
    return;
  }
  _alLastAt = now;
  _alBusy = true;
  alignAudio().then(lag => {
    _alStable = lag !== null && _alPrev !== null && Math.abs(lag - _alPrev) < 0.0005 ? _alStable + 1 : 0;
    _alPrev = lag;
  }).finally(() => { _alBusy = false; });
}

// 待ち合わせ（stall barrier）の解除。再生中のまま止まっていた動画を一緒に再開する
export function _clearStallHold() {
  if (!_stallHold) return;
  _stallHold = false;
  clearInterval(_holdTimer);
  _holdTimer = null;
  setCompositeSeekPending(false);
}
function _onStall(i) {
  if (!state.playing || _stallHold || _compositeSeekPending || !_bothVideos()) return;
  if (vid[i].seeking || vid[i].ended) return;
  _lastWaitAt = performance.now();
  _stallHold = true;
  _stallIdx = i;
  _holdSince = _lastWaitAt;
  setCompositeSeekPending(true); // 待っている間は合成時刻を止める
  setCompositeLastRaf(null);
  clearTimeout(_resyncTimer);
  ++_resyncGen;
  vid[1 - i].pause();
  clearInterval(_holdTimer);
  _holdTimer = setInterval(_tryReleaseHold, 100);
}
function _tryReleaseHold() {
  if (!_stallHold) return;
  const giveUp = performance.now() - _holdSince > _HOLD_TIMEOUT;
  if (!state.playing || !_bothVideos()) { _clearStallHold(); return; }
  // 止まっていた方が再生できるようになれば再開する（止めている方は、再生を始めてから読み込むので待たない）
  if (!_canPlay(vid[_stallIdx]) && !giveUp) return;
  _clearStallHold();
  const [o1, o2] = _getOffsets();
  [o1, o2].forEach((o, i) => {
    // 負のオフセットで開始を遅らせている動画は、時刻になるまで再生しない
    if (vid[i].paused && _compositeT + o >= 0) vid[i].play().catch(() => {});
  });
  _lastWaitAt = performance.now();
  _scheduleResync(_RS_SETTLE);
}
[0, 1].forEach(i => {
  vid[i].addEventListener('waiting', () => _onStall(i));
  vid[i].addEventListener('canplay', _tryReleaseHold);
});

export function _scheduleResync(initialDelay = 100) {
  clearTimeout(_resyncTimer);
  ++_resyncGen; // in-flight の _doResync を無効化
  _resyncTimer = setTimeout(_doResync, initialDelay);
}
export function _cancelResync() {
  clearTimeout(_resyncTimer);
  ++_resyncGen; // in-flight の _doResync を無効化
  _clearStallHold();
}
// 再生を始めた直後（前景の立ち上がりが遅れやすい）は、早めに確認して 1 コマ程度のずれも直す
export function _scheduleTightResync() {
  _rsTight = 3;
  _alStable = 0;
  _alLastAt = 0; // 再生を始めるたびに、音のずれも確認し直す
  _lastWaitAt = performance.now() - (_RS_SETTLE - 600);
  _scheduleResync(600);
}
// 両方の動画が再生できる状態になるまで待つ（シーク後に再生を始めて、すぐ止まるのを防ぐ）
function _waitPlayable(timeout) {
  return new Promise(res => {
    const t0 = performance.now();
    const poll = setInterval(() => {
      if ((_canPlay(vid[0]) && _canPlay(vid[1])) || performance.now() - t0 > timeout) { clearInterval(poll); res(); }
    }, 50);
  });
}
// 背景と前景の再生位置のずれ（秒。前景が進んでいれば正）。短い間に 5 回測った中央値
async function _medianDiff(o1, o2) {
  const xs = [];
  for (let i = 0; i < 5; i++) {
    xs.push(vid[1].currentTime - (vid[0].currentTime - o1 + o2));
    if (i < 4) await new Promise(res => setTimeout(res, 20));
  }
  xs.sort((a, b) => a - b);
  return xs[2];
}
export async function _doResync() {
  const _gen = ++_resyncGen;
  if (!state.playing || _compositeSeekPending) return;
  if (!_bothVideos()) return;
  // play() 直後はまだ paused のことがある → リスケジュール
  if (vid[0].paused || vid[1].paused) {
    _resyncTimer = setTimeout(_doResync, 80);
    return;
  }
  const now = performance.now();
  // 止まっている最中・止まった直後のずれは、デコード待ちの結果。直そうとしてシークすると悪化するので判定しない
  if (!(_canPlay(vid[0]) && _canPlay(vid[1])) || now - _lastWaitAt < _RS_SETTLE) {
    _rsBad = 0;
    _resyncTimer = setTimeout(_doResync, 400);
    return;
  }

  const [o1, o2] = _getOffsets();
  // currentTime は 20ms 刻みで揺れるので、短い間に何回か測った中央値で判断する
  const diff = await _medianDiff(o1, o2);
  if (_gen !== _resyncGen) return;

  // タブから戻った直後は、1 コマ程度のずれも直す（続けて確認せず、間隔も気にしない）。揃うまで数回まで繰り返す
  const tight = _rsTight > 0;
  if (tight) _rsTight--;

  if (Math.abs(diff) <= (tight ? _RS_TOL_TIGHT : _RS_TOL)) {
    _rsBad = 0;
    _rsTight = 0;
    if (now - _rsLastAt > _RS_QUIET) _rsGap = _RS_MIN_GAP;
    // playbackRate が残っていた場合に備えてリセット
    [0, 1].forEach(i => { vid[i].playbackRate = 1.0; });
    _alignAudioMaybe(now);
    _resyncTimer = setTimeout(_doResync, 1000);
    return;
  }
  // 小さなずれは、続けて 2 回確認してから直す（一過性のずれでシークしない）
  if (!tight && Math.abs(diff) < _RS_BIG && ++_rsBad < 2) {
    _resyncTimer = setTimeout(_doResync, 300);
    return;
  }
  // 直した直後にまた必要になる場合は、間隔を空ける
  const wait = _rsLastAt + _rsGap - now;
  if (!tight && wait > 0) {
    _resyncTimer = setTimeout(_doResync, Math.max(300, wait));
    return;
  }
  _rsBad = 0;
  _alStable = 0; // 直すと音のずれも変わるので、次の確認を早める
  if (!tight) _rsGap = Math.min(_RS_MAX_GAP, _rsGap * 2);
  _rsLastAt = now;

  // 先行している方を、ずれの分だけ止めて待つ（シークしないので、デコードをやり直さず軽い）。
  // 再開は止めた分より少し遅れる傾向があるので、10ms 短めに待つ
  if (Math.abs(diff) <= _RS_NUDGE_MAX) {
    const lead = diff > 0 ? 1 : 0;
    vid[lead].pause();
    await new Promise(res => setTimeout(res, Math.max(10, Math.abs(diff) * 1000 - 10)));
    if (state.playing) vid[lead].play().catch(() => {});
    if (_gen !== _resyncGen) return;
    _lastWaitAt = performance.now();
    _resyncTimer = setTimeout(_doResync, _RS_SETTLE);
    return;
  }

  // 大きなずれは、手動リシンクと同じ方式（両動画ポーズ → 必要な方をシーク → 両方が再生できるのを待つ → 同時再生）。
  // playbackRate 補正は音声フェイザー・視覚スタッターの原因になるため使用しない。
  _playDelayTimers.forEach(t => clearTimeout(t));
  _playDelayTimers.length = 0;
  setCompositeLastRaf(null);
  setCompositeSeekPending(true);
  vid[0].pause();
  vid[1].pause();
  const T = _compositeT;
  [0, 1].forEach(i => {
    const o = i === 0 ? o1 : o2;
    const vt = Math.max(0, Math.min(vid[i].duration || 0, T + o));
    if (Math.abs(vid[i].currentTime - vt) >= 0.003) vid[i].currentTime = vt;
  });
  await _waitPlayable(_RS_READY_TIMEOUT);
  if (_gen !== _resyncGen) {
    setCompositeSeekPending(false);
    if (state.playing) { vid[0].play().catch(() => {}); vid[1].play().catch(() => {}); }
    return;
  }
  setCompositeSeekPending(false);
  if (!state.playing) return;
  [0, 1].forEach(i => { vid[i].playbackRate = 1.0; });
  [o1, o2].forEach((o, i) => {
    if (T + o < 0) {
      _playDelayTimers.push(setTimeout(() => { if (state.playing) vid[i].play().catch(() => {}); }, -(T + o) * 1000));
    } else {
      vid[i].play().catch(() => {});
    }
  });
  _lastWaitAt = performance.now();
  // 再生を始めて落ち着いてから、残差を確認する
  _resyncTimer = setTimeout(_doResync, _RS_SETTLE);
}

// タブから戻ったとき（動画をタブの非表示で止めていたとき）の再開。
// 止めている間に 2 本の位置が 1 コマ程度ずれていることがあるので、止めたまま前景を背景に合わせてから、
// 両方が再生できる状態になるのを待って同時に再生する。背景は動かさないので、位置が飛ばない
let _resumeGen = 0;
export async function resumeAfterHidden() {
  if (!state.playing || document.hidden) return;
  _cancelResync();
  _playDelayTimers.forEach(t => clearTimeout(t));
  _playDelayTimers.length = 0;
  const gen = ++_resumeGen;
  setCompositeLastRaf(null);
  setCompositeSeekPending(true);
  const [o1, o2] = _getOffsets();
  vid.forEach((v, i) => { if (loaded[i] && mediaType[i] === 'video') v.pause(); });
  if (_bothVideos()) {
    const t1 = Math.max(0, Math.min(vid[1].duration || 0, vid[0].currentTime - o1 + o2));
    if (Math.abs(vid[1].currentTime - t1) >= 0.003) vid[1].currentTime = t1;
    await _waitPlayable(_RS_READY_TIMEOUT);
  }
  if (gen !== _resumeGen) return; // さらに新しい再開が始まった
  setCompositeSeekPending(false);
  if (!state.playing || document.hidden) return;
  const T = loaded[0] && mediaType[0] === 'video' ? vid[0].currentTime - o1 : _compositeT;
  [o1, o2].forEach((o, i) => {
    if (!loaded[i] || mediaType[i] !== 'video') return;
    if (T + o < 0) {
      _playDelayTimers.push(setTimeout(() => { if (state.playing) vid[i].play().catch(() => {}); }, -(T + o) * 1000));
    } else {
      vid[i].play().catch(() => {});
    }
  });
  _scheduleTightResync();
}
window.addEventListener('focus', () => {
  if (state.playing) _scheduleResync(80);
});

// --- スライダー ---
export function updateSliderFill(el) {
  const min = parseFloat(el.min) || 0;
  const max = parseFloat(el.max) || 100;
  const pct = ((parseFloat(el.value) - min) / (max - min)) * 100;
  el.style.setProperty('--fill', `${pct}%`);
}

export function _getOffsets() {
  return [
    parseFloat(elOffset0.value) || 0,
    parseFloat(elOffset1.value) || 0,
  ];
}

// マスクのD&D overlay をS.maskに合わせて同期（canvas buffer座標 → CSS %）
// syncMaskDropOverlay: 値が変化した時だけDOMを更新 (毎フレーム style書き込みを避ける)
export function syncMaskDropOverlay() {
  const cw = canvas.width, ch = canvas.height;
  const { x, y, w, h, shape } = state.mask;
  const left   = `${x / cw * 100}%`;
  const top    = `${y / ch * 100}%`;
  const width  = `${w / cw * 100}%`;
  const height = `${h / ch * 100}%`;
  const br     = shape === 'circle' ? '50%' : '4px';
  const c = _maskOverlayCache;
  if (c.left !== left)         { maskDropOverlay.style.left         = left;   c.left = left; }
  if (c.top !== top)           { maskDropOverlay.style.top          = top;    c.top = top; }
  if (c.width !== width)       { maskDropOverlay.style.width        = width;  c.width = width; }
  if (c.height !== height)     { maskDropOverlay.style.height       = height; c.height = height; }
  if (c.borderRadius !== br)   { maskDropOverlay.style.borderRadius = br;     c.borderRadius = br; }
}

// スマホ・メガネ・ハートは形の比率が決まっているので、縦横比ロックは常に ON で解除できない
// （OFF にしても箱だけが変わって、中の形とずれる）。それ以外は、ユーザーが選んだ ON/OFF をそのまま使う
export const _arLockForced = () => state.mask.shape === 'phone' || state.mask.shape === 'glasses' || state.mask.shape === 'heart';

export function _updateArLockBtn() {
  const btn = document.getElementById('arLockBtn');
  const forced = _arLockForced();
  state.arLock = forced || state.arLockUser;
  btn.classList.toggle('active', state.arLock);
  btn.classList.toggle('disabled', forced);
  btn.innerHTML = `<i data-lucide="${state.arLock ? 'lock' : 'lock-open'}"></i>`;
  btn.title = t(forced ? 'ar-lock-fixed' : state.arLock ? 'ar-lock' : 'ar-unlock');
  lucide.createIcons();
}
document.getElementById('arLockBtn').addEventListener('click', () => {
  if (_arLockForced()) return;
  state.arLockUser = !state.arLockUser;
  _updateArLockBtn();
});

export function _updateZoomLockBtn() {
  const btn = document.getElementById('zoomLockBtn');
  btn.classList.toggle('active', state.zoomLock);
  btn.innerHTML = `<i data-lucide="${state.zoomLock ? 'lock' : 'lock-open'}"></i>`;
  btn.title = t(state.zoomLock ? 'zoom-lock' : 'zoom-unlock');
  lucide.createIcons();
}
document.getElementById('zoomLockBtn').addEventListener('click', () => {
  state.zoomLock = !state.zoomLock;
  _updateZoomLockBtn();
});

// アンカーモード解除時、アンカー ON 前の zoomLock 状態を復元する
export function _restoreZoomLockAfterFgFixed() {
  if (state.zoomLockBeforeFgFixed === null) return;
  state.zoomLock = state.zoomLockBeforeFgFixed;
  state.zoomLockBeforeFgFixed = null;
  _updateZoomLockBtn();
}

export function _updateFgFixedBtn() {
  const isPhone = state.mask.shape === 'phone';
  // phone 以外のときは fgFixed を解除
  if (!isPhone && state.fgFixed) {
    state.fgFixed = false;
    _restoreZoomLockAfterFgFixed();
  }
  // X/Y スライダーはアンカーモード（fgFixed ON）時のみ表示
  document.getElementById('fgPinXRow').style.display = state.fgFixed ? '' : 'none';
  document.getElementById('fgPinYRow').style.display = state.fgFixed ? '' : 'none';
  document.getElementById('fgPinLerpRow').style.display = state.fgFixed ? '' : 'none';
  document.getElementById('fgPinOpacityRow').style.display = state.fgFixed ? '' : 'none';
  // ズームスライダーはアンカーモードでも操作可能（zoomLock で連動制御）
  elMaskZoom.disabled = false;
  document.getElementById('maskZoomVal').disabled = false;
  // 錨アイコンはアンカーモード (fgFixed) の ON/OFF を反映
  const btn = document.getElementById('fgFixedBtn');
  btn.classList.toggle('active', state.fgFixed);
  btn.title = t('fg-anchor-show');
}

// ズームロック ON 時、マスク幅の変化率に比例して maskZoom を追従させる
export function _syncZoomToMaskScale(oldW, newW) {
  if (!state.zoomLock || oldW <= 0 || Math.abs(oldW - newW) < 0.5) return;
  const ratio = newW / oldW;
  const curZoom = parseFloat(elMaskZoom.value);
  const newZoom = Math.min(5, Math.max(0.1, parseFloat((curZoom * ratio).toFixed(2))));
  elMaskZoom.value = newZoom;
  document.getElementById('maskZoomVal').value = newZoom % 1 === 0 ? `${Math.round(newZoom)}` : newZoom.toFixed(2);
  updateSliderFill(elMaskZoom);
}

// --- プログレスバー ---
export function fmtTime(sec, forceHours = false) {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return (h > 0 || forceHours)
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
}

// 毎フレーム呼ばれるため、表示が変わるときだけ DOM を書く（毎フレーム書くとレイアウトと再描画が走り、再生や操作がカクつく）
let _progQ = -1;
let _progLabel = '';
export function updateProgress() {
  const refDur = (loaded[0] && mediaType[0] === 'video' && vid[0].duration) ? vid[0].duration
               : (loaded[1] && mediaType[1] === 'video' && vid[1].duration) ? vid[1].duration : 0;
  if (!refDur) return;
  const pct = Math.min(1, Math.max(0, _compositeT / refDur));
  const q = Math.round(pct * 2000); // 0.05% 刻み（バー幅 1000px でも 0.5px 未満）
  if (q !== _progQ) {
    _progQ = q;
    elProgressFill.style.transform = `scaleX(${q / 2000})`;
    elProgressThumb.style.left = `${q / 20}%`;
  }
  const useHours = refDur >= 3600;
  const label = `${fmtTime(Math.min(_compositeT, refDur), useHours)} / ${fmtTime(refDur, useHours)}`;
  if (label !== _progLabel) {
    _progLabel = label;
    elTimeLabel.textContent = label;
  }
}

export function _showDelPopup(anchorBtn, msg, onConfirm, okClass) {
  document.querySelectorAll('.preset-del-popup').forEach(p => p.remove());
  const popup = document.createElement('div');
  popup.className = 'preset-del-popup';
  const msgEl = document.createElement('span');
  msgEl.className = 'preset-del-popup-msg';
  msgEl.textContent = msg;
  const btnRow = document.createElement('div');
  btnRow.className = 'preset-del-popup-btns';
  const okBtn = document.createElement('button');
  okBtn.className = 'preset-del-popup-ok' + (okClass ? ' ' + okClass : '');
  okBtn.textContent = t(okClass === 'preset-del-popup-ok--save' ? 'preset-save-confirm-btn' : 'del-confirm-btn');
  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'preset-del-popup-cancel';
  cancelBtn.textContent = t('del-cancel-btn');
  btnRow.append(okBtn, cancelBtn);
  popup.append(msgEl, btnRow);
  document.body.appendChild(popup);
  const rect = anchorBtn.getBoundingClientRect();
  const pw = popup.offsetWidth, ph = popup.offsetHeight;
  let left = rect.right - pw;
  let top = rect.bottom + 4;
  if (left < 4) left = 4;
  if (top + ph > window.innerHeight - 4) top = rect.top - ph - 4;
  popup.style.left = left + 'px';
  popup.style.top = top + 'px';
  const close = () => popup.remove();
  okBtn.addEventListener('click', e => { e.stopPropagation(); close(); onConfirm(); });
  cancelBtn.addEventListener('click', e => { e.stopPropagation(); close(); });
  setTimeout(() => {
    const outside = e => { if (!popup.contains(e.target)) { close(); document.removeEventListener('click', outside, true); } };
    document.addEventListener('click', outside, true);
  }, 0);
}

export let _hintStatePrev = '';        // render.js のヒント状態キャッシュ
export let _isDraggingPreset = false;  // media.js の dragover 判定用
export let _f2Target = null;           // { type: 'folder'|'preset', idx: number }
export let _modalOpen = false;         // モーダル開閉フラグ

export function setIsDraggingPreset(v) { _isDraggingPreset = v; }
export function setActivePresetIdx(v)  { _activePresetIdx  = v; }
export function setF2Target(v)         { _f2Target         = v; }
