// 怪獣便。注文・レイヤー付きの絵・答え・納品を、番号で結び付けて IndexedDB にしまう。
import { state, on, emit, requestRender } from './state.js';
import { Doc, Layer, createCanvas, composite } from './doc.js';
import { writePsd, readPsd } from './psd.js';
import { createPadRelay } from './kaijubin-relay.js';
import { makeFolder } from './idb.js';
import { escapeHtml, isModalOpen, openModal } from './modal.js';
import { isAdjusting } from './adjust.js';
import { say } from './messages.js';
import { copyReferenceLayer } from './layers.js';
import { listMemoOutbox, markMemoSent } from './kaijumemo.js';

const folder = makeFolder('kaiju-bin', 'orders', '怪獣便の置き場');
const MAX_ITEMS = 256, MAX_SIZE = 8000;
const nonempty = (s) => typeof s === 'string' && !!s.trim();
const integer = (n, max) => Number.isSafeInteger(n) && n >= 1 && n <= max;
const isPngData = (png) => typeof png === 'string' && png.startsWith('data:image/png;base64,iVBORw0KGgo');
let env, active = null, selectedId = null, rendering = 0, busy = false;
let pending = Promise.resolve();

// app.js から既存のプロジェクト保存・復元とドキュメント切り替えを借りる。
let padRelay = null, pairCode = null, relayOpen = false;
const relayNative = () => (window.native && window.native.binRelayStatus ? window.native : null);
export function initKaijuBin(options) {
  env = options;
  // 怪獣便の道具をこの機能内で追加する。ほかの道具と同じ操作可否の検査も通す。
  const tool = window.kaiju.tool;
  window.kaiju.tool = async (name, args) => {
    if (name !== 'bin_done') return tool(name, args);
    await tool('get_state', {});
    return doneBinOrder(args || {});
  };
  initQuickDelivery();
  const native = relayNative();
  if (native) {
    // PC: iPad から中継で届いた納品を、この画面の記録にも入れる
    const waiting = [];
    let draining = false;
    const drain = () => env.safe(async () => {
      if (draining) return;
      draining = true;
      try {
        waiting.push(...await native.binRelayDrain());
        while (waiting.length) {
          const { payload, entry } = waiting[0];
          try {
            if (payload.kind === 'kaiju-bin-cancel') await applyRemoteCancellation(payload, entry);
            else await applyRemoteDelivery(payload, entry);
          } catch (e) {
            if (/終えてから/.test(e.message)) return;
            throw e;
          }
          waiting.shift();
        }
        const relayHost = document.querySelector('#kaiju-bin-body .bin-relay');
        if (relayOpen && relayHost) await renderRelay(relayHost);
      } finally { draining = false; }
    });
    native.onBinRelayRemote?.(drain);
    setInterval(() => { if (waiting.length) drain(); }, 20000);
    drain();
  } else if (!window.native) {
    // iPad(Web 版): 中継と、見えているあいだ 20 秒ごとにやり取りする
    const storage = {
      get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
      set: (k, v) => { try { localStorage.setItem(k, v); } catch {} },
      remove: (k) => { try { localStorage.removeItem(k); } catch {} },
    };
    padRelay = createPadRelay({
      storage,
      receiveOrder: (order) => receiveBinOrder(order, { fromRelay: true }),
      reviseOrder: (input) => reviseBinOrder(input, { fromRelay: true }),
      cancelOrder: (payload) => applyRemoteCancellation(payload),
      doneOrder: (payload) => applyRemoteDone(payload),
      receiveDelivery: (payload, { delivery, from, own }) => applyRemoteDelivery(payload, {
        ...payload, delivery, from,
        items: payload.items.map(({ no, name }) => ({ no, name })),
        answers: payload.answers.map(({ png, ...answer }) => answer),
      }, { web: true, own }),
      outbox: listBinOutbox,
      markSent: markBinDeliverySent,
      markCancelSent: markBinCancellationSent,
      markMemoSent,
      log: (m) => console.warn('怪獣便の中継:', m),
    });
    const tick = () => { if (document.visibilityState === 'visible' && padRelay.paired()) syncBinRelay(); };
    setInterval(tick, 20000);
    document.addEventListener('visibilitychange', tick);
    setTimeout(tick, 1500);
  }
  void env.safe(() => cleanupBinCancellations());
}
// Web 版: 届いたものを受け取り、送り待ちを送る。済んだら一覧を描き直す
export async function syncBinRelay() {
  if (!padRelay) return false;
  const ok = await padRelay.sync();
  await renderBin();
  return ok;
}
// PC: Claude から届いた注文書・やり直しを、中継の iPad の箱へ。つながっていなくても注文は PC に残る
function forwardToPad(kind, body) {
  const native = relayNative();
  if (!native) return;
  native.binRelaySend(kind, body).catch((e) => say('binRelaySendFailed', { reason: e.message || String(e) }));
}
export const isBinBusy = () => busy;
export const isBinItem = () => !!active && active.doc === state.doc;
export const binItemName = () => isBinItem() ? active.name : null;

// 描画場所を覆わず、上のバーとキャンバスの間に納品の入口を置く。
let quickBar, quickPending = false, autoSaveTimer;
const canvasPointers = new Set();
const saveBlocked = () => !!state.stroke || isAdjusting() || isModalOpen() || canvasPointers.size > 0;
function updateQuickDelivery() {
  quickBar.hidden = !isBinItem();
  const info = quickBar.querySelector('[data-bin-info]');
  const text = isBinItem() ? [active.name, active.note, active.revisionComment && `Claude: ${active.revisionComment}`,
    ...active.refs.map((name) => `下絵: ${name}`),
    '下絵の「絵にする」「反転して絵にする」で、下絵をもとに描き始めたり、そのまま納品したりできます'].filter(Boolean).join(' / ') : '';
  if (info.textContent !== text) {
    const name = binItemName() || '';
    info.querySelector('small').textContent = name;
    info.querySelector('span').textContent = text.slice(name.length);
    info.setAttribute('aria-expanded', 'false');
  }
  quickBar.querySelector('button').disabled = quickPending;
}
function scheduleBinSave() {
  clearTimeout(autoSaveTimer);
  if (!isBinItem() || !state.dirty) return;
  const current = active;
  autoSaveTimer = setTimeout(async () => {
    if (active !== current || !isBinItem() || !state.dirty) return;
    if (saveBlocked() || busy || quickPending) { scheduleBinSave(); return; }
    try {
      await saveBinItem({ silent: true });
      if (active === current && state.dirty) scheduleBinSave();
    } catch (err) { console.warn('怪獣便の自動保存:', err); }
  }, 2000);
}
function initQuickDelivery() {
  quickBar = document.createElement('div');
  quickBar.id = 'bin-quick-bar';
  quickBar.hidden = true;
  quickBar.innerHTML = '<button class="primary" data-bin-quick>納品</button><button type="button" data-bin-refs data-pop="pop-bin-refs">下絵</button><button type="button" data-bin-info aria-expanded="false" aria-label="素材の説明を開く・閉じる"><small></small><span></span></button>';
  document.getElementById('workrow').before(quickBar);
  quickBar.querySelector('button').onclick = quickDeliver;
  quickBar.querySelector('[data-bin-info]').onclick = (e) => {
    const info = e.currentTarget;
    info.setAttribute('aria-expanded', String(info.getAttribute('aria-expanded') !== 'true'));
  };
  on('title', () => { updateQuickDelivery(); scheduleBinSave(); });
  on('doc', () => { updateQuickDelivery(); scheduleBinSave(); });
  on('bin-refs-open', () => referenceAction(() => renderReferences()));
  const syncReferenceOwner = () => {
    if (referenceOwner !== (isBinItem() ? active : null)) {
      referenceOwner = isBinItem() ? active : null;
      if (document.getElementById('pop-bin-refs').classList.contains('open')) referenceAction(() => renderReferences());
    }
  };
  on('title', syncReferenceOwner);
  on('doc', syncReferenceOwner);
  // 手を止めている線、パンや変形の最中にも保存しない。
  document.getElementById('view').addEventListener('pointerdown', (e) => {
    canvasPointers.add(e.pointerId);
    clearTimeout(autoSaveTimer);
  }, true);
  const released = (e) => { if (canvasPointers.delete(e.pointerId)) scheduleBinSave(); };
  window.addEventListener('pointerup', released);
  window.addEventListener('pointercancel', released);
  window.addEventListener('blur', () => { canvasPointers.clear(); scheduleBinSave(); });
}
async function quickDeliver() {
  if (!isBinItem() || quickPending || saveBlocked()) return false;
  const current = active;
  quickPending = true;
  updateQuickDelivery();
  try {
    if (!await saveBinItem({ silent: true }) || active !== current || !isBinItem()) return false;
    if (!hasDrawing(current.doc)) { say('binBlank'); return false; }
    const warnings = await deliveryWarnings(await buildBinDelivery(current.id, [current.no]));
    if (active !== current || !isBinItem()) return false;
    const { value, body } = await openModal({
      title: '納品',
      body: `<div class="bin-quick-confirm"><p>${escapeHtml(current.name)}</p>${warnings}<label>ひとこと（空でもかまいません）<textarea data-bin-quick-comment rows="3"></textarea></label></div>`,
      buttons: [{ label: 'やめる', value: false }, { label: '送る', value: true, primary: true }],
    });
    if (!value || active !== current || !isBinItem()) return false;
    if (!hasDrawing(current.doc)) { say('binBlank'); return false; }
    const result = await deliverBin(current.id, [current.no], body.querySelector('textarea').value);
    say(result.status === '送り待ち' ? 'binQueued' : 'binDelivered');
    return result;
  } catch (err) {
    say('binDeliveryFailed', { reason: err.message || String(err) });
    return false;
  } finally {
    quickPending = false;
    updateQuickDelivery();
    scheduleBinSave();
  }
}
function serial(fn) {
  const next = pending.then(async () => {
    busy = true;
    try { return await fn(); } finally { busy = false; }
  });
  pending = next.catch(() => {});
  return next;
}

// items を全部渡したときは、番号・名前を補正しない。短い指示のときだけ、順に組み立てる。
export function buildItems(a) {
  if (!a || typeof a !== 'object' || Array.isArray(a)) throw new Error('注文書は JSON のオブジェクトにしてください');
  if (!['A', 'B', 'C', 'D'].includes(a.form)) throw new Error('形態(form)は A・B・C・D のどれかにしてください');
  if (a.items !== undefined) {
    if (!Array.isArray(a.items) || !a.items.length || a.items.length > MAX_ITEMS) throw new Error(`素材(items)は 1〜${MAX_ITEMS} 個の配列にしてください`);
    return a.items.map((item) => ({ ...item }));
  }
  if (a.form === 'C') throw new Error('形態 C は、大きさの違う素材を items に書いてください');
  if (!integer(a.w, MAX_SIZE) || !integer(a.h, MAX_SIZE)) throw new Error(`幅(w)と高さ(h)は 1〜${MAX_SIZE} の整数にしてください`);
  let count = 1;
  if (a.form === 'B') {
    if (!integer(a.cols, MAX_ITEMS) || !integer(a.rows, MAX_ITEMS)) throw new Error('横(cols)と縦(rows)のコマ数は、1 以上の整数にしてください');
    count = a.cols * a.rows;
    if (a.names !== undefined && (!Array.isArray(a.names) || a.names.length !== count || !a.names.every(nonempty))) throw new Error('名前(names)はコマ数と同じ数の、空でない文字の配列にしてください(番号で付けるときは省略)');
  }
  if (a.form === 'D') {
    if (!integer(a.count, MAX_ITEMS)) throw new Error(`案の数(count)は 1〜${MAX_ITEMS} の整数にしてください`);
    count = a.count;
  }
  if (count > MAX_ITEMS) throw new Error(`素材は ${MAX_ITEMS} 個までにしてください`);
  if (a.note !== undefined && typeof a.note !== 'string') throw new Error('素材の説明(note)は文字にしてください');
  return Array.from({ length: count }, (_, i) => ({
    no: i + 1,
    name: a.form === 'D' ? `案${i + 1}` : a.form === 'B' ? (a.names?.[i] ?? `${a.title}_${String(i + 1).padStart(2, '0')}`) : a.title,
    w: a.w, h: a.h, note: a.note ?? '', ...(a.refs !== undefined ? { refs: a.refs } : {}),
  }));
}

// 確定した注文書の検査。例外ではなく、日本語の理由の配列を返す。
export function validateOrder(a) {
  const errors = [];
  if (!a || typeof a !== 'object' || Array.isArray(a)) return { ok: false, errors: ['注文書は JSON のオブジェクトにしてください'] };
  if (a.app !== 'Kaiju') errors.push('app は Kaiju にしてください');
  if (a.kind !== 'kaiju-bin-order') errors.push('kind は kaiju-bin-order にしてください');
  if (a.v !== 1) errors.push('注文書の形式(v)は 1 にしてください');
  if (!nonempty(a.id)) errors.push('注文の番号(id)は、空でない文字にしてください');
  if (!nonempty(a.title)) errors.push('題(title)を書いてください');
  if (!nonempty(a.purpose)) errors.push('何に使うか(purpose)を書いてください');
  if (!nonempty(a.dest)) errors.push('PC のどこに置くか(dest)を書いてください');
  else if (!/^(?:[a-z]:[\\/]|\\\\|\/)/i.test(a.dest)) errors.push('PC の置き場所(dest)は絶対パスにしてください');
  if (!integer(a.edition, Number.MAX_SAFE_INTEGER)) errors.push('第何版(edition)は 1 以上の整数にしてください');
  if (!['A', 'B', 'C', 'D'].includes(a.form)) errors.push('形態(form)は A・B・C・D のどれかにしてください');
  if (!Array.isArray(a.items) || !a.items.length || a.items.length > MAX_ITEMS) errors.push(`素材(items)は 1〜${MAX_ITEMS} 個の配列にしてください`);
  else {
    if (a.edition === 1 && a.form === 'A' && a.items.length !== 1) errors.push('形態 A の素材は 1 個にしてください');
    const used = new Set();
    a.items.forEach((item, i) => {
      const label = `素材の ${i + 1} 個目`;
      if (!item || typeof item !== 'object' || Array.isArray(item)) { errors.push(`${label}はオブジェクトにしてください`); return; }
      if (!integer(item.no, Number.MAX_SAFE_INTEGER) || used.has(item.no)) errors.push(`${label}の番号(no)は、重ならない 1 以上の整数にしてください`);
      used.add(item.no);
      if (!nonempty(item.name)) errors.push(`${label}の名前(name)を書いてください`);
      if (!integer(item.w, MAX_SIZE) || !integer(item.h, MAX_SIZE)) errors.push(`${label}の幅(w)と高さ(h)は 1〜${MAX_SIZE} の整数にしてください`);
      if (typeof item.note !== 'string') errors.push(`${label}の説明(note)は文字にしてください(説明なしは空文字)`);
      if (item.base !== undefined && !isPngData(item.base)) errors.push(`${label}の元の絵(base)は PNG の画像データにしてください`);
      if (item.refs !== undefined && (!Array.isArray(item.refs) || item.refs.some((ref) =>
        !ref || typeof ref !== 'object' || Array.isArray(ref) || !integer(ref.no, Number.MAX_SAFE_INTEGER)
        || (ref.order !== undefined && !nonempty(ref.order))
        || Object.keys(ref).some((key) => !['order', 'no'].includes(key))
        || ((ref.order === undefined || ref.order === a.id) && ref.no === item.no)))) {
        errors.push(`${label}の参考(refs)は [{ no: 整数 }] または [{ order: '注文の番号', no: 整数 }] にしてください。自分自身は参考にできません`);
      }
    });
    if (a.edition === 1 && ['B', 'D'].includes(a.form) && a.items.some((item) => item?.w !== a.items[0]?.w || item?.h !== a.items[0]?.h)) errors.push('形態 B・D の素材は、同じ大きさにしてください');
  }
  if (!Array.isArray(a.questions)) errors.push('質問(questions)は配列にしてください(質問なしは [])');
  else {
    const used = new Set();
    a.questions.forEach((q, i) => {
      const label = `質問の ${i + 1} 個目`;
      if (!q || typeof q !== 'object' || Array.isArray(q)) { errors.push(`${label}はオブジェクトにしてください`); return; }
      if (!integer(q.no, Number.MAX_SAFE_INTEGER) || used.has(q.no)) errors.push(`${label}の番号(no)は、重ならない 1 以上の整数にしてください`);
      used.add(q.no);
      if (!nonempty(q.text)) errors.push(`${label}の文(text)を書いてください`);
      if (!['choice', 'text', 'mark'].includes(q.answer)) errors.push(`${label}の答え方(answer)は choice・text・mark のどれかにしてください`);
      if ((q.answer === 'choice' || q.choices !== undefined) && (!Array.isArray(q.choices) || !q.choices.length || !q.choices.every(nonempty))) errors.push(`${label}の選択肢(choices)は、空でない文字の配列にしてください`);
    });
  }
  if (typeof a.at !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(a.at) || !Number.isFinite(Date.parse(a.at))) errors.push('作った時刻(at)は ISO 形式の日時にしてください');
  return { ok: errors.length === 0, errors };
}

// Claude からの短い指示を、保存する最小の形にそろえる。明示した不正値は既定値で隠さない。
export function normalizeOrder(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('注文書は JSON のオブジェクトにしてください');
  const a = { app: 'Kaiju', kind: 'kaiju-bin-order', v: 1, edition: 1, questions: [], at: new Date().toISOString(), ...input };
  if (a.edition !== 1) throw new Error('新しい注文の版(edition)は 1 にしてください。やり直しは kaiju_bin_revise を使ってください');
  a.items = buildItems(a);
  const checked = validateOrder(a);
  if (!checked.ok) throw new Error(checked.errors.join('\n'));
  return {
    app: a.app, kind: a.kind, v: a.v, id: a.id, title: a.title, purpose: a.purpose, dest: a.dest,
    edition: a.edition, form: a.form,
    items: a.items.map(({ no, name, w, h, note, refs, base }) => ({ no, name, w, h, note,
      ...(base !== undefined ? { base } : {}),
      ...(refs !== undefined ? { refs: refs.map((ref) => ({ ...ref })) } : {}) })),
    questions: a.questions.map(({ no, text, answer, choices }) => ({ no, text, answer, ...(choices ? { choices: [...choices] } : {}) })), at: a.at,
  };
}

export const getBinOrder = async (id) => JSON.parse(await folder.read(id));
async function allBinRecords() {
  const files = await folder.list();
  const records = await Promise.all(files.map(async ({ name }) => {
    try { return await getBinOrder(name); }
    catch (e) {
      // 一覧を読んでいる途中にキャンセルの片付けが済んだ注文は飛ばす。
      if (!await folder.has(name)) return null;
      throw e;
    }
  }));
  return records.filter(Boolean);
}
export async function listBinOrders() {
  return (await allBinRecords()).filter((record) => !record.archived && !record.done);
}
const cancelLabel = (record) => record.cancellation?.from === 'Claude' ? 'キャンセル(Claude から)' : 'キャンセル';
// Claude には注文の概要だけを渡す。project・PNG・PSD・回答本文は含めない。
export async function summarizeBinOrders({ status, id } = {}) {
  if (status !== undefined && !['open', 'cancelled'].includes(status)) throw new Error('status は open / cancelled にしてください');
  if (id !== undefined && (typeof id !== 'string' || !id.trim())) throw new Error('id は空でない文字にしてください');
  const records = id === undefined ? await listBinOrders() : await folder.has(id) ? [await getBinOrder(id)] : [];
  const orders = records
    .filter((record) => !record.archived && !record.done)
    .filter((record) => status === undefined || Boolean(record.cancellation) === (status === 'cancelled'))
    .sort((a, b) => Date.parse(b.order.at) - Date.parse(a.order.at))
    .map((record) => {
      const { order, cancellation } = record, deliveries = record.deliveries || [];
      return {
        id: order.id, title: order.title, purpose: order.purpose, dest: order.dest,
        form: order.form, edition: order.edition, at: order.at,
        status: cancellation ? cancelLabel(record) : '受付中',
        ...(cancellation ? { cancellation: { reason: cancellation.reason, from: cancellation.from } } : {}),
        items: order.items.map(({ no, name, w, h }) => {
          const drawing = record.drawings.find((d) => d.no === no);
          return { no, name, w, h, status: cancellation ? 'キャンセル' : drawing?.done ? '済' : drawing?.status || 'まだ',
            ...(drawing?.done ? { doneAt: drawing.done.at } : {}) };
        }),
        ...(record.drawings.some((d) => d.done) ? { doneCount: record.drawings.filter((d) => d.done).length } : {}),
        deliveryCount: deliveries.length,
        lastDeliveryAt: deliveries.reduce((latest, delivery) => !latest || Date.parse(delivery.at) > Date.parse(latest) ? delivery.at : latest, null),
        questionCount: order.questions.length,
        answeredCount: order.questions.filter((question) => (record.answers || []).some((answer) => answer.no === question.no)).length,
      };
    });
  return { ok: true, orders };
}
function requireOpenOrder(record) {
  if (record.done) throw new Error('済の注文は開いたり納品・変更したりできません');
  if (record.cancellation || record.archived) throw new Error('キャンセルした注文は開いたり納品・変更したりできません');
}

// 古いキャンセルでは素材の状態が上書きされているため、残る納品履歴などから補う。
function cancellationSummary(record) {
  const { order } = record;
  return {
    title: order.title, purpose: order.purpose, form: order.form, dest: order.dest, edition: order.edition,
    items: order.items.map(({ no, name, w, h, note }) => {
      const drawing = record.drawings.find((d) => d.no === no);
      let status = drawing?.status || 'まだ';
      if (status.startsWith('キャンセル')) {
        const sent = [...(record.deliveries || [])].reverse().find((d) => d.items?.some((i) => i.no === no));
        status = drawing?.revisionEdition > (sent?.edition || 0) ? '直し'
          : sent ? sent.status || '送った' : drawing?.project ? '描いた' : 'まだ';
      }
      return { no, name, w, h, note: note || '', status };
    }),
    deliveries: (record.deliveries || []).map(({ delivery, at, items, comment }) => ({
      delivery, at, nos: (items || []).map((i) => i.no), comment: comment || '',
    })),
  };
}

// 生きている注文の下絵だけを残す。選び直した配列は注文書の初期選択に優先する。
async function pruneCancelledRecords() {
  const records = await allBinRecords(), needed = new Map();
  for (const record of records) {
    if (record.cancellation || record.done || record.archived) continue;
    for (const item of record.order.items) {
      const drawing = record.drawings.find((d) => d.no === item.no);
      for (const ref of drawing?.refSelection ?? item.refs ?? []) {
        if (!ref.order || ref.order === record.order.id) continue;
        if (!needed.has(ref.order)) needed.set(ref.order, new Set());
        needed.get(ref.order).add(ref.no);
      }
    }
  }
  for (const record of records) {
    if (!record.archived && record.done?.status !== '送った' && (record.cancellation?.status !== '送った' || !record.cancellation.summary)) continue;
    const id = record.order.id, nos = needed.get(id);
    const drawings = record.drawings.filter((d) => nos?.has(d.no) && d.project);
    if (!drawings.length) await folder.remove(id);
    else {
      record.archived = true;
      record.drawings = drawings.map(({ no, status, project, done }) => ({ no, status, project: artworkProject(project), ...(done ? { done } : {}) }));
      record.order.items = record.order.items.filter((item) => drawings.some((d) => d.no === item.no))
        .map(({ refs, base, ...item }) => item);
      record.order.questions = [];
      record.answers = [];
      record.deliveries = [];
      record.revisions = [];
      await folder.write(id, JSON.stringify(record));
    }
    if (selectedId === id) selectedId = null;
  }
}

// 起動時の移行。PC の記録に失敗した注文は IDB に残して、次回にやり直す。
export function cleanupBinCancellations() {
  return serial(async () => {
    let failure;
    for (const record of await allBinRecords()) {
      if (record.done && !record.archived) {
        try { await finishDoneOrder(record); } catch (e) { failure ||= e; }
        continue;
      }
      if (!record.cancellation || record.archived) continue;
      try {
        const { status, from, ...saved } = record.cancellation;
        const payload = { ...saved, ...(from === 'Claude' ? { from } : {}), summary: saved.summary || cancellationSummary(record) };
        if (window.native) {
          if (!window.native.binCancel) throw new Error('怪獣便のキャンセルに対応した Windows 版で開いてください');
          const entry = await window.native.binCancel(payload);
          await recordCancellation(record, { ...payload, ...entry, status: '送った' });
          forwardToPad('cancel', { ...payload, from: entry.from });
        } else {
          record.cancellation = { ...payload, from, status: '送り待ち' };
          await folder.write(record.order.id, JSON.stringify(record));
        }
      } catch (e) { failure ||= e; }
    }
    await pruneCancelledRecords();
    await renderBin();
    if (!window.native && padRelay?.paired()) setTimeout(() => syncBinRelay(), 0);
    if (failure) throw failure;
  });
}

// PC の文字の記録が成功するまでは、送り待ちの元データを保持する。
export function cancelBinOrder({ id, reason = '' } = {}, { fromClaude = false } = {}) {
  return serial(async () => {
    if (typeof reason !== 'string') throw new Error('キャンセルの理由は文字にしてください');
    const record = await getBinOrder(id);
    if (record.done) throw new Error('済の注文はキャンセルできません');
    if (record.cancellation) return { ok: true, cancellation: record.cancellation };
    await prepareCancellation(id);
    const latest = await getBinOrder(id);
    const payload = { app: 'Kaiju', kind: 'kaiju-bin-cancel', v: 1, id, edition: latest.order.edition,
      reason, at: new Date().toISOString(), summary: cancellationSummary(latest), ...(fromClaude ? { from: 'Claude' } : {}) };
    const native = window.native;
    if (native && !native.binCancel) throw new Error('怪獣便のキャンセルに対応した Windows 版で開いてください');
    const entry = native ? await native.binCancel(payload) : null;
    await recordCancellation(latest, { ...payload, from: fromClaude ? 'Claude' : native ? 'PC' : 'iPad', ...entry,
      status: native ? '送った' : '送り待ち' });
    if (native) forwardToPad('cancel', { ...payload, from: fromClaude ? 'Claude' : 'PC' });
    if (!native && padRelay?.paired()) setTimeout(() => syncBinRelay(), 0);
    return { ok: true, cancellation: latest.cancellation };
  });
}

const completedOrders = new Map();
function validateDoneInput({ id, nos, comment = '', at } = {}) {
  if (!nonempty(id)) throw new Error('注文の番号(id)を指定してください');
  if (typeof comment !== 'string') throw new Error('済のひとこと(comment)は文字にしてください');
  if (nos !== undefined && (!Array.isArray(nos) || !nos.length || !nos.every((n) => integer(n, Number.MAX_SAFE_INTEGER))
      || new Set(nos).size !== nos.length)) throw new Error('済にする素材の番号(nos)は重ならない正の整数の配列にしてください');
  if (at !== undefined && (typeof at !== 'string' || !Number.isFinite(Date.parse(at)))) throw new Error('済の日時(at)が正しくありません');
}

async function finishDoneOrder(record) {
  const { status, ...payload } = record.done;
  if (window.native) {
    if (!window.native.binDone) throw new Error('怪獣便の済に対応した Windows 版で開いてください');
    await window.native.binDone(payload);
  }
  record.done.status = '送った';
  await folder.write(record.order.id, JSON.stringify(record));
  if (window.native) forwardToPad('done', { id: record.order.id, comment: payload.comment, at: payload.at });
  await pruneCancelledRecords();
}

export function doneBinOrder(input = {}, { fromRelay = false } = {}) {
  return serial(async () => {
    validateDoneInput(input);
    const { id, nos, comment = '', at = new Date().toISOString() } = input;
    if (!await folder.has(id)) {
      const result = completedOrders.get(id);
      if (result) {
        if (nos?.some((no) => !result.done.includes(no))) throw new Error('この番号の素材は、注文書にありません');
        return { ...result, done: [...result.done] };
      }
      if (fromRelay) return { ok: true, id, done: [], orderDone: true }; // 中継の再送
      throw new Error('この注文は見つかりません');
    }
    let record = await getBinOrder(id);
    if (record.cancellation) throw new Error('キャンセルした注文は済にできません');
    if (record.done) {
      const result = { ok: true, id, done: record.done.summary.items.map((i) => i.no), orderDone: true };
      if (nos?.some((no) => !result.done.includes(no))) throw new Error('この番号の素材は、注文書にありません');
      if (!record.archived) await finishDoneOrder(record);
      completedOrders.set(id, result);
      await renderBin();
      return result;
    }
    requireOpenOrder(record);
    const targets = nos ?? record.order.items.map((i) => i.no);
    for (const no of targets) {
      const drawing = record.drawings.find((d) => d.no === no);
      if (!drawing) throw new Error(`素材 #${no} は、注文書にありません`);
      if (nos && !fromRelay && !drawing.done && drawing.status !== '送った'
          && !(record.deliveries || []).some((d) => d.items?.some((i) => i.no === no))) throw new Error(`素材 #${no} は、まだ一度も納品していないため済にできません`);
    }
    const closingActive = isBinItem() && active.id === id && targets.includes(active.no);
    if (isBinItem() && active.id === id) {
      if (saveBlocked()) throw new Error('描いている線・絵の調整・ダイアログを終えてから、済にしてください');
      await saveActive();
      record = await getBinOrder(id);
    }
    for (const drawing of record.drawings) if (targets.includes(drawing.no)) {
      drawing.done ||= { at, comment };
      drawing.status = '済';
    }
    const done = record.drawings.filter((d) => d.done).map((d) => d.no);
    const orderDone = record.order.items.every((i) => done.includes(i.no));
    if (orderDone) record.done = { app: 'Kaiju', kind: 'kaiju-bin-done', v: 1, id, edition: record.order.edition,
      at, comment, summary: cancellationSummary(record), status: '送り待ち' };
    await folder.write(id, JSON.stringify(record));
    if (closingActive) {
      active = null;
      clearTimeout(autoSaveTimer);
      state.selection = null; state.selectDraft = null; state.crop = null; state.maskMode = null; state.multi = [];
      await env.loadDocument(new Doc(state.startSize.w, state.startSize.h));
      emit('title');
    }
    if (orderDone) await finishDoneOrder(record);
    else if (!fromRelay) forwardToPad('done', { id, nos: targets, comment, at });
    const result = { ok: true, id, done, orderDone };
    if (orderDone) completedOrders.set(id, result);
    await renderBin();
    say(orderDone ? 'binOrderDone' : 'binItemsDone', { title: record.order.title, n: targets.length });
    return result;
  });
}

// PC の決定を適用する。iPad から済を送り返すことはない。
export function applyRemoteDone(payload) {
  if (!payload || typeof payload !== 'object') return Promise.reject(new Error('済の内容が正しくありません'));
  return doneBinOrder(payload, { fromRelay: true });
}

async function prepareCancellation(id) {
  if (!isBinItem() || active.id !== id) return;
  if (state.stroke || isAdjusting() || isModalOpen()) throw new Error('描いている線・絵の調整・ダイアログを終えてから、キャンセルしてください');
  await saveActive();
}

async function recordCancellation(record, cancellation) {
  record.cancellation = cancellation;
  await folder.write(record.order.id, JSON.stringify(record));
  if (isBinItem() && active.id === record.order.id) {
    active = null;
    clearTimeout(autoSaveTimer);
    state.selection = null; state.selectDraft = null; state.crop = null; state.maskMode = null; state.multi = [];
    await env.loadDocument(new Doc(state.startSize.w, state.startSize.h));
    emit('title');
  }
  await pruneCancelledRecords();
  await renderBin();
  say(cancellation.status === '送り待ち' ? 'binCancelQueued' : 'binCancelled', { title: record.order.title });
}

export function applyRemoteCancellation(payload, entry) {
  return serial(async () => {
    if (!payload || payload.app !== 'Kaiju' || payload.kind !== 'kaiju-bin-cancel' || payload.v !== 1
        || !nonempty(payload.id) || !integer(payload.edition, Number.MAX_SAFE_INTEGER) || typeof payload.reason !== 'string'
        || typeof payload.at !== 'string' || !Number.isFinite(Date.parse(payload.at))) throw new Error('キャンセルの内容が正しくありません');
    if (!(await folder.has(payload.id))) return;
    const record = await getBinOrder(payload.id);
    if (record.archived) return { ok: true, cancellation: record.cancellation };
    await prepareCancellation(payload.id);
    const latest = await getBinOrder(payload.id);
    const enriched = { ...payload, summary: payload.summary || cancellationSummary(latest) };
    // 中継の旧形式や Claude の取り下げにも、PC 側の文字の記録を確実に作る。
    if (window.native && !window.native.binCancel) throw new Error('怪獣便のキャンセルに対応した Windows 版で開いてください');
    if (window.native?.binCancel) entry = await window.native.binCancel(enriched);
    await recordCancellation(latest, { ...enriched, from: payload.from || 'PC', ...entry,
      status: window.native || payload.summary ? '送った' : '送り待ち' });
    return { ok: true, cancellation: latest.cancellation };
  });
}

export function markBinCancellationSent(id, payload) {
  return serial(async () => {
    if (!await folder.has(id)) return;
    const record = await getBinOrder(id), c = record.cancellation;
    if (!c || c.status !== '送り待ち' || c.at !== payload.at || c.edition !== payload.edition) return;
    c.summary ||= payload.summary || cancellationSummary(record);
    c.status = '送った';
    await folder.write(id, JSON.stringify(record));
    await pruneCancelledRecords();
    await renderBin();
  });
}
export function receiveBinOrder(input, { fromRelay = false } = {}) {
  return serial(async () => {
    const order = normalizeOrder(input);
    if (await folder.has(order.id)) throw new Error('この注文の番号(id)は、すでに届いています。新しい注文には、別の番号を付けてください');
    await validateBaseImages(order.items);
    const record = { order, drawings: order.items.map(({ no }) => ({ no, status: 'まだ', project: null })), answers: [], deliveries: [] };
    await folder.write(order.id, JSON.stringify(record));
    if (!fromRelay) forwardToPad('order', order);
    selectedId = order.id;
    env.openWindow();
    await renderBin();
    say('binReceived', { title: order.title });
    return { ok: true, ...record };
  });
}

// 名前で判定しない。非表示・改名・複製・保存復元後も、印と下絵は納品に入れない。
function artworkProject(project, compare = false) {
  const nodes = (list) => list.filter((n) => !n.binReview && !n.binRef).map((n) => {
    const copy = { ...n };
    if (compare) delete copy.active;
    if (n.children) copy.children = nodes(n.children);
    return copy;
  });
  return { ...project, layers: nodes(project.layers) };
}
const artworkSignature = (project) => JSON.stringify(artworkProject(project, true));

function hasDrawing(doc) {
  let drawn = false;
  const visit = (list) => list.forEach((l) => {
    if (drawn || l.paper || l.binReview || l.binRef) return;
    if (l.isGroup) { visit(l.children); return; }
    // 大きい絵でも、判定用に絵全体の ImageData をもう1枚作らない。
    for (let y = 0; y < doc.h && !drawn; y += 32) {
      const data = l.ctx.getImageData(0, y, doc.w, Math.min(32, doc.h - y)).data;
      for (let i = 3; i < data.length; i += 4) if (data[i]) { drawn = true; break; }
    }
  });
  visit(doc.layers);
  return drawn;
}

// 開く直前の保存済みの絵から作る。参照は再帰しないので、循環した注文でも安全。
async function refreshReferences(doc, record, item, { reset = false } = {}) {
  const prefs = new Map();
  doc.walk((layer) => {
    if (!reset && layer.binRef && !prefs.has(layer.binRefKey)) prefs.set(layer.binRefKey, { visible: layer.visible, opacity: layer.opacity });
  });
  const strip = (list) => list.filter((layer) => !layer.binRef).map((layer) => {
    if (layer.isGroup) layer.children = strip(layer.children);
    return layer;
  });
  doc.layers = strip(doc.layers);
  const { order } = record, index = order.items.findIndex((it) => it.no === item.no);
  const selection = record.drawings.find((d) => d.no === item.no)?.refSelection;
  const refs = selection ?? [...(order.form === 'B' && index > 0 ? [{ no: order.items[index - 1].no }] : []), ...(item.refs || [])];
  const seen = new Set(), layers = [], names = [];
  for (const ref of refs) {
    const id = ref.order ?? order.id, key = JSON.stringify([id, ref.no]);
    if (seen.has(key) || (id === order.id && ref.no === item.no)) continue;
    seen.add(key);
    if (id !== order.id && !await folder.has(id)) continue;
    const source = id === order.id ? record : await getBinOrder(id);
    const material = source?.order.items.find((it) => it.no === ref.no);
    const drawing = source?.drawings.find((it) => it.no === ref.no);
    if (!material || !drawing?.project) continue;
    const canvas = await referenceCanvas(drawing);
    if (!canvas) continue;
    const layer = new Layer(doc.w, doc.h, `下絵: ${material.name}`);
    layer.ctx.drawImage(canvas, 0, 0);
    Object.assign(layer, { binRef: true, binRefKey: key, locked: true, opacity: 0.3, visible: layers.length === 0 }, prefs.get(key));
    if (selection) layer.visible = ref.visible;
    layers.push(layer); names.push(material.name);
  }
  const paper = doc.layers.findIndex((layer) => layer.paper);
  doc.layers.splice(paper + 1, 0, ...layers);
  if (!doc.active) {
    let target;
    doc.walk((layer) => { if (!layer.isGroup && !layer.paper && !layer.binReview && !layer.binRef && !layer.locked) target = layer; });
    if (target) doc.activeId = target.id;
  }
  return names;
}

// サムネイルと下絵は同じ統合画像を使う。用紙・印・下絵は再帰して除く。
async function referenceCanvas(drawing) {
  if (!drawing?.project) return null;
  const reference = await env.docFromProject(artworkProject(drawing.project));
  if (!hasDrawing(reference)) return null;
  const noPaper = (list) => list.filter((layer) => !layer.paper).map((layer) => {
    if (layer.isGroup) layer.children = noPaper(layer.children);
    return layer;
  });
  reference.layers = noPaper(reference.layers);
  const canvas = createCanvas(reference.w, reference.h);
  composite(canvas.getContext('2d'), reference, null, true);
  return canvas;
}

const referenceLayers = (doc) => {
  const layers = new Map();
  doc.walk((layer) => {
    if (layer.binRef && layer.binRefKey && !layers.has(layer.binRefKey)) layers.set(layer.binRefKey, layer);
  });
  return [...layers.values()];
};
function selectedReferences(drawing, doc) {
  const layers = referenceLayers(doc);
  const visible = new Map(layers.map((layer) => [layer.binRefKey, layer.visible]));
  const selection = drawing.refSelection ?? layers.map((layer) => {
    const [order, no] = JSON.parse(layer.binRefKey);
    return { order, no, visible: layer.visible };
  });
  return selection.map((ref) => ({ ...ref, visible: visible.get(JSON.stringify([ref.order, ref.no])) ?? ref.visible }));
}

let referenceOwner = null;
async function referenceAction(fn) {
  try { return await serial(fn); }
  catch (err) { say('binRefFailed', { reason: err.message || String(err) }); return false; }
}
function referenceThumbnail(canvas, name) {
  const scale = Math.min(1, 128 / Math.max(canvas.width, canvas.height));
  const thumb = createCanvas(Math.max(1, Math.round(canvas.width * scale)), Math.max(1, Math.round(canvas.height * scale)));
  thumb.getContext('2d').drawImage(canvas, 0, 0, thumb.width, thumb.height);
  thumb.className = 'bin-ref-thumb';
  thumb.setAttribute('role', 'img'); thumb.setAttribute('aria-label', name);
  return thumb;
}

// 変更は描画の保存と同じ直列処理で即座に IDB に入れる。空配列も「自分で選んだ下絵」。
// 下絵の窓のボタンが動けない理由。黙って何もしないと、押した人には壊れて見え、原因も分からない。
function referenceRefusal(owner) {
  if (!isBinItem()) return '怪獣便の素材を開いていません';
  if (active !== owner) return '素材が開き直されました。下絵の窓を開き直してください';
  if (state.stroke) return '描いている線が終わっていません';
  if (isAdjusting()) return '絵の調整を終えてください';
  if (isModalOpen()) return '確認の窓を閉じてください';
  if (canvasPointers.size) return `キャンバスに触れている指やペンが残っています(${canvasPointers.size})`;
  return '';
}
async function changeReferences(owner, op, ref) {
  const refusal = referenceRefusal(owner);
  if (refusal) throw new Error(refusal);
  await saveActive();
  const record = await getBinOrder(owner.id), item = record.order.items.find((it) => it.no === owner.no);
  requireOpenOrder(record);
  const drawing = record.drawings.find((d) => d.no === owner.no);
  const selection = selectedReferences(drawing, owner.doc);
  const key = (r) => JSON.stringify([r.order, r.no]);
  if (op === 'reset') delete drawing.refSelection;
  else {
    const index = selection.findIndex((r) => key(r) === key(ref));
    if (op === 'add') {
      if (index >= 0 || (ref.order === owner.id && ref.no === owner.no)) return false;
      const source = await getBinOrder(ref.order);
      if ((source.archived || source.cancellation || source.done) && !(source.archived && source.done)) return false;
      if (!await referenceCanvas(source.drawings.find((d) => d.no === ref.no))) return false;
      selection.push({ order: ref.order, no: ref.no, visible: true });
    } else if (index < 0) {
      throw new Error(`下絵の選択に見つかりません(${key(ref)} / 選択: ${selection.map(key).join(', ') || 'なし'})`);
    } else {
      if (op === 'remove') selection.splice(index, 1);
      else if (op === 'toggle') selection[index].visible = !selection[index].visible;
    }
    drawing.refSelection = selection;
  }
  owner.refs = await refreshReferences(owner.doc, record, item, { reset: op === 'reset' });
  const project = env.packDoc(owner.doc);
  const artwork = artworkSignature(project);
  drawing.project = project;
  // 小窓を出したまま、画像の読み込み中に描き足された線も保存・判定する。
  if (!deliveredElsewhere(record, owner.no) && artwork !== owner.artwork
      && (hasDrawing(owner.doc) || drawing.status !== 'まだ')) drawing.status = '描いた';
  await folder.write(owner.id, JSON.stringify(record));
  await pruneCancelledRecords();
  owner.saved = JSON.stringify(project);
  owner.artwork = artwork;
  // 下絵の変更は「描いた」や自動保存の対象にしない。
  state.multi = state.multi.filter((id) => owner.doc.find(id));
  emit('title'); emit('layers'); requestRender();
  await renderReferences();
  return true;
}

async function renderReferences(adding = false) {
  const body = document.getElementById('bin-refs-body');
  const owner = isBinItem() ? active : null;
  referenceOwner = owner;
  body.replaceChildren();
  if (!owner) { body.textContent = '怪獣便の素材を開いてください。'; return; }
  await saveActive();
  const record = await getBinOrder(owner.id);
  const drawing = record.drawings.find((d) => d.no === owner.no);
  const selection = selectedReferences(drawing, owner.doc);
  const selected = new Set(selection.map((r) => JSON.stringify([r.order, r.no])));
  const records = adding ? (await allBinRecords()).filter((r) => (r.archived && r.done) || (!r.archived && !r.cancellation && !r.done)).sort((a, b) =>
    Number(b.order.id === owner.id) - Number(a.order.id === owner.id) || Date.parse(b.order.at) - Date.parse(a.order.at)) : [record];
  if (active !== owner || !isBinItem()) return;
  const button = (label, action, attr) => {
    const b = document.createElement('button'); b.type = 'button'; b.textContent = label;
    b.setAttribute(attr, ''); b.onclick = () => referenceAction(action); return b;
  };
  if (adding) body.append(button('戻る', () => renderReferences(), 'data-bin-ref-back'));
  const list = document.createElement('div'); list.className = adding ? 'bin-ref-grid' : 'bin-ref-list';
  body.append(list);
  const append = (source, material, canvas, ref, layer) => {
    const row = document.createElement(adding ? 'button' : 'div');
    row.className = adding ? 'bin-ref-candidate' : 'bin-ref-row';
    row.dataset.binRefKey = JSON.stringify([source.order.id, material.no]);
    row.append(referenceThumbnail(canvas, material.name));
    const label = document.createElement('span'); label.className = 'bin-ref-label'; label.textContent = material.name;
    if (source.order.id !== owner.id) {
      const orderName = document.createElement('small'); orderName.textContent = source.order.title; label.append(orderName);
    }
    row.append(label);
    if (adding) {
      row.type = 'button'; row.setAttribute('data-bin-ref-add', '');
      row.onclick = () => referenceAction(() => changeReferences(owner, 'add', ref));
    } else {
      const toggle = button(layer.visible ? '隠す' : '見せる', () => changeReferences(owner, 'toggle', ref), 'data-bin-ref-toggle');
      toggle.setAttribute('aria-pressed', String(layer.visible)); row.append(toggle);
      const copy = async (flipped) => {
        if (!isBinItem() || active !== owner || saveBlocked() || !owner.doc.find(layer.id)) return false;
        requireOpenOrder(await getBinOrder(owner.id));
        if (!isBinItem() || active !== owner || saveBlocked() || !owner.doc.find(layer.id)) return false;
        copyReferenceLayer(layer, material.name, flipped);
        await saveActive();
        await renderBin();
        return true;
      };
      row.append(button('絵にする', () => copy(false), 'data-bin-ref-copy'),
        button('反転して絵にする', () => copy(true), 'data-bin-ref-copy-flip'));
      const remove = button('✕', () => changeReferences(owner, 'remove', ref), 'data-bin-ref-remove');
      remove.setAttribute('aria-label', `${material.name}を下絵から外す`); row.append(remove);
    }
    list.append(row);
  };
  if (adding) {
    for (const source of records) for (const material of source.order.items) {
      const ref = { order: source.order.id, no: material.no };
      if ((ref.order === owner.id && ref.no === owner.no) || selected.has(JSON.stringify([ref.order, ref.no]))) continue;
      const canvas = await referenceCanvas(source.drawings.find((d) => d.no === material.no));
      if (active !== owner || !isBinItem()) return;
      if (canvas) append(source, material, canvas, ref);
    }
  } else {
    const sources = new Map([[owner.id, record]]);
    for (const layer of referenceLayers(owner.doc)) {
      const [id, no] = JSON.parse(layer.binRefKey);
      if (!sources.has(id)) sources.set(id, await getBinOrder(id));
      const source = sources.get(id), material = source.order.items.find((it) => it.no === no);
      const canvas = await referenceCanvas(source.drawings.find((d) => d.no === no));
      if (active !== owner || !isBinItem()) return;
      if (material && canvas) append(source, material, canvas, { order: id, no }, layer);
    }
  }
  if (!list.children.length) list.textContent = adding ? '追加できる絵は、まだありません。' : '下絵はありません。';
  if (!adding) {
    const actions = document.createElement('div'); actions.className = 'bin-ref-actions';
    actions.append(button('下絵を追加', () => renderReferences(true), 'data-bin-ref-picker'),
      button('注文書のとおりに戻す', () => changeReferences(owner, 'reset'), 'data-bin-ref-reset'));
    body.append(actions);
  }
}

async function saveActive() {
  if (!isBinItem()) return false;
  if (state.stroke || isAdjusting()) throw new Error('描いている線や絵の調整を終えてから、素材を保存してください');
  const current = active, project = env.packDoc(current.doc), signature = JSON.stringify(project);
  if (signature !== current.saved) {
    const record = await getBinOrder(current.id), drawing = record.drawings.find((d) => d.no === current.no);
    drawing.project = project;
    if (drawing.refSelection) drawing.refSelection = selectedReferences(drawing, current.doc);
    const artwork = artworkSignature(project);
    if (!record.cancellation && !deliveredElsewhere(record, current.no)
        && artwork !== current.artwork && (hasDrawing(current.doc) || drawing.status !== 'まだ')) drawing.status = '描いた';
    await folder.write(current.id, JSON.stringify(record));
    current.saved = signature;
    current.artwork = artwork;
  }
  // 保存待ちの間にレイヤーなどが変わっても、最後の状態を戻してから切り替える。
  if (current.doc === state.doc) {
    if (JSON.stringify(env.packDoc(current.doc)) !== signature) return saveActive();
    state.dirty = false;
  }
  emit('title');
  return true;
}

export function saveBinItem({ silent = false } = {}) {
  const current = active;
  return serial(async () => {
    // タイマーのあとに切り替え・描画・ダイアログが始まっていたら待つ。
    if (silent && (active !== current || saveBlocked())) return false;
    const saved = await saveActive();
    if (saved) { await renderBin(); if (!silent) say('binSaved'); }
    return saved;
  });
}

// 答えと納品は注文と同じレコードに保存する。旧レコードは空の配列として読める。
export const getBinAnswers = async (id) => (await getBinOrder(id)).answers || [];
export const getBinOutbox = async (id) => ((await getBinOrder(id)).deliveries || []).filter((d) => d.status === '送り待ち');

async function pngImage(png, label = '印') {
  if (!isPngData(png)) throw new Error(`${label}は PNG にしてください`);
  const img = new Image();
  img.src = png;
  await img.decode();
  if (!integer(img.naturalWidth, MAX_SIZE) || !integer(img.naturalHeight, MAX_SIZE)) throw new Error(`${label}の大きさは 1〜8000 にしてください`);
  return img;
}

async function baseImage(item) {
  const label = `素材 #${item.no} の元の絵(base)`;
  let image;
  try { image = await pngImage(item.base, label); }
  catch { throw new Error(`${label}の PNG を読み込めません`); }
  if (image.naturalWidth !== item.w || image.naturalHeight !== item.h) throw new Error(`${label}の大きさが素材と一致しません`);
  return image;
}

async function validateBaseImages(items) {
  for (const item of items) if (item.base !== undefined) await baseImage(item);
}

function reviewPath(d) {
  if (typeof d !== 'string' || /[^MLCQZz0-9eE.,\s+-]/.test(d)) throw new Error('印の path は M L C Q Z と数字だけにしてください');
  const token = /[MLCQZz]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g;
  if (d.replace(token, '').replace(/[\s,]/g, '')) throw new Error('印の path の数字が正しくありません');
  const tokens = d.match(token) || [];
  if (tokens[0] !== 'M') throw new Error('印の path は M で始めてください');
  let i = 0;
  while (i < tokens.length) {
    const command = tokens[i++], count = { M: 2, L: 2, C: 6, Q: 4, Z: 0, z: 0 }[command];
    if (count === undefined) throw new Error('印の path の命令が正しくありません');
    const start = i;
    while (i < tokens.length && !/^[MLCQZz]$/.test(tokens[i])) {
      if (!Number.isFinite(Number(tokens[i++]))) throw new Error('印の座標は有限の数にしてください');
    }
    if (count ? i === start || (i - start) % count : i !== start) throw new Error('印の path の座標の数が正しくありません');
  }
  return new Path2D(d);
}

async function reviewLayer(item, revision) {
  const layer = new Layer(item.w, item.h, 'Claude の印');
  layer.binReview = true;
  const g = layer.ctx;
  g.strokeStyle = g.fillStyle = '#e03040';
  g.lineWidth = 2; g.lineCap = g.lineJoin = 'round';
  if (revision.marks !== undefined && !Array.isArray(revision.marks)) throw new Error('赤い印(marks)は配列にしてください');
  for (const m of revision.marks || []) {
    if (!m || typeof m !== 'object') throw new Error('赤い印はオブジェクトにしてください');
    const coordinates = { circle: ['x', 'y', 'r'], arrow: ['x1', 'y1', 'x2', 'y2'], text: ['x', 'y'], path: [] }[m.type];
    if (!coordinates) throw new Error('赤い印の種類は circle・arrow・path・text にしてください');
    if (!coordinates.every((key) => Number.isFinite(m[key]))) throw new Error('赤い印の座標は有限の数にしてください');
    g.beginPath();
    if (m.type === 'circle') {
      if (m.r <= 0) throw new Error('丸い印の半径(r)は 0 より大きくしてください');
      g.arc(m.x, m.y, m.r, 0, Math.PI * 2); g.stroke();
    } else if (m.type === 'arrow') {
      const angle = Math.atan2(m.y2 - m.y1, m.x2 - m.x1), head = Math.min(10, Math.hypot(m.x2 - m.x1, m.y2 - m.y1) / 2);
      g.moveTo(m.x1, m.y1); g.lineTo(m.x2, m.y2);
      for (const offset of [-Math.PI / 6, Math.PI / 6]) {
        g.moveTo(m.x2, m.y2); g.lineTo(m.x2 - head * Math.cos(angle + offset), m.y2 - head * Math.sin(angle + offset));
      }
      g.stroke();
    } else if (m.type === 'path') g.stroke(reviewPath(m.d));
    else {
      if (!nonempty(m.text)) throw new Error('文字の印の text を書いてください');
      g.font = '16px sans-serif'; g.fillText(m.text, m.x, m.y);
    }
  }
  if (revision.png !== undefined) {
    const image = await pngImage(revision.png);
    if (image.naturalWidth !== item.w || image.naturalHeight !== item.h) throw new Error('Claude の PNG の印は、素材と同じ大きさにしてください');
    g.drawImage(image, 0, 0);
    g.globalCompositeOperation = 'source-in'; g.fillRect(0, 0, item.w, item.h); g.globalCompositeOperation = 'source-over';
  }
  return layer;
}

// 新しい番号は末尾に足し、既存の番号・答え・納品・過去のやり取りは保つ。
export function reviseBinOrder(input, { fromRelay = false } = {}) {
  return serial(async () => {
    const result = await reviseLocal(input);
    if (!fromRelay) forwardToPad('revise', input);
    return result;
  });
}
async function reviseLocal(input) {
  {
    if (!input || !nonempty(input.id) || !(await folder.has(input.id))) throw new Error('この注文の番号(id)は届いていません');
    if (state.stroke || isAdjusting() || isModalOpen()) throw new Error('描いている線・絵の調整・ダイアログを終えてから、やり直しを届けてください');
    const { id, items, addItems = [], questions = [], comment = '' } = input;
    if (!Array.isArray(items) || !Array.isArray(addItems) || !Array.isArray(questions)) throw new Error('直しの素材(items)・追加素材(addItems)・追加質問(questions)は配列にしてください');
    if (typeof comment !== 'string') throw new Error('全体へのひとこと(comment)は文字にしてください');
    let record = await getBinOrder(id);
    requireOpenOrder(record);
    const sent = (record.deliveries || []).filter((d) => d.status === '送った');
    if (!sent.length) throw new Error('まだ一度も送っていない注文は、やり直しできません');
    const used = new Set(), layers = new Map();
    for (const revision of items) {
      const item = record.order.items.find((it) => it.no === revision?.no);
      if (!item || used.has(revision.no)) throw new Error('直しの素材の番号(no)は、注文書から重ならないように選んでください');
      if (record.drawings.find((d) => d.no === revision.no)?.done) throw new Error(`素材 #${revision.no} は済なので、やり直しできません`);
      if (!sent.some((d) => d.items.some((it) => it.no === revision.no))) throw new Error(`素材 #${revision.no} は、まだ送っていません`);
      if (typeof revision.comment !== 'string') throw new Error('素材へのコメント(comment)は文字にしてください');
      used.add(revision.no); layers.set(revision.no, await reviewLayer(item, revision));
    }
    const append = (old, extra, label) => {
      let no = Math.max(0, ...old.map((it) => it.no));
      return extra.map((it) => {
        no++;
        if (!it || typeof it !== 'object' || Array.isArray(it) || (it.no !== undefined && it.no !== no)) throw new Error(`${label}の番号(no)は続きの #${no} にするか、省略してください`);
        return { ...it, no };
      });
    };
    const added = append(record.order.items, addItems, '追加素材').map((it) => ({ note: '', ...it }));
    const addedQuestions = append(record.order.questions, questions, '追加質問');
    const order = { ...record.order, edition: record.order.edition + 1,
      items: [...record.order.items, ...added], questions: [...record.order.questions, ...addedQuestions] };
    const checked = validateOrder(order);
    if (!checked.ok) throw new Error(checked.errors.join('\n'));
    await validateBaseImages(added);
    await saveActive();
    record = await getBinOrder(id);
    const revision = { edition: order.edition, at: new Date().toISOString(), comment,
      items: items.map((it) => ({ no: it.no, comment: it.comment, ...(it.marks ? { marks: it.marks } : {}), ...(it.png ? { png: it.png } : {}) })),
      addItems: added, questions: addedQuestions };
    let currentDoc = null;
    for (const it of items) {
      const drawing = record.drawings.find((d) => d.no === it.no);
      // 下絵の表示設定は保ち、前の Claude の印だけを置き換える。
      const withoutReview = (list) => list.filter((n) => !n.binReview).map((n) => ({ ...n,
        ...(n.children ? { children: withoutReview(n.children) } : {}) }));
      const project = drawing.deliveredProject || drawing.project;
      const doc = await env.docFromProject({ ...project, layers: withoutReview(project.layers) });
      doc.layers.push(layers.get(it.no));
      drawing.project = env.packDoc(doc); drawing.status = '直し';
      delete drawing.deliveredProject;
      drawing.revisionComment = it.comment; drawing.revisionEdition = order.edition;
      if (isBinItem() && active.id === id && active.no === it.no) currentDoc = doc;
    }
    record.order = order;
    record.drawings.push(...added.map(({ no }) => ({ no, status: 'まだ', project: null })));
    record.revisions = [...(record.revisions || []), revision];
    await folder.write(id, JSON.stringify(record));
    if (currentDoc) {
      const previous = active;
      const item = order.items.find((it) => it.no === previous.no);
      const refs = await refreshReferences(currentDoc, record, item);
      active = null;
      await env.loadDocument(currentDoc);
      const project = env.packDoc(currentDoc);
      active = { ...previous, refs, revisionComment: record.drawings.find((d) => d.no === previous.no).revisionComment,
        doc: currentDoc, saved: JSON.stringify(project), artwork: artworkSignature(project) };
      state.multi = []; state.selection = null; state.selectDraft = null; state.crop = null; state.maskMode = null;
    }
    selectedId = id; env.openWindow();
    emit('title'); emit('layers'); requestRender();
    await renderBin();
    say('binRevised', { title: order.title, edition: order.edition });
    return { ok: true, ...record };
  }
}

export function setBinAnswer(id, no, value) {
  return serial(async () => {
    const record = await getBinOrder(id), q = record.order.questions.find((q) => q.no === no);
    requireOpenOrder(record);
    if (!q) throw new Error('この番号の質問は、注文書にありません');
    const answer = { no, answer: q.answer };
    if (q.answer === 'choice') {
      if (!q.choices.includes(value)) throw new Error('答えは質問の選択肢から選んでください');
      answer.choice = value;
    } else if (q.answer === 'text') {
      if (typeof value !== 'string') throw new Error('答えは文字にしてください');
      answer.text = value;
    } else {
      const image = await pngImage(value?.png), baseNo = value.baseNo ?? null;
      if (baseNo !== null) {
        const item = record.order.items.find((i) => i.no === baseNo);
        if (!item) throw new Error('下地の素材の番号は、注文書から1つ選んでください');
        if (image.naturalWidth !== item.w || image.naturalHeight !== item.h) throw new Error('印と下地の大きさをそろえてください');
      }
      Object.assign(answer, { png: value.png, baseNo });
    }
    record.answers = [...(record.answers || []).filter((a) => a.no !== no), answer];
    await folder.write(id, JSON.stringify(record));
    return answer;
  });
}

async function itemCanvas(record, no) {
  const item = record.order.items.find((i) => i.no === no);
  if (!item) throw new Error('この番号の素材は、注文書にありません');
  const drawing = record.drawings.find((d) => d.no === no);
  const doc = drawing.project ? await env.docFromProject(artworkProject(drawing.project)) : new Doc(item.w, item.h);
  const canvas = createCanvas(doc.w, doc.h);
  composite(canvas.getContext('2d'), doc, null, true);
  return { doc, canvas };
}

// 2b の印の入力欄でも、この PNG を下地として使える。元の素材は変更しない。
export function getBinMarkBackground(id, no) {
  return serial(async () => {
    await saveActive();
    return (await itemCanvas(await getBinOrder(id), no)).canvas.toDataURL('image/png');
  });
}

const base64 = (bytes) => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

// 納品と同じ RGBA を比較する。左右対称なら「そのまま」を優先する。
function matchingReference(canvas, reference) {
  if (canvas.width !== reference.width || canvas.height !== reference.height) return null;
  const w = canvas.width, h = canvas.height;
  let same = true, flipped = true;
  for (let y = 0; y < h && (same || flipped); y += 32) {
    const height = Math.min(32, h - y);
    const a = canvas.getContext('2d').getImageData(0, y, w, height).data;
    const b = reference.getContext('2d').getImageData(0, y, w, height).data;
    for (let row = 0; row < height && (same || flipped); row++) for (let x = 0; x < w && (same || flipped); x++) {
      const i = (row * w + x) * 4, j = (row * w + w - 1 - x) * 4;
      for (let c = 0; c < 4; c++) {
        if (a[i + c] !== b[i + c]) same = false;
        if (a[i + c] !== b[j + c]) flipped = false;
      }
    }
  }
  return same ? false : flipped ? true : null;
}

async function sameAsReferences(record, no, canvas) {
  const project = record.drawings.find((d) => d.no === no)?.project;
  if (!project) return [];
  const refsOnly = (list) => list.flatMap((layer) => layer.binRef ? [layer] : layer.children ? refsOnly(layer.children) : []);
  const layers = refsOnly(project.layers);
  if (!layers.length) return [];
  const doc = await env.docFromProject({ ...project, layers }), matches = [];
  const sources = new Map([[record.order.id, record]]);
  for (const layer of referenceLayers(doc)) {
    if (layer.isGroup) continue;
    const [order, refNo] = JSON.parse(layer.binRefKey);
    if (!sources.has(order)) sources.set(order, await folder.has(order) ? await getBinOrder(order) : null);
    const source = sources.get(order)?.drawings.find((d) => d.no === refNo)?.project;
    // 下絵レイヤーは用紙に合わせて切り抜かれるので、元の寸法も確認する。
    if (!source || source.w !== canvas.width || source.h !== canvas.height) continue;
    const flipped = matchingReference(canvas, layer.canvas);
    if (flipped !== null) matches.push({ order, no: refNo, flipped });
  }
  return matches;
}

async function deliveryWarnings(payload) {
  const warnings = [], sources = new Map();
  for (const item of payload.items) for (const ref of item.sameAsRef || []) {
    if (!sources.has(ref.order)) sources.set(ref.order, await getBinOrder(ref.order));
    const name = sources.get(ref.order).order.items.find((it) => it.no === ref.no)?.name ?? `#${ref.no}`;
    const text = ref.flipped ? `下絵「${name}」を左右反転したものと同じです。` : `下絵「${name}」とそのまま同じです。`;
    warnings.push(`<p class="bin-ref-warning">${escapeHtml(`${item.name}: この絵は${text}このままでよければ送ってください。`)}</p>`);
  }
  return warnings.join('');
}

const deliveredElsewhere = (record, no) => (record.deliveries || []).some((d) => d.receivedFromOther
  && d.edition === record.order.edition && d.items.some((it) => it.no === no));

async function buildDelivery(id, nos, comment) {
  if (!Array.isArray(nos) || !nos.length || new Set(nos).size !== nos.length) throw new Error('送る素材の番号を、重ならない配列で指定してください');
  if (typeof comment !== 'string') throw new Error('ひとことは文字にしてください');
  if (completedOrders.has(id)) throw new Error('済の注文は納品できません');
  await saveActive();
  const record = await getBinOrder(id), { order } = record;
  requireOpenOrder(record);
  for (const no of nos) {
    const drawing = record.drawings.find((d) => d.no === no);
    if (drawing?.done) throw new Error(`素材 #${no} は済なので、納品できません`);
    if (deliveredElsewhere(record, no)) throw new Error(`素材 #${no} はこの版で別の端末から納品されています`);
    if (!order.items.some((i) => i.no === no) || drawing?.status !== '描いた' || !drawing.project) throw new Error(`素材 #${no} は「描いた」ものだけ送れます`);
  }
  const items = [];
  for (const no of nos) {
    const { doc, canvas } = await itemCanvas(record, no);
    const sameAsRef = await sameAsReferences(record, no, canvas);
    items.push({ no, name: order.items.find((i) => i.no === no).name, png: canvas.toDataURL('image/png'), psd: base64(writePsd(doc)),
      ...(sameAsRef.length ? { sameAsRef } : {}) });
  }
  const answers = [];
  for (const saved of record.answers || []) {
    const answer = { ...saved };
    if (answer.answer === 'mark' && answer.baseNo !== null) {
      const { canvas } = await itemCanvas(record, answer.baseNo);
      canvas.getContext('2d').drawImage(await pngImage(answer.png), 0, 0);
      answer.png = canvas.toDataURL('image/png');
    }
    answers.push(answer);
  }
  return { app: 'Kaiju', kind: 'kaiju-bin-delivery', v: 1, id, edition: order.edition,
    delivery: Math.max(0, ...(record.deliveries || []).map((d) => d.delivery)) + 1,
    dest: order.dest, comment, items, answers, at: new Date().toISOString() };
}

export function buildBinDelivery(id, nos, comment = '') {
  return serial(() => buildDelivery(id, nos, comment));
}

export function deliverBin(id, nos, comment = '') {
  return serial(async () => {
    const payload = await buildDelivery(id, nos, comment);
    // native は呼ぶ時点で調べる。ブラウザはファイル API を持たず、注文と同じ IDB に一括で預ける。
    const native = window.native;
    if (native && !native.binDeliver) throw new Error('怪獣便の納品に対応した Windows 版で開いてください');
    const result = native ? await native.binDeliver(payload) : payload;
    const record = await getBinOrder(id), status = native ? '送った' : '送り待ち';
    record.deliveries ||= [];
    record.deliveries.push({ ...result, status });
    for (const drawing of record.drawings) if (nos.includes(drawing.no)) drawing.status = status;
    await folder.write(id, JSON.stringify(record));
    // 書き出しを待つあいだにさらに描かれた場合は、その絵を保存して「描いた」に戻す。
    await saveActive();
    await renderBin();
    // iPad: すぐ中継へ(serial の外で。sync が markSent で serial を使うため)
    if (!native && padRelay?.paired()) setTimeout(() => syncBinRelay(), 0);
    return { ok: true, status, ...result };
  });
}

// iPad: 送り待ちの納品の一覧(中継へ送る中身)
export async function listBinOutbox() {
  const out = await listMemoOutbox();
  for (const record of await listBinOrders()) {
    if (record.cancellation) {
      const { status, from, ...payload } = record.cancellation;
      if (status === '送り待ち') out.push({ id: record.order.id, kind: 'cancel',
        payload: { ...payload, summary: payload.summary || cancellationSummary(record) } });
      continue;
    }
    for (const d of record.deliveries || []) {
      if (d.status !== '送り待ち') continue;
      const { status, ...payload } = d;
      out.push({ id: record.order.id, delivery: d.delivery, payload });
    }
  }
  return out;
}
// iPad: 中継へ送れた納品を「送った」に。素材の印も、送り待ちのものだけ「送った」に(あとで描き直したものは「描いた」のまま)
export function markBinDeliverySent(id, delivery) {
  if (delivery === 'cancel' || delivery?.kind === 'kaiju-bin-cancel') {
    return (async () => {
      if (!await folder.has(id)) return;
      const payload = delivery === 'cancel' ? (await getBinOrder(id)).cancellation : delivery;
      return markBinCancellationSent(id, payload);
    })();
  }
  return serial(async () => {
    const record = await getBinOrder(id);
    const d = (record.deliveries || []).find((x) => x.delivery === delivery && x.status === '送り待ち');
    if (!d) return;
    d.status = '送った';
    d.relayPending = true;
    // 送った中身は大きいので、記録には要る所だけ残す
    d.items = d.items.map(({ no, name }) => ({ no, name }));
    d.answers = d.answers.map(({ png, ...a }) => a);
    const nos = d.items.map((it) => it.no);
    for (const drawing of record.drawings) if (nos.includes(drawing.no) && drawing.status === '送り待ち') drawing.status = '送った';
    await folder.write(id, JSON.stringify(record));
  });
}
// PC が保存した納品を記録し、やり直しの元になる絵を PSD から作り直す。
export function applyRemoteDelivery(payload, entry, { web = false, own = false } = {}) {
  return serial(async () => {
    if (!payload?.id || !(await folder.has(payload.id))) return;
    const record = await getBinOrder(payload.id);
    if (record.cancellation || record.done || record.archived) return;
    record.deliveries ||= [];
    const items = payload.items || [];
    const nos = new Set(items.map((item) => item.no));
    const sameEdition = record.order.edition === payload.edition;
    const updateArt = !own && (!web || sameEdition);
    if (web) {
      record.deliveries = record.deliveries.filter((d) => {
        if (d.edition !== payload.edition || d.from) return true;
        if (own) return d.delivery !== payload.delivery || d.at !== payload.at;
        if (d.status !== '送り待ち' && !d.relayPending) return d.delivery !== entry.delivery;
        if (!d.items.some((item) => nos.has(item.no))) return true;
        for (const drawing of record.drawings) {
          if (!drawing.done && !nos.has(drawing.no) && d.items.some((item) => item.no === drawing.no)) drawing.status = '描いた';
        }
        return false;
      });
    }
    if (record.deliveries.some((d) => d.delivery === entry.delivery && !d.relayPending && d.status !== '送り待ち')) return;
    record.deliveries.push({ ...entry, status: '送った', from: entry.from || 'iPad',
      ...(!own && entry.from ? { receivedFromOther: true } : {}) });
    if (own && sameEdition) {
      for (const drawing of record.drawings) {
        if (!drawing.done && nos.has(drawing.no) && drawing.status === '送り待ち') drawing.status = '送った';
      }
    }
    for (const item of updateArt ? items : []) {
      const drawing = record.drawings.find((d) => d.no === item.no);
      if (!drawing || drawing.done) continue;
      try {
        const doc = readPsd(Uint8Array.from(atob(item.psd), (c) => c.charCodeAt(0)));
        if (doc.layers[0] && doc.layers[0].name === '用紙') doc.layers[0].paper = true;
        const project = env.packDoc(doc);
        const drawingHere = isBinItem() && active.id === payload.id && active.no === item.no;
        if (web && (drawing.project || drawingHere)) drawing.deliveredProject = project;
        else drawing.project = project;
      } catch (e) { console.warn('怪獣便: 納品の絵を読めませんでした', e); }
      drawing.status = '送った';
    }
    await folder.write(payload.id, JSON.stringify(record));
    await renderBin();
    say('binRemoteDelivered', { title: record.order.title });
  });
}

// 別の絵への切り替えは、呼び出し元が必ずこの完了を待ってから行う。
export function leaveBinItem() {
  return serial(async () => {
    if (!isBinItem()) return;
    await saveActive();
    active = null;
    state.selection = null; state.selectDraft = null; state.crop = null; state.maskMode = null;
    state.multi = [];
    emit('title');
  });
}

export function openBinItem(id, no) {
  return serial(async () => {
    if (state.stroke || isAdjusting() || isModalOpen()) throw new Error('描いている線・絵の調整・ダイアログを終えてから、素材を開いてください');
    if (completedOrders.has(id)) throw new Error('済の注文は開けません');
    await pruneCancelledRecords();
    let record = await getBinOrder(id);
    const item = record.order.items.find((i) => i.no === no);
    requireOpenOrder(record);
    if (!item) throw new Error('この番号の素材は、注文書にありません');
    if (record.drawings.find((d) => d.no === no)?.done) throw new Error('済の素材は開けません。下絵として使えます');
    if (!isBinItem() && !(await env.confirmUnsaved())) return false;
    await saveActive();
    record = await getBinOrder(id);
    const drawing = record.drawings.find((d) => d.no === no);
    const doc = drawing.project ? await env.docFromProject(drawing.project) : new Doc(item.w, item.h);
    const firstBase = !drawing.project && item.base !== undefined;
    if (firstBase) {
      const layer = new Layer(doc.w, doc.h, '元の絵');
      layer.ctx.drawImage(await baseImage(item), 0, 0);
      doc.layers.splice(1, 0, layer);
    }
    const refs = await refreshReferences(doc, record, item);
    if (firstBase) {
      // 元の絵だけでもそのまま納品できるよう、初めて開いた時点で保存する。
      drawing.project = env.packDoc(doc);
      drawing.status = '描いた';
      await folder.write(id, JSON.stringify(record));
    }
    // loadDocument から二重に保存しないよう、保存成功後にだけ関連付けを外す。
    active = null;
    await env.loadDocument(doc);
    state.selection = null; state.selectDraft = null; state.crop = null; state.maskMode = null;
    state.multi = [];
    const project = firstBase ? drawing.project : env.packDoc(doc);
    active = { id, no, doc, name: item.name, note: item.note, revisionComment: drawing.revisionComment, refs,
      saved: JSON.stringify(project), artwork: artworkSignature(project) };
    selectedId = id;
    emit('title'); emit('layers'); requestRender();
    await renderBin();
    say('binOpened', { name: item.name });
    return true;
  });
}

// WINDOWS に登録された通常の小窓の中身。外から来た文字はすべて escapeHtml を通す。
export async function renderBin() {
  const ticket = ++rendering, body = document.getElementById('kaiju-bin-body');
  if (!body) return;
  const records = (await listBinOrders()).sort((a, b) => Number(!!a.cancellation) - Number(!!b.cancellation));
  if (ticket !== rendering) return;
  const esc = escapeHtml, selected = records.find((r) => r.order.id === selectedId);
  const list = records.map((record) => {
    const { order, cancellation } = record;
    return `<button class="bin-order${cancellation ? ' bin-cancelled' : ''}" data-bin-order="${esc(order.id)}" aria-pressed="${order.id === selectedId}">${esc(order.title)}<small>${esc(order.id)} ・ 第${order.edition}版 ・ 形態 ${order.form} ・ ${order.items.length} 素材${cancellation ? ` ・ ${cancelLabel(record)}` : ''}</small></button>`;
  }).join('');
  body.innerHTML = `<div class="bin-relay"></div><div class="bin-orders">${list || '<p>届いた注文書は、まだありません。</p>'}</div>`;
  renderRelay(body.querySelector('.bin-relay'));
  for (const b of body.querySelectorAll('[data-bin-order]')) b.onclick = () => env.safe(async () => { selectedId = b.dataset.binOrder; await renderBin(); });
  if (!selected) return;
  const { order, drawings } = selected;
  const renderItem = (item) => {
    const drawing = drawings.find((d) => d.no === item.no);
    return `<button data-bin-no="${item.no}" ${selected.cancellation || drawing.done ? 'disabled' : ''}><strong>#${item.no} ${esc(item.name)}</strong><span>${item.w} × ${item.h} px ・ <b class="bin-status">${esc(drawing.done ? '済' : drawing.status)}</b></span><small>${esc(item.note)}</small>${drawing.revisionEdition ? `<small class="bin-revision-comment">Claude (第${drawing.revisionEdition}版): ${esc(drawing.revisionComment || 'コメントなし')}</small>` : ''}</button>`;
  };
  const doneItems = order.items.filter((i) => drawings.find((d) => d.no === i.no)?.done);
  const detail = document.createElement('section');
  detail.className = 'bin-detail';
  detail.innerHTML = `<h3>${esc(order.title)}</h3><p class="bin-purpose">${esc(order.purpose)}</p>
    <p class="pop-note">注文 ${esc(order.id)} ・ 第${order.edition}版 ・ 形態 ${order.form}<br>PC の置き場所: ${esc(order.dest)}</p>
    ${selected.cancellation ? `<p data-bin-cancelled><strong>${cancelLabel(selected)}</strong>${selected.cancellation.status === '送り待ち' ? ' ・ 送り待ち' : ''}<br>${esc(selected.cancellation.reason || '理由なし')}</p>` : '<button data-bin-cancel>キャンセル</button>'}
    <h4>素材</h4><div class="bin-items">${order.items.filter((i) => !doneItems.includes(i)).map(renderItem).join('')}</div>
    ${doneItems.length ? `<details class="bin-done" data-bin-done><summary>済(${doneItems.length})</summary><div class="bin-items">${doneItems.map(renderItem).join('')}</div></details>` : ''}
    ${revisionHistory(selected)}
    <h4>質問</h4><div class="bin-questions"></div>
    <button data-bin-deliver ${!selected.cancellation && drawings.some((d) => !d.done && d.status === '描いた') ? '' : 'disabled'}>納品する</button>
    <p class="pop-note">描いて保存した素材を送れます。iPad は PC とつながるまで送り待ちです。</p><div class="bin-delivery"></div>`;
  body.append(detail);
  const cancelButton = detail.querySelector('[data-bin-cancel]');
  if (cancelButton) cancelButton.onclick = () => env.safe(async () => {
    const result = await openModal({ title: `「${order.title}」をキャンセル`,
      body: '<label>理由のひとこと(空でもよい)<input data-bin-cancel-reason maxlength="2000"></label>',
      buttons: [{ label: 'やめる', value: false }, { label: 'キャンセルする', value: true, primary: true }] });
    if (!result.value) return false;
    return cancelBinOrder({ id: order.id, reason: result.body.querySelector('input').value });
  });
  for (const b of detail.querySelectorAll('[data-bin-no]')) b.onclick = () => env.safe(() => openBinItem(order.id, Number(b.dataset.binNo)));
  renderQuestions(detail.querySelector('.bin-questions'), selected);
  if (selected.cancellation) for (const input of detail.querySelectorAll('.bin-questions input, .bin-questions textarea, .bin-questions select, .bin-questions button')) input.disabled = true;
  detail.querySelector('[data-bin-deliver]').onclick = () => env.safe(async () => {
    // 選択画面を開く直前にも、編集中の素材を保存して最新の候補を出す。
    await saveBinItem();
    const record = await getBinOrder(order.id);
    const host = document.querySelector('#kaiju-bin-body .bin-delivery');
    if (selectedId === order.id && host) renderDelivery(host, record);
  });
}

// 中継(iPad ⇄ PC)のつなぎ方。PC = 組む番号を出す・組んだ iPad / iPad = 番号を入れる・今すぐやり取り
function defaultDeviceName() {
  const { userAgent, platform, maxTouchPoints } = navigator;
  if (/iPad/.test(userAgent) || (platform === 'MacIntel' && maxTouchPoints > 1)) return 'iPad';
  if (/iPhone/.test(userAgent)) return 'iPhone';
  if (/Android/.test(userAgent)) return /Mobile/.test(userAgent) ? 'Android スマホ' : 'Android タブレット';
  return 'ブラウザ端末';
}

async function renderRelay(host) {
  const esc = escapeHtml, native = relayNative();
  if (native) {
    const s = await native.binRelayStatus();
    const state = !s.configured ? '中継の場所がまだ決まっていません' : s.connected ? '中継とつながっています' : `中継につながっていません${s.lastError ? `(${esc(s.lastError)})` : ''}`;
    host.innerHTML = `<details class="bin-relay-box"${pairCode || relayOpen ? ' open' : ''}><summary>端末とのやり取り: ${state}</summary>
      ${pairCode ? `<p class="bin-pair-code" data-bin-pair-code>${esc(pairCode.code.slice(0, 4))} ${esc(pairCode.code.slice(4))}</p>
        <p class="pop-note">つなぐ端末の Kaiju の怪獣便に、この番号を入れてください(${new Date(pairCode.expires).toLocaleTimeString()} まで・1回だけ)</p>` : ''}
      <button data-bin-pair-start ${s.configured ? '' : 'disabled'}>端末とつなぐ(番号を出す)</button>
      <button data-bin-relay-pull ${s.configured ? '' : 'disabled'}>今すぐ受け取る</button>
      <div class="bin-devices"></div><p class="bin-relay-error" role="alert"></p></details>`;
    const error = (e) => { host.querySelector('.bin-relay-error').textContent = e.message || String(e); };
    host.querySelector('[data-bin-pair-start]').onclick = () => native.binRelayPairStart().then((r) => { pairCode = r; return renderBin(); }).catch(error);
    host.querySelector('[data-bin-relay-pull]').onclick = () => native.binRelayPull().then(() => renderBin()).catch(error);
    if (s.configured && host.querySelector('details').open) {
      native.binRelayDevices().then(({ devices }) => {
        const box = host.querySelector('.bin-devices');
        if (!box) return;
        box.innerHTML = devices.length ? `<p class="pop-note">つないだ端末</p>${devices.map((d) => `<div class="bin-device">${esc(d.name)} <small>${esc(new Date(d.at).toLocaleString())}</small> <button data-bin-unpair="${esc(d.id)}" aria-label="${esc(d.name)}の組みを外す">外す</button></div>`).join('')}` : '';
        for (const b of box.querySelectorAll('[data-bin-unpair]')) b.onclick = () => native.binRelayUnpair(b.dataset.binUnpair).then(() => renderBin()).catch(error);
      }).catch(error);
    }
    host.querySelector('details').ontoggle = (e) => {
      if (e.target.open === relayOpen) return; // 描き直しで開いたときは、何もしない
      relayOpen = e.target.open;
      if (!relayOpen) pairCode = null;
      renderBin();
    };
    return;
  }
  if (!padRelay) { host.innerHTML = ''; return; }
  const s = padRelay.status();
  if (!padRelay.url) { host.innerHTML = '<p class="pop-note">中継の場所がまだ決まっていません</p>'; return; }
  if (!s.paired) {
    const name = defaultDeviceName();
    host.innerHTML = `<div class="bin-relay-box"><p><strong>PC とつなぐ</strong></p>
      <p class="pop-note">PC の Kaiju の怪獣便で「端末とつなぐ」を押すと出る、8文字の番号を入れてください</p>
      <label>組む番号 <input data-bin-pair-input inputmode="latin" autocapitalize="characters" autocomplete="off" maxlength="9" placeholder="ABCD EFGH"></label>
      <label>端末の名前 <input data-bin-device-name maxlength="40" value="${esc(name)}"></label>
      <button data-bin-pair>つなぐ</button><p class="bin-relay-error" role="alert">${esc(s.lastError || '')}</p></div>`;
    host.querySelector('[data-bin-pair]').onclick = () => env.safe(async () => {
      try {
        await padRelay.pair(host.querySelector('[data-bin-pair-input]').value, host.querySelector('[data-bin-device-name]').value.trim() || name);
        say('binRelayPaired');
        await syncBinRelay();
      } catch (e) { host.querySelector('.bin-relay-error').textContent = e.message || String(e); }
    });
    return;
  }
  const device = padRelay.device();
  host.innerHTML = `<div class="bin-relay-box"><p>PC とつながっています${device?.name ? ` (${esc(device.name)})` : ''}${s.syncing ? '(やり取り中…)' : ''}</p>
    <p class="pop-note">${s.lastSync ? `最後のやり取り: ${esc(new Date(s.lastSync).toLocaleTimeString())}` : ''}</p>
    <button data-bin-sync>今すぐやり取り</button> <button data-bin-forget>この端末の組みを外す</button>
    <p class="bin-relay-error" role="alert">${esc(s.lastError || '')}</p></div>`;
  host.querySelector('[data-bin-sync]').onclick = () => env.safe(async () => { if (await syncBinRelay()) say('binRelaySynced'); });
  host.querySelector('[data-bin-forget]').onclick = () => env.safe(async () => {
    try { await padRelay.forget(); await renderBin(); }
    catch (e) { host.querySelector('.bin-relay-error').textContent = e.message || String(e); }
  });
}

function revisionHistory(record) {
  const esc = escapeHtml, { order } = record;
  const editions = [{ edition: 1, at: order.at, comment: '', items: [] }, ...(record.revisions || [])];
  return `<details class="bin-history" open><summary>版ごとのやり取り</summary>${editions.map((revision) => {
    const deliveries = (record.deliveries || []).filter((d) => d.edition === revision.edition);
    return `<section data-bin-edition="${revision.edition}"><h4>第${revision.edition}版</h4><p class="pop-note">${esc(revision.at)}</p>
      <p>Claude: ${esc(revision.comment || (revision.edition === 1 ? '最初の注文' : 'ひとことなし'))}</p>
      ${revision.items.map((it) => `<p>直し #${it.no} ${esc(order.items.find((item) => item.no === it.no)?.name || '')}: ${esc(it.comment)}</p>`).join('')}
      ${(revision.addItems || []).map((it) => `<p>追加素材 #${it.no} ${esc(it.name)}</p>`).join('')}
      ${(revision.questions || []).map((q) => `<p>追加質問 #${q.no} ${esc(q.text)}</p>`).join('')}
      ${deliveries.map((d) => `<p class="bin-history-delivery">${esc(d.at)} ・ 納品${d.delivery} ・ ${esc(d.status)}${d.from ? ` ・ ${esc(d.from)}` : ''} ・ ${d.items.map((it) => `#${it.no}`).join(', ')}<br>こちらのひとこと: ${esc(d.comment || 'なし')}</p>`).join('')}</section>`;
  }).join('')}</details>`;
}

function renderQuestions(host, record) {
  const { order } = record, esc = escapeHtml;
  if (!order.questions.length) { host.textContent = '質問はありません。'; return; }
  for (const q of order.questions) {
    const saved = (record.answers || []).find((a) => a.no === q.no);
    const row = document.createElement('fieldset');
    row.dataset.binQuestion = q.no;
    row.innerHTML = `<legend>#${q.no} ${esc(q.text)} <span class="bin-answered" role="status">${saved ? '回答済み' : ''}</span></legend>`;
    const save = async (value) => {
      await setBinAnswer(order.id, q.no, value);
      row.querySelector('.bin-answered').textContent = '回答済み';
    };
    if (q.answer === 'choice') {
      row.innerHTML += q.choices.map((c, i) => `<button data-bin-choice="${i}" aria-pressed="${saved?.choice === c}">${esc(c)}</button>`).join('');
      for (const b of row.querySelectorAll('[data-bin-choice]')) b.onclick = () => env.safe(async () => {
        await save(q.choices[Number(b.dataset.binChoice)]);
        for (const other of row.querySelectorAll('[data-bin-choice]')) other.setAttribute('aria-pressed', String(other === b));
      });
    } else if (q.answer === 'text') {
      row.innerHTML += `<textarea aria-label="${esc(q.text)}" data-bin-text rows="3">${esc(saved?.text || '')}</textarea>`;
      const input = row.querySelector('textarea');
      input.oninput = () => env.safe(() => save(input.value));
    } else {
      row.innerHTML += '<button data-bin-mark>印を付ける</button><div class="bin-mark-editor"></div>';
      row.querySelector('[data-bin-mark]').onclick = () => env.safe(async () => {
        const latest = (await getBinAnswers(order.id)).find((a) => a.no === q.no);
        await renderMark(row.querySelector('.bin-mark-editor'), order, latest, save);
      });
    }
    host.append(row);
  }
}

// 怪獣便ウィンドウ内の入力欄。下地は表示だけで、透明な印だけを答えとして保存する。
async function renderMark(host, order, saved, save) {
  host.innerHTML = `<label>下地 <select data-bin-base><option value="">白紙</option>${order.items.map((it) => `<option value="${it.no}">#${it.no} ${escapeHtml(it.name)}</option>`).join('')}</select></label>
    <p class="pop-note">指やペンで印を付けると保存します。下地を変えると印は白紙に戻ります。</p>
    <canvas data-bin-mark-canvas aria-label="印を描く欄"></canvas><button data-bin-clear>印を消す</button><button data-bin-mark-close>閉じる</button>`;
  const select = host.querySelector('select'), canvas = host.querySelector('canvas'), ctx = canvas.getContext('2d');
  select.value = saved?.baseNo == null ? '' : String(saved.baseNo);
  let baseNo = null, revision = 0, pointer = null, ready = false;
  const setup = async (answer) => {
    const ticket = ++revision;
    ready = false;
    const no = select.value === '' ? null : Number(select.value), item = order.items.find((it) => it.no === no);
    const background = item ? await getBinMarkBackground(order.id, no) : null;
    const image = answer?.png ? await pngImage(answer.png) : null;
    if (ticket !== revision) return;
    baseNo = no;
    canvas.width = item?.w || image?.naturalWidth || 320;
    canvas.height = item?.h || image?.naturalHeight || 240;
    canvas.style.width = `min(100%, ${240 * canvas.width / canvas.height}px)`;
    canvas.style.backgroundImage = background ? `url("${background}")` : 'none';
    if (image) ctx.drawImage(image, 0, 0);
    ready = true;
  };
  const persist = () => save({ baseNo, png: canvas.toDataURL('image/png') });
  select.onchange = () => env.safe(async () => { await setup(null); });
  host.querySelector('[data-bin-clear]').onclick = () => env.safe(async () => {
    if (!ready || pointer !== null) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    await persist();
  });
  host.querySelector('[data-bin-mark-close]').onclick = () => { ++revision; host.replaceChildren(); };
  const point = (e) => {
    const r = canvas.getBoundingClientRect();
    return [(e.clientX - r.left) * canvas.width / r.width, (e.clientY - r.top) * canvas.height / r.height];
  };
  let last;
  const dot = (p) => {
    ctx.fillStyle = '#e03040';
    ctx.beginPath(); ctx.arc(...p, Math.max(canvas.width, canvas.height) / 160, 0, Math.PI * 2); ctx.fill();
  };
  canvas.onpointerdown = (e) => {
    if (!ready || pointer !== null || e.button > 0) return;
    e.preventDefault(); e.stopPropagation();
    pointer = e.pointerId;
    try { canvas.setPointerCapture(pointer); } catch { /* 合成イベントなど、捕まえられなくても欄の中では描ける。 */ }
    select.disabled = true;
    last = point(e); dot(last);
  };
  canvas.onpointermove = (e) => {
    if (e.pointerId !== pointer) return;
    e.preventDefault();
    const p = point(e);
    ctx.strokeStyle = '#e03040'; ctx.lineWidth = Math.max(canvas.width, canvas.height) / 80;
    ctx.lineCap = 'round'; ctx.beginPath(); ctx.moveTo(...last); ctx.lineTo(...p); ctx.stroke(); last = p;
  };
  const finish = (e) => {
    if (e.pointerId !== pointer) return;
    pointer = null; select.disabled = false;
    return env.safe(persist);
  };
  canvas.onpointerup = canvas.onpointercancel = canvas.onlostpointercapture = finish;
  await setup(saved);
}

function renderDelivery(host, record) {
  const { order, drawings } = record;
  const items = order.items.filter((it) => !deliveredElsewhere(record, it.no) && drawings.some((d) => d.no === it.no && !d.done && d.status === '描いた'));
  host.innerHTML = `<fieldset><legend>送る素材</legend>${items.map((it) => `<label class="bin-send-item"><input type="checkbox" data-bin-send-no="${it.no}" checked> #${it.no} ${escapeHtml(it.name)}</label>`).join('')}
    <label>ひとこと（空でもかまいません）<textarea data-bin-comment rows="3"></textarea></label>
    <button data-bin-send ${items.length ? '' : 'disabled'}>送る</button><button data-bin-cancel>やめる</button><p class="bin-delivery-error" role="alert"></p></fieldset>`;
  const button = host.querySelector('[data-bin-send]'), fieldset = host.querySelector('fieldset');
  for (const input of host.querySelectorAll('[data-bin-send-no]')) input.onchange = () => {
    button.disabled = !host.querySelector('[data-bin-send-no]:checked');
  };
  host.querySelector('[data-bin-cancel]').onclick = () => host.replaceChildren();
  button.onclick = async () => {
    if (fieldset.disabled || button.disabled) return;
    const nos = [...host.querySelectorAll('[data-bin-send-no]:checked')].map((el) => Number(el.dataset.binSendNo));
    const comment = host.querySelector('[data-bin-comment]').value;
    fieldset.disabled = true;
    try {
      const warnings = await deliveryWarnings(await buildBinDelivery(order.id, nos, comment));
      if (warnings) {
        const { value } = await openModal({ title: '納品', body: warnings,
          buttons: [{ label: 'やめる', value: false }, { label: '送る', value: true, primary: true }] });
        if (!value) return false;
      }
      const result = await deliverBin(order.id, nos, comment);
      say(result.status === '送り待ち' ? 'binQueued' : 'binDelivered');
      return result;
    } catch (err) {
      host.querySelector('.bin-delivery-error').textContent = err.message || String(err);
      say('binDeliveryFailed', { reason: err.message || String(err) });
      return false;
    } finally { fieldset.disabled = false; }
  };
}
