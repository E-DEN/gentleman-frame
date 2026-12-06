// spectrum.js — Web Audio API スペクトラム解析

let _audioCtx  = null;
let _analyser  = null;
let _dataArray = null;
// スロット別 GainNode。vid[i].volume / vid[i].muted を触らずにミュートを制御する。
// GainNode.gain = 0 でも audio pipeline は停止しないため currentTime がズレない。
const _gainNodes = [null, null];
// 音声のずれの補正（alignAudio）用。スロットごとのディレイと、ディレイ前の音を取り出す解析ノード
const _delayNodes = [null, null];
const _tapNodes = [null, null];
const _AL_MAX_LAG = 0.06;  // この秒数までのずれを補正する（それ以上は動画の再生位置の同期が直す）
const _AL_FFT = 16384;
const _AL_DECIM = 4;       // 相互相関は 1/4 に間引いた音で測る（負荷を下げる）
let _alMiss = 0;

const FFT_SIZE = 2048; // 1024 bins

// マスター出力のオーディオフィルター。gain → filter → analyser → destination の順で、
// スペクトラム表示もフィルター後の音を使う
let _filter = null;
const _afParams = { type: 'off', freq: 1000, q: 0.7071 };

function _applyFilterParams(immediate) {
  if (!_filter) return;
  // off は allpass で素通し（ノードの付け外しによるクリックノイズを避ける）
  _filter.type = _afParams.type === 'off' ? 'allpass' : _afParams.type;
  if (immediate) {
    _filter.frequency.value = _afParams.freq;
    _filter.Q.value = _afParams.q;
  } else {
    const t = _audioCtx.currentTime;
    _filter.frequency.setTargetAtTime(_afParams.freq, t, 0.02);
    _filter.Q.setTargetAtTime(_afParams.q, t, 0.02);
  }
}

// type: 'off' | 'lowpass' | 'highpass' | 'bandpass'。未接続なら値だけ保持し、接続時に適用する
export function setAudioFilter(type, freq, q) {
  Object.assign(_afParams, { type, freq, q });
  _applyFilterParams(false);
}

function _ensureCtx() {
  if (_audioCtx) return;
  _audioCtx = new AudioContext();
  _analyser = _audioCtx.createAnalyser();
  _analyser.fftSize             = FFT_SIZE;
  _analyser.smoothingTimeConstant = 0.82;
  _analyser.minDecibels         = -90;
  _analyser.maxDecibels         = -10;
  _dataArray = new Uint8Array(_analyser.frequencyBinCount);
  _filter = _audioCtx.createBiquadFilter();
  _applyFilterParams(true);
  _filter.connect(_analyser);
  _analyser.connect(_audioCtx.destination);
}

function _connectVideo(v, i) {
  if (!v || v._specConnected) return;
  try {
    const source = _audioCtx.createMediaElementSource(v);
    const gain   = _audioCtx.createGain();
    gain.gain.value = 1.0;
    // 2 本の音声のずれの補正用ディレイ（先行している方だけ遅らせる）と、ずれを測るための解析ノード
    const delay = _audioCtx.createDelay(_AL_MAX_LAG);
    const tap = _audioCtx.createAnalyser();
    tap.fftSize = _AL_FFT;
    tap.smoothingTimeConstant = 0;
    _gainNodes[i]   = gain;
    _delayNodes[i]  = delay;
    _tapNodes[i]    = tap;
    source.connect(gain);
    source.connect(tap);
    gain.connect(delay);
    delay.connect(_filter);
    v._specConnected = true;
  } catch (_) {}
}

// vid[0]/vid[1] をオーディオグラフに接続する
// スペクトラム選択時 & ミュートボタン初回クリック時に呼ぶ（ユーザー操作内で呼ぶこと）
export function connectAudioElements(v0, v1) {
  _ensureCtx();
  if (_audioCtx.state === 'suspended') _audioCtx.resume();
  _connectVideo(v0, 0);
  _connectVideo(v1, 1);
}

// スロット i のミュート GainNode を設定する。未接続なら false を返す
export function setMuteGain(i, muted) {
  if (!_gainNodes[i]) return false;
  _gainNodes[i].gain.value = muted ? 0 : 1;
  return true;
}

// スワップ時にスロット割り当てを入れ替える
export function swapGainNodes() {
  for (const a of [_gainNodes, _delayNodes, _tapNodes]) [a[0], a[1]] = [a[1], a[0]];
}

export function isAudioGraphReady() {
  return !!(_audioCtx && _tapNodes[0] && _tapNodes[1]);
}

export function resetAudioAlign() {
  _alMiss = 0;
  if (isAudioGraphReady()) _setAlignDelay(0);
}

function _setAlignDelay(lagSec) {
  const t = _audioCtx.currentTime;
  // lagSec > 0: スロット 1 の音が遅れている → スロット 0 を遅らせる
  const d0 = Math.max(0, Math.min(_AL_MAX_LAG, lagSec));
  const d1 = Math.max(0, Math.min(_AL_MAX_LAG, -lagSec));
  _delayNodes[0].delayTime.setTargetAtTime(d0, t, 0.03);
  _delayNodes[1].delayTime.setTargetAtTime(d1, t, 0.03);
}

// ディレイ前の 2 本の音を比べ、スロット 1 がスロット 0 より何秒遅れているかを測る（相関が低い・無音なら null）
function _measureAudioLag() {
  const n = _AL_FFT, sr = _audioCtx.sampleRate;
  const b0 = new Float32Array(n), b1 = new Float32Array(n);
  _tapNodes[0].getFloatTimeDomainData(b0);
  _tapNodes[1].getFloatTimeDomainData(b1);
  const m = n / _AL_DECIM, rate = sr / _AL_DECIM;
  const x0 = new Float32Array(m), x1 = new Float32Array(m);
  for (let i = 0, k = 0; i < m; i++, k += _AL_DECIM) {
    let s0 = 0, s1 = 0;
    for (let j = 0; j < _AL_DECIM; j++) { s0 += b0[k + j]; s1 += b1[k + j]; }
    x0[i] = s0; x1[i] = s1;
  }
  const maxL = Math.ceil(_AL_MAX_LAG * rate);
  const W = m - 2 * maxL - 2, start = maxL + 1;
  if (W < 256) return { silent: true };
  let e0 = 0;
  for (let i = 0; i < W; i++) e0 += x0[start + i] * x0[start + i];
  // x1 のずらした窓のエネルギーは累積和で求める
  const cum = new Float64Array(m + 1);
  for (let i = 0; i < m; i++) cum[i + 1] = cum[i] + x1[i] * x1[i];
  const e1all = cum[start + W] - cum[start];
  if (e0 < 1e-3 || e1all < 1e-3) return { silent: true };
  const cs = new Float64Array(2 * maxL + 1);
  let best = -2, bi = 0;
  for (let l = -maxL; l <= maxL; l++) {
    let s = 0;
    for (let i = 0; i < W; i++) s += x0[start + i] * x1[start + i + l];
    const e1 = cum[start + W + l] - cum[start + l];
    const c = e1 > 1e-9 ? s / Math.sqrt(e0 * e1) : -2;
    cs[l + maxL] = c;
    if (c > best) { best = c; bi = l + maxL; }
  }
  let lag = bi - maxL;
  if (Math.abs(lag) >= maxL - 1) return { lag: 0, corr: 0 }; // 探索範囲の端に出たピークは偽物の可能性が高い
  if (bi > 0 && bi < cs.length - 1) { // 放物線補間でサンプル未満まで求める
    const a = cs[bi - 1], b = cs[bi], c = cs[bi + 1], den = a - 2 * b + c;
    if (den < 0) lag += 0.5 * (a - c) / den;
  }
  return { lag: lag / rate, corr: best };
}

// 2 本の動画の音声が、再生開始のずれなどで数十 ms 以内でずれていたら、先行している方を Web Audio のディレイで遅らせて揃える。
// 動画の再生位置は触らない（シークや一時停止での同期は、1 コマ程度より細かくは合わせられないため）。
// 音の相関が低い（別の音声）ときは補正せず、ディレイを戻す。補正したずれ（秒）を返す。測れなかったときは null
export async function alignAudio() {
  if (!isAudioGraphReady()) return null;
  const xs = [];
  let seen = 0, silent = 0;
  for (let k = 0; k < 3; k++) {
    if (k) await new Promise(r => setTimeout(r, 50));
    const r = _measureAudioLag();
    if (r.silent) { silent++; continue; }
    seen++;
    if (r.corr >= 0.6) xs.push(r.lag);
  }
  if (!seen) return null; // 無音（音量 0・無音の部分）は判断しない
  if (xs.length < 2) {
    // 音が出ているのに相関が低いのが続いたら、別の音声とみなして補正を解く
    if (++_alMiss >= 2) { _setAlignDelay(0); }
    return null;
  }
  _alMiss = 0;
  xs.sort((a, b) => a - b);
  const lag = xs[xs.length >> 1];
  _setAlignDelay(Math.abs(lag) < 0.0003 ? 0 : lag);
  return lag;
}

// 現在フレームの周波数データを count 本のバー値（0〜1）で返す。未初期化なら null
// 1 フレームの間に何度も呼ばれる（マスク・枠・雨など）ため、解析（FFT）は 8ms 以内なら使い回す
let _lastFftT = -1e9;
export function getSpectrumBars(count) {
  if (!_analyser) return null;
  const now = performance.now();
  if (now - _lastFftT > 8) { _analyser.getByteFrequencyData(_dataArray); _lastFftT = now; }
  const bins   = _dataArray.length;
  const result = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    // 対数スケールマッピング（低音域を広く、高音域を狭く）
    // ただし log が圧縮されすぎる低端は i+1 で下限を保証（重複ビン防止）
    const t0 = i / count;
    const t1 = (i + 1) / count;
    const s  = Math.floor(Math.max(i + 1,     Math.pow(bins, t0)));
    const e  = Math.max(s + 1, Math.floor(Math.max(i + 2, Math.pow(bins, t1))));
    let sum = 0, n = 0;
    for (let j = s; j < Math.min(e, bins); j++) { sum += _dataArray[j]; n++; }
    result[i] = n > 0 ? sum / n / 255 : 0;
  }
  return result;
}

// バー配列にガウス空間平滑化を適用して返す（sigma: 標準偏差、0以下は無変換）
export function smoothBars(bars, sigma) {
  if (!bars || sigma <= 0) return bars;
  const n = bars.length;
  const out = new Float32Array(n);
  const r = Math.ceil(sigma * 3);
  const g = []; let ws = 0;
  for (let k = -r; k <= r; k++) { const w = Math.exp(-0.5 * k * k / (sigma * sigma)); g.push(w); ws += w; }
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let k = -r; k <= r; k++) s += bars[Math.max(0, Math.min(n - 1, i + k))] * g[k + r];
    out[i] = s / ws;
  }
  return out;
}
