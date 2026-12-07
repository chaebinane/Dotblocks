/* dot-tunes-link.js — 닷게임즈 공용 Dot Tunes 연결 모듈
 * SPDX-License-Identifier: CC0-1.0
 *
 * Dot Tunes(Windows 앱)가 켜져 있으면 게임은 블루투스에 직접 붙지 않고 이 모듈을 통해
 * 닷패드를 씁니다. 사용자는 연결 단추를 누르거나 기기를 고를 필요가 없습니다.
 * Dot Tunes가 없으면 openDotTunes()가 null을 돌려주고, 게임은 기존 직접 연결 흐름을
 * 그대로 씁니다.
 *
 * 세 게임(Dot Blocks · Dot77 · Dot Simon)이 같은 SDK·구조라 이 파일 하나를 공유합니다.
 * 게임별로 고치지 말고, 고칠 일이 생기면 세 곳에 같이 반영하세요.
 */

const BASE = 'http://127.0.0.1:8291';
const ASK_TIMEOUT = 3000;

/* Dot Tunes가 없으면 fetch가 그냥 실패합니다. 그건 오류가 아니라 "앱이 없다"는 정상적인
   답이므로 조용히 null을 돌려줍니다. 타임아웃을 두는 이유는, 포트는 열려 있는데 응답이
   없는 상태에서 게임 시작이 무한정 막히는 것을 막기 위해서입니다. */
async function ask(path, init) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ASK_TIMEOUT);
  try {
    const res = await fetch(BASE + path, { credentials: 'omit', signal: ctl.signal, ...init });
    if (!res.ok) return { __httpError: res.status };
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Dot Tunes가 켜져 있고 닷패드가 한 대 이상인지만 확인한다. 부작용 없음. */
export async function probeDotTunes() {
  const r = await ask('/connect');
  if (!r) return { available: false, reason: 'no-app' };
  if (r.__httpError) return { available: false, reason: 'forbidden', status: r.__httpError };
  if (r.app !== 'dot-tunes') return { available: false, reason: 'legacy-mate' };
  return { available: true, devices: r.devices || [], info: r };
}

/**
 * Dot Tunes로 닷패드를 쓴다.
 * @returns {Promise<null | object>} 쓸 수 없으면 null — 호출한 쪽은 직접 연결로 넘어가면 된다.
 */
export async function openDotTunes({ onKey, onDevices, onError } = {}) {
  const probe = await probeDotTunes();
  if (!probe.available) return null;
  /* 기기가 0대여도 링크를 연다. Dot Tunes가 켜져 있다는 것 자체가 "이 창은 Dot Tunes를 쓴다"는
     뜻이고, 앱이 끊긴 닷패드를 알아서 다시 붙이므로 게임은 기다리기만 하면 됩니다. 처음 열 때
     닷패드가 꺼져 있던 경우도 여기에 해당합니다 — 나중에 켜면 devices 이벤트로 올라오므로
     사용자가 연결 단추를 누를 일이 없습니다. */
  let devices = probe.devices;
  let closed = false;
  let es = null;

  const firstDevice = () => devices[0] || null;
  /* 320은 30×10셀. /connect가 알려주는 값을 쓰되, 없으면 320 기준으로 넘어갑니다. */
  const graphicCells = () => {
    const d = firstDevice();
    return d && d.graphicCols && d.graphicLines ? d.graphicCols * d.graphicLines : 300;
  };
  const brailleCells = () => {
    const d = firstDevice();
    return d && d.brailleCells ? d.brailleCells : 20;
  };

  function openEvents() {
    if (closed) return;
    try {
      es = new EventSource(BASE + '/events');
    } catch (e) {
      onError && onError(e);
      return;
    }
    es.addEventListener('devices', (e) => {
      try {
        devices = JSON.parse(e.data).devices || [];
      } catch { devices = []; }
      onDevices && onDevices(devices);
    });
    es.addEventListener('key', (e) => {
      let k;
      try { k = JSON.parse(e.data); } catch { return; }
      /* Dot Tunes는 해석된 키(KeyFunction1 등)와 함께 누름·뗌의 raw 값(KeyRawFunction ·
         KeyRawPerkins)도 보냅니다. 게임 SDK 3.0.0은 raw를 내지 않으므로 게임 쪽 키 처리는
         이것을 모릅니다. 한 번 누르면 raw(누름) · 해석된 키 · raw(뗌)가 연달아 오는데,
         그대로 넘기면 한 번 누른 것이 여러 번으로 보일 수 있어 여기서 버립니다. */
      if (typeof k.keyCode === 'string' && k.keyCode.startsWith('KeyRaw')) return;
      onKey && onKey(k.keyCode, k.detail || '', k);
    });
    /* 끊기면 브라우저가 알아서 다시 붙습니다(서버 retry: 2000). 여기서 close()를 부르면
       그 자동 재접속을 막아버리므로 건드리지 않습니다. */
    es.onerror = () => { if (!closed) onError && onError(new Error('events-disconnected')); };
  }
  openEvents();

  function send(graphicHex, textHex, targets) {
    if (closed) return Promise.resolve(null);
    const body = { SENDER: 'CANVAS', TYPE: 'PRINT_DOTPAD' };
    if (graphicHex != null) body.GRAPHIC_HEX = graphicHex;
    if (textHex != null) body.TEXT_HEX = textHex;
    if (targets && targets.length) body.TARGETS = targets;
    return ask('/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  return {
    get devices() { return devices; },
    get deviceCount() { return devices.length; },
    /* 화면에 기기 이름을 보여줄 때 쓸 이름. 사용자가 붙인 별명이 있으면 그쪽이 우선. */
    get label() {
      const d = firstDevice();
      return d ? (d.alias || d.name || 'DotPad') : '';
    },
    /* Dot Tunes 설정에서 "닷패드 키로 웹 화면 넘기기"를 끄면 키가 오지 않는다. */
    get keyInput() {
      const d = firstDevice();
      return d ? d.keyInput !== false : false;
    },
    send,
    /* SDK의 displayAllUp/displayAllDown에 해당. 전송 경로를 건너뛰는 진단에 쓴다. */
    allUp() { return send('ff'.repeat(graphicCells()), 'ff'.repeat(brailleCells())); },
    allDown() { return send('00'.repeat(graphicCells()), '00'.repeat(brailleCells())); },
    close() { closed = true; if (es) { try { es.close(); } catch {} es = null; } },
  };
}
