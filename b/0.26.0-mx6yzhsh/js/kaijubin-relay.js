// 怪獣便の中継に、各端末の Web 版からつなぐ
//   ・組む: PC の Kaiju に出る8文字の番号を入れると、中継から合言葉をもらう(この端末の localStorage に持つ)
//   ・受け取る: 中継の pad の箱 → 注文書は receiveOrder、やり直しは reviseOrder → 受け取った所まで消す
//   ・送る: 送り待ちの納品(outbox)を pc の箱へ → markSent
//   画面にも DOM にも触らない(kaijubin.js が使う。動作確認は tests/relay-flow.test.mjs)
// 中継の場所は relay-url.js(scripts/deploy-relay.ps1 が書く)
import { RELAY_URL } from './relay-url.js';
export { RELAY_URL };

const TOKEN = 'kaiju.binRelay.token', DEVICE = 'kaiju.binRelay.device';
// 線を描いている途中などで、いま受け取れないやり直し(あとでもう一度)
const LATER = /終えてから/;

export function createPadRelay({ url = RELAY_URL, fetch = globalThis.fetch?.bind(globalThis), storage, receiveOrder, reviseOrder, cancelOrder, doneOrder, receiveDelivery, outbox, markSent, markCancelSent, markMemoSent, log = () => {} }) {
  let syncing = null;
  const st = { lastSync: null, lastError: '', received: 0, sent: 0 };
  const token = () => storage.get(TOKEN) || '';
  const device = () => { try { return JSON.parse(storage.get(DEVICE) || 'null'); } catch { return null; } };

  async function call(method, p, body, auth = true) {
    if (!url) throw new Error('中継の場所が決まっていません');
    const headers = {};
    if (auth) headers.authorization = `Bearer ${token()}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    let res;
    try {
      res = await fetch(url + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch { throw new Error('中継につながりません(ネットを確かめてください)'); }
    let data = null;
    try { data = await res.json(); } catch { /* 中身なし */ }
    if (res.status === 401 && auth) {
      storage.remove(TOKEN); storage.remove(DEVICE);
      throw new Error('PC との組みが外れました。もう一度つないでください');
    }
    if (!res.ok) throw new Error(data?.error || `中継が ${res.status} を返しました`);
    return data;
  }

  async function flush() {
    for (const { id, delivery, payload } of await outbox()) {
      const cancelled = payload.kind === 'kaiju-bin-cancel';
      const memo = payload.kind === 'kaiju-memo';
      await call('POST', '/send', { box: 'pc', kind: memo ? 'memo' : cancelled ? 'cancel' : 'delivery', body: payload });
      if (memo) await markMemoSent(id);
      else if (cancelled) await markCancelSent(id, payload);
      else await markSent(id, delivery);
      st.sent++;
    }
  }

  async function pull() {
    for (let round = 0; round < 50; round++) {
      const { messages, more } = await call('GET', '/inbox?box=pad&after=0');
      if (!messages.length) return;
      for (const m of messages) {
        try {
          if (m.kind === 'order') await receiveOrder(m.body);
          else if (m.kind === 'revise') await reviseOrder(m.body);
          else if (m.kind === 'cancel') await cancelOrder(m.body);
          else if (m.kind === 'done') await doneOrder(m.body);
          else if (m.kind === 'delivered') await receiveDelivery?.(m.body, {
            delivery: m.delivery ?? m.body.delivery, from: m.from === 'pc' && !m.fromId ? 'PC' : m.from,
            own: !!m.fromId && m.fromId === device()?.id,
          });
          st.received++;
        } catch (e) {
          const msg = e?.message || String(e);
          if (['revise', 'cancel', 'done'].includes(m.kind) && LATER.test(msg)) return; // 消さずに、次の見回りでもう一度
          if (m.kind === 'delivered') throw e; // 保存できるまで箱に残す
          // すでに届いている注文書などは、そのまま消す
          if (!/すでに届いています/.test(msg)) { st.lastError = msg; log(msg); }
        }
        await call('POST', '/ack', { box: 'pad', upto: m.seq });
      }
      if (!more) return;
    }
  }

  return {
    get url() { return url; },
    paired: () => !!token(),
    device,
    status: () => ({ ...st, paired: !!token(), syncing: !!syncing }),
    async pair(code, name = 'iPad') {
      const clean = String(code || '').toUpperCase().replace(/[\s-]/g, '');
      if (!/^[A-Z0-9]{8}$/.test(clean)) throw new Error('組む番号は8文字です');
      const r = await call('POST', '/pair', { code: clean, name }, false);
      storage.set(TOKEN, r.token);
      storage.set(DEVICE, JSON.stringify(r.device));
      st.lastError = '';
      return r.device;
    },
    async forget() {
      if (syncing) await syncing;
      const id = device()?.id;
      if (id && token()) {
        try { await call('DELETE', `/devices/${encodeURIComponent(id)}`); }
        catch (e) { if (token()) throw e; } // すでに PC で外していた場合
      }
      storage.remove(TOKEN); storage.remove(DEVICE);
    },
    // 先に届いた納品を反映し、まだ送り待ちのものを送る(同時には1つだけ)
    sync() {
      if (!token()) return Promise.resolve(false);
      if (syncing) return syncing;
      syncing = (async () => {
        try { await pull(); await flush(); st.lastSync = new Date().toISOString(); st.lastError = ''; return true; }
        catch (e) { st.lastError = e?.message || String(e); log(st.lastError); return false; }
        finally { syncing = null; }
      })();
      return syncing;
    },
  };
}
