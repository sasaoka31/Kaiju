// 怪獣メモ。いつもの描く画面を 300×300 のメモの紙に切り替え、送るかやめると前の絵に戻す。
// 前の絵は、レイヤー・選択中のレイヤー・取り消しの履歴・保存していない変更・表示のまま取っておく。
import { state, on, emit, requestRender } from './state.js';
import { Doc, createCanvas, composite, flatten } from './doc.js';
import { makeFolder } from './idb.js';
import { say } from './messages.js';
import { addUnderlayLayer } from './layers.js';

const SIZE = 300;
const outbox = makeFolder('kaiju-memo', 'outbox', '怪獣メモの送り待ち');
export async function listMemoOutbox() {
  const entries = [];
  for (const { name } of await outbox.list()) {
    entries.push({ id: name, kind: 'memo', payload: JSON.parse(await outbox.read(name)) });
  }
  return entries;
}
export const markMemoSent = (id) => outbox.remove(id);
export async function sendMemo(payload) {
  if (window.native?.memoSend) return window.native.memoSend({ ...payload, from: 'PC' });
  await outbox.write(payload.id, JSON.stringify({ ...payload, from: 'iPad' }));
  return { ok: true, id: payload.id, queued: true };
}

let opts = { sync: () => {}, beforeOpen: async () => true };
let bar, draft = null, previous = null, sending = false;
// draft: 書きかけのメモ { doc, undo, redo, dirty, text, id }。previous: 切り替える前の絵の一式
export const isMemoActive = () => !!draft && !!previous && state.doc === draft.doc;

const snapshot = () => ({
  doc: state.doc, filePath: state.filePath, dirty: state.dirty,
  undo: state.history.undoStack, redo: state.history.redoStack,
  selection: state.selection, multi: state.multi,
  view: state.view ? { zoom: state.view.zoom, ox: state.view.ox, oy: state.view.oy, rot: state.view.rot, flip: state.view.flip } : null,
});
function apply(s, { fit = false } = {}) {
  state.doc = s.doc; state.filePath = s.filePath; state.dirty = s.dirty;
  state.history.undoStack = s.undo; state.history.redoStack = s.redo;
  state.selection = s.selection; state.multi = s.multi;
  state.stroke = null; state.lastPoint = null;
  emit('doc');
  emit('selection');
  const v = state.view;
  if (v) {
    if (fit || !s.view) { v.flip = false; v.fit(); }
    else { Object.assign(v, s.view); emit('zoom'); }
  }
  // 履歴の onChange は「変更あり」にするので呼ばず、ボタンの表示だけ更新する。
  emit('history', 'clear');
  emit('title');
  requestRender();
}
const newDraft = () => ({ doc: new Doc(SIZE, SIZE, { background: '#ffffff' }), undo: [], redo: [], dirty: false, text: '', id: crypto.randomUUID() });

// 用紙のほかに、見えている絵があるか
function hasImage(doc) {
  let drawn = false;
  const visit = (list) => list.forEach((l) => {
    if (drawn || l.paper || !l.visible) return;
    if (l.isGroup) { visit(l.children); return; }
    const data = l.ctx.getImageData(0, 0, doc.w, doc.h).data;
    for (let i = 3; i < data.length; i += 4) if (data[i]) { drawn = true; return; }
  });
  visit(doc.layers);
  return drawn;
}

function update() {
  if (!bar) return;
  bar.hidden = !isMemoActive();
  if (bar.hidden) return;
  const text = bar.querySelector('#memo-text');
  if (text.value !== draft.text && document.activeElement !== text) text.value = draft.text;
  const busy = sending || !!state.stroke;
  bar.querySelector('#memo-send').disabled = busy || (!draft.text.trim() && !hasImage(draft.doc));
  bar.querySelector('#memo-cancel').disabled = sending;
  bar.querySelector('#memo-underlay').disabled = busy;
  text.disabled = sending;
}

export async function openMemo() {
  if (isMemoActive() || sending || state.stroke) return false;
  if (!(await opts.beforeOpen())) return false;
  previous = snapshot();
  draft ||= newDraft();
  bar.querySelector('#memo-text').value = draft.text;
  bar.querySelector('#memo-error').textContent = '';
  apply({ doc: draft.doc, filePath: null, dirty: draft.dirty, undo: draft.undo, redo: draft.redo, selection: null, multi: [], view: null }, { fit: true });
  update();
  // 帯が出て描く場所が低くなったあとで、紙を画面に合わせ直す。
  // ResizeObserver を待たず、今の高さを読み直してから fit する。
  if (state.view) { state.view.resize(); state.view.fit(); }
  return true;
}

// 前の絵に戻す。keep = 書きかけを取っておく(送ったときは捨てる)
export function leaveMemo({ keep = true } = {}) {
  if (!isMemoActive()) { previous = null; update(); return false; }
  if (keep) Object.assign(draft, { undo: state.history.undoStack, redo: state.history.redoStack, dirty: state.dirty });
  else draft = null;
  const back = previous; previous = null;
  apply(back);
  update();
  return true;
}

// 前の絵を見えているとおりに1枚にして、縦横比を保って 300×300 に収め、用紙のすぐ上に足す(元に戻せる)
export function underlayPrevious() {
  if (!isMemoActive() || sending || state.stroke) return false;
  const src = previous.doc, flat = createCanvas(src.w, src.h);
  composite(flat.getContext('2d'), src);
  const scale = Math.min(SIZE / src.w, SIZE / src.h), w = src.w * scale, h = src.h * scale;
  const fitted = createCanvas(SIZE, SIZE);
  fitted.getContext('2d').drawImage(flat, (SIZE - w) / 2, (SIZE - h) / 2, w, h);
  addUnderlayLayer(fitted, '前の絵');
  update();
  return true;
}

export async function sendCurrentMemo() {
  if (!isMemoActive() || sending || state.stroke) return false;
  const text = bar.querySelector('#memo-text'), error = bar.querySelector('#memo-error');
  draft.text = text.value;
  const image = hasImage(draft.doc);
  if (!draft.text.trim() && !image) return false;
  const payload = { app: 'Kaiju', kind: 'kaiju-memo', v: 1, id: draft.id, at: new Date().toISOString(),
    from: window.native?.memoSend ? 'PC' : 'iPad', text: draft.text, ...(image ? { png: flatten(draft.doc).toDataURL('image/png') } : {}) };
  sending = true; error.textContent = ''; update();
  try {
    const result = await sendMemo(payload);
    sending = false;
    leaveMemo({ keep: false });
    text.value = '';
    say(result.queued ? 'memoQueued' : 'memoSent');
    if (result.queued) void Promise.resolve().then(opts.sync).catch(() => {});
    return result;
  } catch (e) {
    error.textContent = e.message || String(e);
    return false;
  } finally { sending = false; update(); }
}

export function initKaijuMemo(options = {}) {
  opts = { ...opts, ...options };
  bar = document.createElement('div');
  bar.id = 'memo-quick-bar';
  bar.hidden = true;
  bar.innerHTML = '<strong>怪獣メモ</strong>'
    + '<textarea id="memo-text" rows="1" placeholder="Claude への文(今送った絵を参考にして…)" aria-label="怪獣メモの文"></textarea>'
    + '<button type="button" id="memo-underlay" title="前に描いていた絵を、縮めてメモのいちばん下に敷く(元に戻せる)">前の絵を下に敷く</button>'
    + '<button type="button" id="memo-cancel" title="書きかけを取っておいて、前の絵に戻る">やめる</button>'
    + '<button type="button" class="primary" id="memo-send" disabled>送る</button>'
    + '<span id="memo-error" role="alert"></span>';
  document.getElementById('workrow').before(bar);
  const text = bar.querySelector('#memo-text');
  text.addEventListener('input', () => { if (draft) draft.text = text.value; bar.querySelector('#memo-error').textContent = ''; update(); });

  // iPhone は、キーボードを出すときにページを上へずらし、閉じても戻さない(トップバーが隠れる)。欄から離れたら戻す
  text.addEventListener('blur', () => { if (window.scrollX || window.scrollY) window.scrollTo(0, 0); });
  bar.querySelector('#memo-underlay').onclick = underlayPrevious;
  bar.querySelector('#memo-cancel').onclick = () => { if (!sending) leaveMemo(); };
  bar.querySelector('#memo-send').onclick = sendCurrentMemo;
  let updateTimer;
  function scheduleUpdate() {
    clearTimeout(updateTimer);
    if (!isMemoActive()) return;
    updateTimer = setTimeout(() => {
      // 送れる絵か調べる読み戻しは、続けて描いている間はまとめて待つ。
      if (state.stroke) scheduleUpdate();
      else update();
    }, 250);
  }
  for (const evt of ['doc', 'layers']) on(evt, update);
  on('title', (strokeOnly) => { if (strokeOnly) scheduleUpdate(); else update(); });
  document.addEventListener('pointerup', scheduleUpdate);
  update();
}
