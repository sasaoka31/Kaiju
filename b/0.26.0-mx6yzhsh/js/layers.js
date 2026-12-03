// レイヤーの操作(追加・グループ・複製・削除・並べ替え・結合・消去)。
// 履歴は「並び」(いちばん外の配列と、各グループの children)を前後で持つ
import { state, emit, requestRender } from './state.js';
import { Layer, Group, createCanvas, renderNodes } from './doc.js';
import { inheritClip } from './select.js';
import { say } from './messages.js';

function snapshot(doc) {
  const lists = [[doc, 'layers', [...doc.layers]]];
  const selected = new Set(state.multi), multi = [];
  doc.walk((n) => {
    if (n.isGroup) lists.push([n, 'children', [...n.children]]);
    if (n.id !== doc.activeId && selected.has(n.id)) multi.push(n.id);
  });
  return { lists, activeId: doc.activeId, multi };
}

function restore(doc, s) {
  for (const [owner, key, list] of s.lists) owner[key] = [...list];
  doc.activeId = s.activeId;
  state.multi = [...s.multi];
}

function structural(label, change, openGroup = null) {
  const doc = state.doc;
  const before = snapshot(doc);
  if (change() === false) { restore(doc, before); return; }
  const opened = openGroup && !openGroup.open ? openGroup : null;
  if (opened) opened.open = true;
  const after = snapshot(doc);
  state.multi = [...after.multi];
  state.history.push({
    label, structure: true,
    undo: () => { restore(doc, before); if (opened) opened.open = false; },
    redo: () => { restore(doc, after); if (opened) opened.open = true; },
  });
  emit('layers');
  requestRender();
}

// 用紙のすぐ上に、絵を1枚のレイヤーとして足す(怪獣メモの「前の絵を下に敷く」。元に戻せる)
export function addUnderlayLayer(canvas, name) {
  structural(name + 'を下に敷く', () => {
    const doc = state.doc, layer = new Layer(doc.w, doc.h, name);
    layer.ctx.drawImage(canvas, 0, 0);
    doc.layers.splice(doc.layers.findIndex((l) => l.paper) + 1, 0, layer);
  });
}

export function addLayer() {
  const doc = state.doc, g = doc.active;
  // 下にクリップしているレイヤーの間に作ったときは、新しいレイヤーも下にクリップする
  structural('新規レイヤー', () => {
    if (!g?.isGroup) { inheritClip(doc, doc.addLayer(doc.nextName())); return; }
    // グループを選んでいるときは、その中のいちばん上に足す
    const layer = new Layer(doc.w, doc.h, doc.nextName());
    g.children.push(layer);
    doc.activeId = layer.id;
  }, g?.isGroup ? g : null);
}

// 選んでいるレイヤー(まとめて選んでいれば、その全部)。下 → 上の順
export function selectedNodes() {
  const doc = state.doc, ids = new Set([doc.activeId, ...state.multi]);
  const out = [];
  doc.walk((n) => { if (ids.has(n.id)) out.push(n); });
  return out;
}

// グループごと操作する中身は、個別に選ばれていても一度だけ扱う。
function selectedRoots(doc, nodes) {
  const descendants = new Set();
  for (const n of nodes) {
    if (n.isGroup) doc.walk((child) => descendants.add(child), n.children);
  }
  return [...new Set(nodes)].filter((n) => !descendants.has(n));
}

// いちばん上にある選択項目と同じ並びに、新しいグループを置く。
export function groupLayer() {
  const doc = state.doc, nodes = selectedRoots(doc, selectedNodes().filter((n) => !n.paper));
  if (!nodes.length) { say('paperNoGroup'); return; }
  structural('グループにする', () => {
    const g = new Group(doc.nextName('グループ'));
    const top = nodes[nodes.length - 1];
    const at = doc.place(top);
    g.clip = nodes[0].clip; // クリッピングは、グループの方に引き継ぐ(グループごと下にクリップされる)
    at.list.splice(at.index, 0, g);
    for (const n of nodes) { const from = doc.place(n); from.list.splice(from.index, 1); }
    g.children = nodes;
    doc.activeId = g.id;
    state.multi = [];
  });
}

// グループをほどく(中身を、グループのあった所に出す)
export function ungroupLayer() {
  const doc = state.doc, g = doc.active;
  if (!g?.isGroup) { say('needGroup'); return; }
  structural('グループを解除', () => {
    const at = doc.place(g);
    at.list.splice(at.index, 1, ...g.children);
    doc.activeId = (g.children[g.children.length - 1] || at.list[Math.max(0, at.index - 1)] || at.parent)?.id;
    if (!doc.activeId) return false;
  });
}

export function duplicateLayer() {
  const n = state.doc.active;
  if (n) structural('複製', () => {
    const copy = n.clone(n.name + ' のコピー');
    // 怪獣便の印は、グループごとの複製でも納品から除外できるようにする。
    const copyReview = (source, target) => {
      if (source.binReview) target.binReview = true;
      if (source.binRef) {
        delete target.binRef; delete target.binRefKey;
        target.locked = false; target.opacity = 1; target.visible = true;
      }
      if (source.isGroup) source.children.forEach((child, i) => copyReview(child, target.children[i]));
    };
    copyReview(n, copy);
    state.doc.addLayer(null, copy);
  });
}

// 下絵の表示濃度・ロックを引き継がず、現在の画素を普通の絵にする。
export function copyReferenceLayer(source, name, flipped = false) {
  let copy;
  structural(flipped ? '反転して絵にする' : '絵にする', () => {
    const doc = state.doc;
    copy = new Layer(doc.w, doc.h, `${name} から${flipped ? '(反転)' : ''}`);
    if (flipped) { copy.ctx.translate(doc.w, 0); copy.ctx.scale(-1, 1); }
    copy.ctx.drawImage(source.canvas, 0, 0);
    copy.ctx.setTransform(1, 0, 0, 1, 0, 0);
    doc.layers.push(copy);
    doc.activeId = copy.id;
    state.multi = [];
  });
  return copy;
}

export function deleteLayer() {
  const doc = state.doc, nodes = selectedRoots(doc, selectedNodes());
  if (!nodes.length) return;
  if (nodes.some((n) => n.locked)) { say('layerLocked'); return; }
  let leaves = 0;
  for (const n of nodes) doc.walk((x) => { if (!x.isGroup) leaves++; }, n.isGroup ? n.children : [n]);
  if (doc.leafCount - leaves < 1) { say('lastLayer'); return; }
  structural('削除', () => {
    let next = null;
    for (const n of nodes) {
      const at = doc.place(n);
      at.list.splice(at.index, 1);
      next = at.list[Math.max(0, at.index - 1)] || at.parent || doc.layers[doc.layers.length - 1];
    }
    doc.activeId = (doc.find(next?.id) || doc.layers[doc.layers.length - 1]).id;
    state.multi = [];
  });
}

// 上(dir = 1)・下(dir = -1)へ。となりが開いているグループなら中に入り、グループの端からは外に出る
export function moveLayer(dir) {
  const doc = state.doc, n = doc.active;
  if (!n) return;
  const at = doc.place(n);
  const j = at.index + dir;
  const out = j < 0 || j >= at.list.length;
  if (out && !at.parent) return;
  structural('順番', () => {
    at.list.splice(at.index, 1);
    if (out) {
      // グループの外へ: グループのすぐ上か下
      const up = doc.place(at.parent);
      up.list.splice(up.index + (dir > 0 ? 1 : 0), 0, n);
      return;
    }
    const next = at.list[dir > 0 ? at.index : at.index - 1]; // 抜いたあとの、となり
    if (next.isGroup && next.open && !n.paper) {
      if (dir > 0) next.children.unshift(n); // 上のグループの、いちばん下に入る
      else next.children.push(n); // 下のグループの、いちばん上に入る
    } else {
      at.list.splice(j, 0, n);
    }
  });
}

// 下のレイヤーと結合(見た目どおりに1枚にする)。グループを選んでいるときは、グループを1枚のレイヤーにする
export function mergeDown() {
  const doc = state.doc, top = doc.active;
  if (!top) return;
  const at = doc.place(top);
  // 直しの印を絵に焼き込むと、納品から除けなくなる。
  const hasFlag = (n, flag) => n && (n[flag] || n.children?.some((child) => hasFlag(child, flag)));
  const mergingHas = (flag) => hasFlag(top, flag) || (!top.isGroup && hasFlag(at.list[at.index - 1], flag));
  if (mergingHas('binRef')) { say('binRefMerge'); return; }
  if (mergingHas('binReview')) { say('binReviewMerge'); return; }
  if (top.locked || at.list[at.index - 1]?.locked) { say('layerLocked'); return; }
  if (top.isGroup) {
    structural('グループを結合', () => {
      const m = new Layer(doc.w, doc.h, top.name);
      Object.assign(m, { opacity: top.opacity, blend: top.blend, visible: top.visible, clip: top.clip });
      renderNodes(m.ctx, doc, top.children);
      at.list.splice(at.index, 1, m);
      doc.activeId = m.id;
    });
    return;
  }
  const below = at.list[at.index - 1];
  if (!below) { say('noBelow'); return; }
  if (below.isGroup) { say('noMergeGroup'); return; }
  structural('下のレイヤーと結合', () => {
    const m = new Layer(doc.w, doc.h, below.name);
    Object.assign(m, { blend: below.blend, clip: below.clip, visible: below.visible, paper: below.paper });
    // 土台にクリップしているレイヤーは、画面と同じ重ね方で結合する(土台の描いてある範囲だけが残る)
    const clipped = top.clip && !below.clip;
    if (clipped) renderNodes(m.ctx, doc, [{ canvas: below.canvas, opacity: below.opacity, blend: 'normal', visible: true }, top]);
    else {
      m.ctx.globalAlpha = below.opacity;
      m.ctx.drawImage(below.canvas, 0, 0);
    }
    if (!clipped && top.visible) {
      m.ctx.globalAlpha = top.opacity;
      m.ctx.globalCompositeOperation = top.blend === 'normal' ? 'source-over' : top.blend === 'add' ? 'lighter' : top.blend;
      m.ctx.drawImage(top.canvas, 0, 0);
    }
    m.ctx.globalAlpha = 1;
    m.ctx.globalCompositeOperation = 'source-over';
    at.list.splice(at.index - 1, 2, m);
    doc.activeId = m.id;
  });
}

// レイヤーの中身を消す(Delete)
export function clearLayer() {
  const doc = state.doc, l = doc.active;
  if (!l) return;
  if (l.isGroup) { say('noClearGroup'); return; }
  if (l.locked) { say('layerLocked'); return; }
  const before = createCanvas(doc.w, doc.h);
  before.getContext('2d').drawImage(l.canvas, 0, 0);
  // 選択範囲があれば、その中だけを消す
  const sel = state.selection;
  const clear = () => {
    if (!sel) { l.ctx.clearRect(0, 0, doc.w, doc.h); return; }
    l.ctx.globalCompositeOperation = 'destination-out';
    l.ctx.drawImage(sel.mask, 0, 0);
    l.ctx.globalCompositeOperation = 'source-over';
  };
  clear();
  state.history.push({
    label: 'レイヤーを消去', layer: l,
    undo: () => { l.ctx.globalCompositeOperation = 'copy'; l.ctx.drawImage(before, 0, 0); l.ctx.globalCompositeOperation = 'source-over'; },
    redo: clear,
  });
  requestRender();
}

// キャンバスを、rect の範囲に切り抜く(全部のレイヤー。元に戻せる)
export function cropDoc(rect) {
  const doc = state.doc;
  const x = Math.max(0, Math.round(rect.x)), y = Math.max(0, Math.round(rect.y));
  const w = Math.min(doc.w, Math.round(rect.x + rect.w)) - x, h = Math.min(doc.h, Math.round(rect.y + rect.h)) - y;
  if (w < 2 || h < 2 || (w === doc.w && h === doc.h)) return false;
  return changeDocSize(w, h, -x, -y, { crop: true });
}

export function resizeDoc(w, h, anchorX, anchorY) {
  const doc = state.doc;
  if (w === doc.w && h === doc.h) return false;
  const dx = Math.trunc((w - doc.w) * anchorX), dy = Math.trunc((h - doc.h) * anchorY);
  return changeDocSize(w, h, dx, dy, { crop: false });
}

// 用紙の色は画像に入っている。四隅で最も多い色を、新しくできた余白に使う。
function paperColor(layer) {
  const right = layer.canvas.width - 1, bottom = layer.canvas.height - 1;
  const colors = new Map();
  for (const [x, y] of [[0, 0], [right, 0], [0, bottom], [right, bottom]]) {
    const [r, g, b, a] = layer.ctx.getImageData(x, y, 1, 1).data;
    const color = `rgba(${r},${g},${b},${a / 255})`;
    colors.set(color, (colors.get(color) || 0) + 1);
  }
  return [...colors].sort((a, b) => b[1] - a[1])[0][0];
}

function changeDocSize(w, h, dx, dy, { crop }) {
  const doc = state.doc;
  const shot = (cw, ch, make) => {
    const s = { w: cw, h: ch, canvas: new Map(), text: new Map(), guides: null };
    doc.walk((n) => { if (!n.isGroup) { s.canvas.set(n, make(n)); s.text.set(n, n.text); } });
    return s;
  };
  const before = shot(doc.w, doc.h, (n) => n.canvas);
  before.guides = doc.guides;
  const after = shot(w, h, (n) => {
    const c = createCanvas(w, h), ctx = c.getContext('2d');
    if (!crop && n.paper && (w > doc.w || h > doc.h)) {
      ctx.fillStyle = paperColor(n);
      ctx.fillRect(0, 0, w, h);
      // 元の用紙に描いた絵や透明な部分はそのまま移す。
      ctx.clearRect(dx, dy, doc.w, doc.h);
    }
    ctx.drawImage(n.canvas, dx, dy);
    return c;
  });
  after.guides = doc.guides.map((g) => ({ ...g, pos: g.pos + (g.axis === 'x' ? dx : dy) }));
  if (crop) after.guides = after.guides.filter((g) => g.pos >= 0 && g.pos <= (g.axis === 'x' ? w : h));
  for (const [n, t] of before.text) after.text.set(n, t ? { ...t, x: t.x + dx, y: t.y + dy } : null);
  const apply = (s) => {
    doc.w = s.w;
    doc.h = s.h;
    for (const [n, c] of s.canvas) { n.canvas = c; n.ctx = c.getContext('2d'); n.text = s.text.get(n); }
    doc.resetWork();
    doc.guides = s.guides;
    state.selection = null;
    state.selectDraft = null;
    state.maskMode = null;
    state.crop = null;
    state.stroke = null;
    state.lastPoint = null;
    state.cloneSrc = state.cloneOff = null;
    emit('selection');
    emit('mask');
    emit('crop');
    emit('title');
    state.view.fit();
  };
  apply(after);
  state.history.push({ label: crop ? '切り抜き' : 'キャンバスの大きさ', structure: true, undo: () => apply(before), redo: () => apply(after) });
  emit('layers');
  requestRender();
  return true;
}

// 表示とクリッピングの切り替えは履歴に残す。
export function setLayerProp(layer, key, value) {
  const undoable = key === 'visible' || key === 'clip';
  const before = layer[key];
  if (undoable && before === value) return;
  layer[key] = value;
  if (undoable) {
    state.history.push({
      label: key === 'visible' ? '表示の切り替え' : 'クリッピングの切り替え',
      structure: true,
      undo: () => { layer[key] = before; },
      redo: () => { layer[key] = value; },
    });
  } else {
    state.dirty = true;
  }
  emit('layers');
  if (!undoable) {
    emit('title');
    requestRender();
  }
}

// 自分や中身を移動先にすると、移動先も現在の並びから外れてしまう。
export function canMoveNodes(nodes, target, where) {
  if (!target || (where === 'into' && !target.isGroup) || (where === 'below' && target.paper)) return false;
  const moving = nodes.filter((n) => !n.paper);
  const containsTarget = (n) => n === target || (n.isGroup && n.children.some(containsTarget));
  return moving.length > 0 && !moving.some(containsTarget);
}

// レイヤーをつかんで動かす(一覧でのドラッグ)。nodes を、target のすぐ上('above')・すぐ下('below')・グループの中('into')へ
export function moveNodes(nodes, target, where) {
  const doc = state.doc;
  nodes = selectedRoots(doc, nodes.filter((n) => !n.paper));
  if (!canMoveNodes(nodes, target, where)) return;
  const at = doc.place(target);
  const sources = nodes.map((n) => doc.place(n));
  if (!at || sources.some((from) => !from)) return;
  const into = where === 'into';
  structural('順番', () => {
    nodes.forEach((n, i) => {
      const { list } = sources[i];
      list.splice(list.indexOf(n), 1);
    });
    if (into) target.children.push(...nodes);
    else at.list.splice(at.list.indexOf(target) + (where === 'above' ? 1 : 0), 0, ...nodes);
  }, into ? target : null);
}

// レイヤーを選ぶ。add = true なら、今の選択に足す(まとめて選ぶ)
export function setActive(id, add = false) {
  const doc = state.doc;
  if (add) {
    const ids = new Set([doc.activeId, ...state.multi]);
    ids.add(id);
    state.multi = [...ids].filter((x) => x !== id);
  } else {
    state.multi = [];
  }
  doc.activeId = id;
  emit('layers');
}
