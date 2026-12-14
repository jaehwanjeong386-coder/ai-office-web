/* AI 비서실 대시보드 (PC 웹) — 폰 미니앱과 같은 카카오톡 스타일 UI
 * - Google 로그인 게이트: ID 토큰을 릴레이에서 검증하고 24시간 세션을 받는다.
 * - 세션 토큰은 sessionStorage 에만 둔다(탭을 닫으면 사라짐). localStorage 사용 금지.
 * - 비밀값은 이 파일과 config.js 어디에도 두지 않는다.
 * - 제미나이 모델은 UI 없이 gemini-2.5-flash-lite 로 고정한다(폰 미니앱과 동일).
 */
(function () {
  'use strict';

  var CFG = window.AI_OFFICE_CONFIG || {};

  var KEYS = {
    session: 'aiOffice.session',
    tab: 'aiOffice.tab',
    mode: 'aiOffice.mode',
    turns: 'aiOffice.turns',
    participants: 'aiOffice.participants',
    directTarget: 'aiOffice.target',
    roomTarget: 'aiOffice.roomTarget',
    tidy: 'aiOffice.tidy',
    // 화면에서만 숨긴 기준 시각(비밀값 아님). 이 시각 이전 대화는 화면에서 감춘다.
    clearedBefore: 'aiOffice.clearedBefore'
  };

  var NAMES = {
    pickle: '피클AI',
    gemini: '제미나이',
    cue: 'Cue',
    web: '메타 뮤즈',
    'agent-room': '메타 뮤즈' // 옛 기록만
  };
  var CHARS = { pickle: '피', gemini: 'G', cue: 'C', muse: '뮤' };

  // 회의 참여자 조합 — 순서가 곧 턴 순서다. 기본은 피클+제미나이.
  var PARTICIPANT_SETS = {
    'pickle,gemini': ['pickle', 'gemini'],
    'pickle,cue': ['pickle', 'cue'],
    'pickle,gemini,cue': ['pickle', 'gemini', 'cue']
  };
  var DEFAULT_PARTICIPANTS = 'pickle,gemini';

  // 회의 턴 수 — 릴레이는 1~10턴을 받는다. 9턴은 3인 x 3라운드용.
  var TURN_CHOICES = [4, 6, 8, 9];
  var DEFAULT_TURNS = 4;

  // 제미나이 모델 — 화면에 고르는 UI 없이 이 값으로 고정한다.
  var DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash-lite';

  var OFFICE_POLL_MS = 25000; // 비서실 지시: 25초
  var ROOM_POLL_MS = 28000;   // 에이전트 채팅방: 28초
  var HEADER_RE = /^\[자동 회의\s*(\d+)\s*\/\s*(\d+)\]\s*주제:\s*/;

  var state = {
    session: null,
    tab: 'room',
    mode: 'once',
    turns: DEFAULT_TURNS,
    participants: DEFAULT_PARTICIPANTS,
    tidy: false,
    reply: null,
    clearedBefore: null,
    conclusionOpen: false,
    replyIndex: Object.create(null),
    officeTarget: 'pickle',
    roomTarget: 'pickle',
    officeItems: [],
    roomItems: [],
    acked: Object.create(null),
    officeTimer: null,
    roomTimer: null,
    officeBusy: false,
    roomBusy: false,
    lastOfficeSync: null,
    lastRoomSync: null
  };

  function $(id) { return document.getElementById(id); }

  /* ------------------------------------------------------------------ */
  /* 공통 유틸                                                           */
  /* ------------------------------------------------------------------ */

  function relayBase() {
    return String(CFG.RELAY_URL || '').trim().replace(/\/+$/, '');
  }

  function configReady() {
    var clientId = String(CFG.GOOGLE_CLIENT_ID || '').trim();
    var url = relayBase();
    if (!clientId || !url) return false;
    if (/YOUR_|EXAMPLE|example\.com/i.test(clientId)) return false;
    if (/YOUR-|YOUR_|example/i.test(url)) return false;
    if (!/^https?:\/\//i.test(url)) return false;
    return true;
  }

  function stripHeader(message) {
    var text = String(message || '');
    if (HEADER_RE.test(text)) text = text.replace(HEADER_RE, '');
    var quoted = text.indexOf('\n\n상대 직전 답변:');
    if (quoted !== -1) text = text.slice(0, quoted);
    return text.trim();
  }

  function nameOf(source) {
    return NAMES[source] || NAMES.web;
  }

  /* ------------------------------------------------------------------ */
  /* 답장 인용 · 결론 카드 · 화면 비우기 도우미                          */
  /* ------------------------------------------------------------------ */

  // "[↩ 발신자: \"원문\"]\n본문" 을 인용과 본문으로 나눈다.
  var QUOTE_RE = /^\[↩\s*([^:\[\]\n]{1,24})\s*:\s*"([\s\S]*?)"\]\s*\n?/;

  function splitQuote(raw) {
    var text = String(raw == null ? '' : raw);
    var match = text.match(QUOTE_RE);
    if (!match) return { who: '', quote: '', body: text.trim() };
    return {
      who: match[1].trim(),
      quote: match[2].trim(),
      body: text.slice(match[0].length).trim()
    };
  }

  function cut(text, limit) {
    var value = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
    if (!value) return '';
    return value.length > limit ? value.slice(0, limit).trim() + '…' : value;
  }

  function quoteSafe(value) {
    return String(value == null ? '' : value).replace(/["\]]/g, '').replace(/\s+/g, ' ').trim();
  }

  // 릴레이로 보낼 때 메시지 앞에 붙이는 인용 헤더
  function quoteHeader(who, text) {
    return '[↩ ' + quoteSafe(who) + ': "' + quoteSafe(cut(text, 50)) + '"]\n';
  }

  function tsOf(iso) {
    var t = Date.parse(iso || '');
    return isNaN(t) ? 0 : t;
  }

  function isCleared(item) {
    if (!state.clearedBefore) return false;
    var a = tsOf(item.created_at);
    var b = tsOf(state.clearedBefore);
    if (!a || !b) return false;
    return a <= b;
  }

  function topicOf(item) {
    var raw = (item.topic && String(item.topic).trim()) ? String(item.topic).trim() : '';
    if (!raw) {
      var text = String(item.message || '');
      if (HEADER_RE.test(text)) text = text.replace(HEADER_RE, '');
      raw = text.split('\n\n상대 직전 답변:')[0].trim();
    }
    // 회의를 답장 인용으로 시작한 경우 주제에 붙은 인용 머리말을 걷어낸다.
    var parsed = splitQuote(raw);
    if (!parsed.quote) return raw;
    return parsed.body || parsed.quote;
  }

  // meeting_id 로 묶은 회의 목록(등장 순서 유지)
  function meetingGroups(items) {
    var map = Object.create(null);
    var order = [];
    items.forEach(function (item) {
      if (!item.meeting_id) return;
      var group = map[item.meeting_id];
      if (!group) {
        group = map[item.meeting_id] = { id: item.meeting_id, items: [], max: 1 };
        order.push(group);
      }
      group.items.push(item);
      group.max = Math.max(group.max, item.max_turns || 1);
    });
    return order.map(function (group) {
      var sources = [];
      group.items.forEach(function (item) {
        if (sources.indexOf(item.source) === -1) sources.push(item.source);
      });
      var doneItem = null;
      group.items.forEach(function (item) {
        if (item.status === 'done' && item.reply && (item.turn_index || 1) === group.max) {
          doneItem = item;
        }
      });
      return {
        id: group.id,
        max: group.max,
        topic: topicOf(group.items[0]),
        participants: sources.map(nameOf).join(' · '),
        doneItem: doneItem,
        pendingItems: group.items.filter(function (item) { return item.status === 'pending'; })
      };
    });
  }

  function latestCompletedMeeting(items) {
    var best = null;
    var bestTime = 0;
    meetingGroups(items).forEach(function (group) {
      if (!group.doneItem) return;
      var time = tsOf(group.doneItem.replied_at || group.doneItem.created_at);
      if (time >= bestTime) { bestTime = time; best = group; }
    });
    return best;
  }

  function latestPendingMeeting(items) {
    var best = null;
    var bestTime = 0;
    meetingGroups(items).forEach(function (group) {
      if (!group.pendingItems.length) return;
      var last = group.pendingItems[group.pendingItems.length - 1];
      var time = tsOf(last.created_at);
      if (time >= bestTime) { bestTime = time; best = { group: group, pending: last }; }
    });
    if (!best) return null;
    var waiting = [];
    best.group.pendingItems.forEach(function (item) {
      var name = nameOf(item.source);
      if (waiting.indexOf(name) === -1) waiting.push(name);
    });
    return {
      turn: best.pending.turn_index || 1,
      max: best.group.max,
      waiting: waiting.join(' · ')
    };
  }

  // 말풍선 안에 인용 박스를 먼저 그리고 본문을 붙인다
  function fillBubble(bubble, raw) {
    var parsed = splitQuote(raw);
    if (parsed.quote) {
      var box = make('div', 'quote-box');
      box.appendChild(make('div', 'q-who', '↩ ' + parsed.who));
      box.appendChild(make('div', 'q-text', parsed.quote));
      bubble.appendChild(box);
    }
    bubble.appendChild(document.createTextNode(parsed.body));
    return bubble;
  }

  function replyActions(item, kind, rawText, who) {
    state.replyIndex[item.id + ':' + kind] = {
      who: who,
      text: rawText,
      label: kind === 'me' ? '내 메시지에 답장' : who + '에게 답장'
    };
    var wrap = make('div', 'msg-actions ' + (kind === 'me' ? 'me' : 'ai'));
    var button = make('button', 'reply-btn', '↩ 답장');
    button.type = 'button';
    button.setAttribute('data-id', item.id);
    button.setAttribute('data-kind', kind);
    wrap.appendChild(button);
    return wrap;
  }

  // 말풍선 클래스 · 아바타 글자용 — 모르는 source 는 옛 뮤즈 색으로 본다.
  function authorOf(source) {
    if (source === 'pickle') return 'pickle';
    if (source === 'gemini') return 'gemini';
    if (source === 'cue') return 'cue';
    return 'muse';
  }

  function participantList() {
    return PARTICIPANT_SETS[state.participants] || PARTICIPANT_SETS[DEFAULT_PARTICIPANTS];
  }

  // 카톡식 시간 표기 — 오전/오후 h:mm
  function fmtTime(iso) {
    if (!iso) return '';
    var date = new Date(iso);
    if (isNaN(date.getTime())) return '';
    var h = date.getHours();
    var m = String(date.getMinutes()).padStart(2, '0');
    var ap = h < 12 ? '오전' : '오후';
    h = h % 12 || 12;
    return ap + ' ' + h + ':' + m;
  }

  function make(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }

  function toast(message, ms) {
    var el = $('toast');
    if (!el) return;
    el.textContent = message;
    el.classList.remove('hidden');
    window.clearTimeout(toast._timer);
    toast._timer = window.setTimeout(function () { el.classList.add('hidden'); }, ms || 3200);
  }

  /* ------------------------------------------------------------------ */
  /* 세션                                                                */
  /* ------------------------------------------------------------------ */

  function loadSession() {
    try {
      var raw = sessionStorage.getItem(KEYS.session);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      if (!parsed || !parsed.token) return null;
      if (parsed.expires_at && parsed.expires_at * 1000 <= Date.now()) {
        sessionStorage.removeItem(KEYS.session);
        return null;
      }
      return parsed;
    } catch (error) {
      return null;
    }
  }

  function saveSession(session) {
    state.session = session;
    try { sessionStorage.setItem(KEYS.session, JSON.stringify(session)); } catch (error) { /* 저장 실패는 무시 */ }
  }

  function clearSession() {
    state.session = null;
    try { sessionStorage.removeItem(KEYS.session); } catch (error) { /* 무시 */ }
  }

  function signOut(message) {
    clearSession();
    stopTimers();
    $('app').classList.add('hidden');
    $('setup').classList.add('hidden');
    $('gate').classList.remove('hidden');
    try {
      if (window.google && google.accounts && google.accounts.id) {
        google.accounts.id.disableAutoSelect();
      }
    } catch (error) { /* 무시 */ }
    // 로그아웃·세션 만료 뒤에도 다시 로그인할 수 있게 Google 버튼을 새로 그린다.
    initGate().then(function () { if (message) showGateError(message); });
  }

  /* ------------------------------------------------------------------ */
  /* API                                                                 */
  /* ------------------------------------------------------------------ */

  function ApiError(message, status) {
    this.name = 'ApiError';
    this.message = message;
    this.status = status;
  }
  ApiError.prototype = Object.create(Error.prototype);

  async function api(path, options) {
    options = options || {};
    if (!state.session || !state.session.token) {
      signOut('다시 로그인해 주세요.');
      throw new ApiError('로그인이 필요합니다.', 401);
    }
    var headers = { 'Accept': 'application/json' };
    if (options.body) headers['Content-Type'] = 'application/json';
    headers['Authorization'] = 'Bearer ' + state.session.token;

    var response;
    try {
      response = await fetch(relayBase() + path, {
        method: options.method || 'GET',
        headers: headers,
        body: options.body || undefined,
        cache: 'no-store'
      });
    } catch (error) {
      throw new ApiError('릴레이 서버에 연결하지 못했어요. 잠시 뒤 다시 시도해 주세요.', 0);
    }

    if (response.status === 401) {
      signOut('세션이 만료됐어요. 다시 로그인해 주세요.');
      throw new ApiError('세션이 만료됐어요.', 401);
    }
    if (response.status === 429) {
      var wait = response.headers.get('Retry-After') || '60';
      throw new ApiError('요청이 너무 잦아요. ' + wait + '초 뒤에 다시 시도해 주세요.', 429);
    }

    var data = {};
    try { data = await response.json(); } catch (error) { data = {}; }
    if (!response.ok) {
      var detail = data && data.detail ? data.detail : ('요청이 실패했어요 (' + response.status + ')');
      if (typeof detail !== 'string') detail = '요청이 실패했어요 (' + response.status + ')';
      throw new ApiError(detail, response.status);
    }
    return data;
  }

  /* ------------------------------------------------------------------ */
  /* 로그인 게이트                                                       */
  /* ------------------------------------------------------------------ */

  function showGateError(message) {
    var el = $('gateError');
    if (!el) return;
    if (!message) { el.classList.add('hidden'); el.textContent = ''; return; }
    el.textContent = message;
    el.classList.remove('hidden');
  }

  function loadGis() {
    return new Promise(function (resolve, reject) {
      if (window.google && window.google.accounts && window.google.accounts.id) return resolve();
      var existing = document.querySelector('script[data-gis]');
      if (existing) {
        existing.addEventListener('load', function () { resolve(); });
        existing.addEventListener('error', function () { reject(new Error('gsi-load')); });
        return;
      }
      var script = document.createElement('script');
      script.src = 'https://accounts.google.com/gsi/client';
      script.async = true;
      script.defer = true;
      script.setAttribute('data-gis', '1');
      script.onload = function () { resolve(); };
      script.onerror = function () { reject(new Error('gsi-load')); };
      document.head.appendChild(script);
    });
  }

  async function initGate() {
    $('setup').classList.add('hidden');
    $('app').classList.add('hidden');
    $('gate').classList.remove('hidden');
    showGateError('');

    if (!configReady()) {
      $('gate').classList.add('hidden');
      $('setup').classList.remove('hidden');
      return;
    }

    try {
      await loadGis();
    } catch (error) {
      showGateError('Google 로그인 스크립트를 불러오지 못했어요. 네트워크나 차단 설정을 확인해 주세요.');
      return;
    }

    try {
      google.accounts.id.initialize({
        client_id: String(CFG.GOOGLE_CLIENT_ID).trim(),
        callback: handleCredential,
        auto_select: false,
        cancel_on_tap_outside: true
      });
      $('googleButton').textContent = ''; // 다시 그릴 때 버튼이 겹치지 않게
      google.accounts.id.renderButton($('googleButton'), {
        type: 'standard',
        theme: 'outline',
        size: 'large',
        shape: 'pill',
        text: 'signin_with',
        locale: 'ko',
        width: 280
      });
    } catch (error) {
      showGateError('Google 로그인 버튼을 만들지 못했어요. 설정을 확인해 주세요.');
    }
  }

  async function handleCredential(response) {
    showGateError('');
    if (!response || !response.credential) {
      showGateError('Google 로그인 정보를 받지 못했어요. 다시 시도해 주세요.');
      return;
    }
    var request;
    try {
      request = await fetch(relayBase() + '/api/auth/google', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({ id_token: response.credential })
      });
    } catch (error) {
      showGateError('릴레이 서버에 연결하지 못했어요. 주소와 무료 플랜 기동 상태를 확인해 주세요.');
      return;
    }
    var data = {};
    try { data = await request.json(); } catch (error) { data = {}; }
    if (!request.ok) {
      var detail = (data && data.detail) || ('로그인에 실패했어요 (' + request.status + ')');
      if (typeof detail !== 'string') detail = '로그인에 실패했어요 (' + request.status + ')';
      showGateError(detail);
      return;
    }
    saveSession({ token: data.token, email: data.email, expires_at: data.expires_at });
    enterApp();
  }

  /* ------------------------------------------------------------------ */
  /* 앱 시작                                                             */
  /* ------------------------------------------------------------------ */

  function enterApp() {
    $('setup').classList.add('hidden');
    $('gate').classList.add('hidden');
    $('app').classList.remove('hidden');
    $('accountEmail').textContent = state.session && state.session.email ? state.session.email : '';

    var savedTab = sessionStorage.getItem(KEYS.tab);
    state.tab = savedTab === 'office' ? 'office' : 'room';
    state.mode = sessionStorage.getItem(KEYS.mode) === 'meeting' ? 'meeting' : 'once';
    var savedTurns = parseInt(sessionStorage.getItem(KEYS.turns) || String(DEFAULT_TURNS), 10);
    state.turns = TURN_CHOICES.indexOf(savedTurns) >= 0 ? savedTurns : DEFAULT_TURNS;
    var savedParticipants = sessionStorage.getItem(KEYS.participants) || DEFAULT_PARTICIPANTS;
    state.participants = PARTICIPANT_SETS[savedParticipants] ? savedParticipants : DEFAULT_PARTICIPANTS;
    state.officeTarget = validOfficeTarget(sessionStorage.getItem(KEYS.directTarget)) || 'pickle';
    state.roomTarget = validRoomTarget(sessionStorage.getItem(KEYS.roomTarget)) || 'pickle';
    state.tidy = sessionStorage.getItem(KEYS.tidy) === '1';
    try {
      state.clearedBefore = localStorage.getItem(KEYS.clearedBefore) || null;
    } catch (error) {
      state.clearedBefore = null;
    }

    applyControls();
    renderReplyBanners();
    switchTab(state.tab, true);
  }

  // 비서실 지시 대상 — 피클AI · 제미나이 · Cue · 메타 뮤즈(web)
  function validOfficeTarget(value) {
    return value === 'pickle' || value === 'gemini' || value === 'cue' || value === 'web' ? value : '';
  }

  // 채팅방 1회 질문 대상 — 메타 뮤즈는 1회 지시 탭에서만 고를 수 있다
  function validRoomTarget(value) {
    return value === 'pickle' || value === 'gemini' || value === 'cue' ? value : '';
  }

  function stopTimers() {
    if (state.officeTimer) { window.clearTimeout(state.officeTimer); state.officeTimer = null; }
    if (state.roomTimer) { window.clearTimeout(state.roomTimer); state.roomTimer = null; }
  }

  /* ------------------------------------------------------------------ */
  /* 탭                                                                  */
  /* ------------------------------------------------------------------ */

  function switchTab(tab, immediate) {
    state.tab = tab === 'office' ? 'office' : 'room';
    var isRoom = state.tab === 'room';
    $('paneRoom').classList.toggle('hidden', !isRoom);
    $('paneOffice').classList.toggle('hidden', isRoom);
    $('tabBtnRoom').classList.toggle('active', isRoom);
    $('tabBtnOffice').classList.toggle('active', !isRoom);
    $('tabBtnRoom').setAttribute('aria-selected', String(isRoom));
    $('tabBtnOffice').setAttribute('aria-selected', String(!isRoom));
    try { sessionStorage.setItem(KEYS.tab, state.tab); } catch (error) { /* 무시 */ }

    stopTimers();
    if (immediate) {
      if (isRoom) { syncRoom(); } else { syncOffice(); }
    }
    schedulePoll();
  }

  function schedulePoll() {
    stopTimers();
    if (document.hidden) return;
    if (state.tab === 'room') {
      state.roomTimer = window.setTimeout(function () { syncRoom(); }, ROOM_POLL_MS);
    } else {
      state.officeTimer = window.setTimeout(function () { syncOffice(); }, OFFICE_POLL_MS);
    }
  }

  /* ------------------------------------------------------------------ */
  /* 말풍선 그리기                                                       */
  /* ------------------------------------------------------------------ */

  function meRow(item, text, at) {
    var row = make('div', 'row-me');
    var line = make('div', 'me-line');
    if (at) line.appendChild(make('span', 'time-lbl', fmtTime(at)));
    line.appendChild(fillBubble(make('div', 'bubble me'), text));
    row.appendChild(line);
    row.appendChild(replyActions(item, 'me', splitQuote(text).body, '내 메시지'));
    return row;
  }

  function aiRow(item, text, at, badge) {
    var who = authorOf(item.source);
    var row = make('div', 'row-ai');
    row.appendChild(make('div', 'avatar ' + who, CHARS[who] || '뮤'));

    var col = make('div', 'ai-col');
    var sender = make('div', 'sender');
    sender.appendChild(document.createTextNode(nameOf(item.source)));
    if (badge) sender.appendChild(make('span', 'turn-badge', badge));
    col.appendChild(sender);

    var line = make('div', 'ai-line');
    line.appendChild(fillBubble(make('div', 'bubble ai ' + who), text));
    if (at) line.appendChild(make('span', 'time-lbl', fmtTime(at)));
    col.appendChild(line);
    col.appendChild(replyActions(item, 'ai', text, nameOf(item.source)));

    row.appendChild(col);
    return row;
  }

  function waitingRow(source, badge) {
    var who = authorOf(source);
    var row = make('div', 'row-ai');
    row.appendChild(make('div', 'avatar ' + who, CHARS[who] || '뮤'));
    var col = make('div', 'ai-col');
    var sender = make('div', 'sender');
    sender.appendChild(document.createTextNode(nameOf(source)));
    if (badge) sender.appendChild(make('span', 'turn-badge', badge));
    col.appendChild(sender);
    col.appendChild(make('div', 'waiting', nameOf(source) + ' 답변 대기 중...'));
    row.appendChild(col);
    return row;
  }

  function fillFeed(container, nodes) {
    if (!container) return;
    var atBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 120;
    container.textContent = '';
    nodes.forEach(function (node) { container.appendChild(node); });
    if (atBottom) container.scrollTop = container.scrollHeight;
  }

  /* ------------------------------------------------------------------ */
  /* 비서실 지시 (1회)                                                   */
  /* ------------------------------------------------------------------ */

  async function syncOffice() {
    try {
      var data = await api('/api/agent-chat/feed?limit=100');
      state.officeItems = (data.items || []).filter(function (item) { return !item.meeting_id; });
      state.lastOfficeSync = new Date();
      renderOffice();
      ackVisibleOffice();
    } catch (error) {
      if (error.status !== 401) $('officeStatus').textContent = error.message;
    } finally {
      schedulePoll();
    }
  }

  function ackVisibleOffice() {
    state.officeItems.forEach(function (item) {
      if (item.status !== 'done' || item.acked || state.acked[item.id]) return;
      state.acked[item.id] = true; // 화면에 표시하는 즉시 확인 처리(중복 요청 방지)
      api('/api/muse-chat/ack', { method: 'POST', body: JSON.stringify({ id: item.id }) })
        .then(function () { item.acked = true; })
        .catch(function () { delete state.acked[item.id]; });
    });
  }

  function renderOffice() {
    var nodes = [];
    var all = state.officeItems;
    var hidden = all.filter(isCleared).length;
    var items = all.filter(function (item) { return !isCleared(item); });
    renderOfficeBanners(hidden);

    if (!items.length) {
      nodes.push(make('div', 'empty', all.length
        ? '화면을 비웠어요. 위의 전체 보기로 다시 볼 수 있어요.'
        : '아직 보낸 지시가 없어요. 아래에서 대상을 고르고 한 번 물어보세요.'));
    }

    items.forEach(function (item) {
      nodes.push(meRow(item, stripHeader(item.message), item.created_at));
      if (item.status === 'done' && item.reply) {
        nodes.push(aiRow(item, item.reply, item.replied_at, ''));
      } else if (item.status === 'pending') {
        nodes.push(waitingRow(item.source, ''));
      }
    });

    fillFeed($('officeThread'), nodes);

    var pending = all.filter(function (item) { return item.status === 'pending'; }).length;
    $('officeCount').textContent = '대화 ' + items.length + '개';
    $('officeStatus').textContent = pending
      ? '다음 답변을 기다려요 · ' + pending + '건'
      : (state.lastOfficeSync ? '모두 답변했어요 · 마지막 확인 ' + fmtTime(state.lastOfficeSync.toISOString()) : '불러오는 중…');
  }

  async function sendOffice() {
    if (state.officeBusy) return;
    var input = $('officeInput');
    var text = input.value.trim();
    if (!text) { input.focus(); return; }
    var target = validOfficeTarget(state.officeTarget) || 'pickle';
    var outgoing = state.reply ? quoteHeader(state.reply.who, state.reply.text) + text : text;

    state.officeBusy = true;
    $('officeSend').disabled = true;
    try {
      await api('/api/muse-chat/send', {
        method: 'POST',
        body: JSON.stringify({
          message: outgoing,
          source: target,
          meeting_turns: 1,
          gemini_model: DEFAULT_GEMINI_MODEL
        })
      });
      input.value = '';
      autoGrow(input);
      clearReply();
      toast(targetToast(target));
      await syncOffice();
    } catch (error) {
      if (error.status !== 401) toast(error.message);
    } finally {
      state.officeBusy = false;
      $('officeSend').disabled = false;
    }
  }

  function targetToast(target) {
    if (target === 'pickle') return '피클AI에게 보냈어요. 5분 안에 확인해요.';
    if (target === 'cue') return 'Cue에게 보냈어요. Cue가 붙어 있으면 바로 읽어요.';
    if (target === 'web') return '메타 뮤즈에게 보냈어요. 뮤즈 앱에서 확인해요.';
    return '♊ 제미나이에게 보냈어요. 몇 초 안에 답해요.';
  }

  /* ------------------------------------------------------------------ */
  /* 에이전트 채팅방                                                     */
  /* ------------------------------------------------------------------ */

  async function syncRoom() {
    try {
      var data = await api('/api/agent-chat/feed?limit=100');
      state.roomItems = data.items || [];
      state.lastRoomSync = new Date();
      renderRoom();
    } catch (error) {
      if (error.status !== 401) $('roomStatus').textContent = error.message;
    } finally {
      schedulePoll();
    }
  }

  function renderRoom() {
    var nodes = [];
    var all = state.roomItems.slice();
    var hidden = all.filter(isCleared).length;
    var items = all.filter(function (item) { return !isCleared(item); });

    renderRoomBanners(all, hidden);

    if (state.tidy && items.length > 12) {
      var tidied = items.length - 10;
      items = items.slice(-10);
      nodes.push(make('div', 'tidy-note', '이전 대화 ' + tidied + '개는 접어 두었어요'));
    }

    if (!items.length) {
      nodes.push(make('div', 'empty', all.length
        ? '화면을 비웠어요. 위의 전체 보기로 다시 볼 수 있어요.'
        : '아직 대화가 없어요. 아래에서 1회 질문을 보내거나 🤝 자동 회의를 시작해 보세요.'));
    }

    items.forEach(function (item) {
      var isMeeting = Boolean(item.meeting_id);
      var turn = item.turn_index || 1;
      var max = item.max_turns || 1;
      var badge = isMeeting ? turn + '/' + max : '';

      if (isMeeting && turn >= 2) {
        nodes.push(make('div', 'relay-pill',
          '회의 ' + turn + '/' + max + ' · ' + nameOf(item.source)));
      } else {
        if (isMeeting) nodes.push(make('div', 'relay-pill', '🤝 자동 회의 ' + max + '턴 시작'));
        nodes.push(meRow(item, stripHeader(item.message), item.created_at));
      }

      if (item.status === 'done' && item.reply) {
        nodes.push(aiRow(item, item.reply, item.replied_at, badge));
      } else if (item.status === 'pending') {
        nodes.push(waitingRow(item.source, badge));
      }
    });

    fillFeed($('feed'), nodes);

    var pending = all.filter(function (item) { return item.status === 'pending'; }).length;
    $('roomCount').textContent = '대화 ' + items.length + '개';
    $('roomStatus').textContent = pending
      ? '다음 답변을 기다려요 · ' + pending + '건'
      : (state.lastRoomSync ? '실시간 동기화됨 · 마지막 ' + fmtTime(state.lastRoomSync.toISOString()) : '불러오는 중…');
    $('tidy').textContent = state.tidy ? '🗂 되돌리기' : '🗂 정리';
  }

  async function sendRoom() {
    if (state.roomBusy) return;
    var input = $('roomInput');
    var text = input.value.trim();
    if (!text) { input.focus(); return; }

    var meeting = state.mode === 'meeting';
    var participants = participantList();
    var visible = participants.map(nameOf).join('·');
    var outgoing = state.reply ? quoteHeader(state.reply.who, state.reply.text) + text : text;

    state.roomBusy = true;
    $('roomSend').disabled = true;
    try {
      if (meeting) {
        var body = {
          message: outgoing,
          meeting_turns: state.turns,
          participants: participants,
          gemini_model: DEFAULT_GEMINI_MODEL
        };
        try {
          await api('/api/muse-chat/meeting', { method: 'POST', body: JSON.stringify(body) });
        } catch (error) {
          // 예전 릴레이(meeting 경로 없음)만: /send 로 대신 시작한다.
          if (error.status !== 404 && error.status !== 405) throw error;
          await api('/api/muse-chat/send', {
            method: 'POST',
            body: JSON.stringify({
              message: outgoing,
              source: participants[0],
              meeting_turns: state.turns,
              participants: participants,
              gemini_model: DEFAULT_GEMINI_MODEL
            })
          });
        }
      } else {
        await api('/api/muse-chat/send', {
          method: 'POST',
          body: JSON.stringify({
            message: outgoing,
            source: state.roomTarget,
            meeting_turns: 1,
            gemini_model: DEFAULT_GEMINI_MODEL
          })
        });
      }
      input.value = '';
      autoGrow(input);
      clearReply();
      toast(meeting
        ? '🤝 ' + state.turns + '턴 회의(' + visible + ')를 시작했어요.'
        : targetToast(state.roomTarget));
      await syncRoom();
    } catch (error) {
      if (error.status !== 401) toast(error.message);
    } finally {
      state.roomBusy = false;
      $('roomSend').disabled = false;
    }
  }

  /* ------------------------------------------------------------------ */
  /* 헤더 아래 배너(진행 중 회의 · 📌 결론 카드 · 숨김 안내)             */
  /* ------------------------------------------------------------------ */

  function renderRoomBanners(all, hidden) {
    var zone = $('roomBanners');
    if (!zone) return;
    zone.textContent = '';

    var progress = latestPendingMeeting(all);
    if (progress) {
      var banner = make('div', 'meeting-banner');
      banner.appendChild(make('span', '', '💬'));
      var text = make('span', 'mb-text');
      text.appendChild(document.createTextNode('진행 중 회의 '));
      text.appendChild(make('b', '', progress.turn + '/' + progress.max + '턴'));
      text.appendChild(document.createTextNode(' · '));
      text.appendChild(make('span', 'mb-wait', progress.waiting));
      banner.appendChild(text);
      zone.appendChild(banner);
    }

    var done = latestCompletedMeeting(all);
    if (done) zone.appendChild(conclusionCard(done));

    if (hidden) zone.appendChild(showAllNote(hidden));
  }

  function renderOfficeBanners(hidden) {
    var zone = $('officeBanners');
    if (!zone) return;
    zone.textContent = '';
    if (hidden) zone.appendChild(showAllNote(hidden));
  }

  function showAllNote(hidden) {
    var note = make('div', 'cleared-note');
    note.appendChild(make('span', '', '이전 대화 ' + hidden + '개 숨김'));
    var button = make('button', '', '전체 보기(' + hidden + ')');
    button.type = 'button';
    button.setAttribute('data-act', 'show-all');
    note.appendChild(button);
    return note;
  }

  function conclusionCard(group) {
    var card = make('div', 'conclusion' + (state.conclusionOpen ? ' open' : ''));
    var head = make('button', 'conclusion-head');
    head.type = 'button';
    head.setAttribute('data-act', 'toggle-conclusion');
    head.setAttribute('aria-expanded', String(Boolean(state.conclusionOpen)));
    head.appendChild(make('span', '', '📌'));
    head.appendChild(make('span', '', '결론 카드'));
    head.appendChild(make('span', 'c-sep', '·'));
    head.appendChild(make('span', 'c-topic', cut(group.topic, 26)));
    head.appendChild(make('span', 'c-caret', '▸'));
    card.appendChild(head);

    var body = make('div', 'conclusion-body');
    body.appendChild(conclusionRow('안건 주제', group.topic));
    body.appendChild(conclusionRow('참여 AI', group.participants));
    body.appendChild(conclusionRow('최종 결론', cut(group.doneItem.reply, 420)));
    body.appendChild(make('div', 'c-meta',
      group.max + '턴 완료 · ' + fmtTime(group.doneItem.replied_at || group.doneItem.created_at)));
    card.appendChild(body);
    return card;
  }

  function conclusionRow(label, value) {
    var row = make('div', 'c-row');
    row.appendChild(make('span', 'c-label', label));
    row.appendChild(make('span', 'c-value', value));
    return row;
  }

  /* ------------------------------------------------------------------ */
  /* ↩ 답장 인용 배너와 화면 비우기                                     */
  /* ------------------------------------------------------------------ */

  function renderReplyBanners() {
    ['roomReplyBanner', 'officeReplyBanner'].forEach(function (id) {
      var el = $(id);
      if (!el) return;
      el.textContent = '';
      if (!state.reply) {
        el.classList.add('hidden');
        return;
      }
      el.classList.remove('hidden');
      var text = make('div', 'reply-text');
      text.appendChild(make('span', 'reply-who', '↩ ' + state.reply.label + ':'));
      text.appendChild(make('span', 'reply-quote', '"' + cut(state.reply.text, 40) + '"'));
      el.appendChild(text);
      var cancel = make('button', 'reply-cancel', '×');
      cancel.type = 'button';
      cancel.setAttribute('data-act', 'cancel-reply');
      cancel.setAttribute('aria-label', '답장 취소');
      el.appendChild(cancel);
    });
  }

  function clearReply() {
    state.reply = null;
    renderReplyBanners();
  }

  function setClearedBefore(value) {
    state.clearedBefore = value || null;
    try {
      if (value) localStorage.setItem(KEYS.clearedBefore, value);
      else localStorage.removeItem(KEYS.clearedBefore);
    } catch (error) { /* 저장 실패는 무시 */ }
    renderRoom();
    renderOffice();
  }

  // 화면 비우기 — 가장 최근 항목 이전 대화를 화면에서만 숨긴다(서버 기록은 그대로)
  function clearScreen() {
    var items = state.tab === 'office' ? state.officeItems : state.roomItems;
    if (!items.length) { toast('비울 대화가 없어요.'); return; }
    var latest = items[0];
    items.forEach(function (item) {
      if (tsOf(item.created_at) > tsOf(latest.created_at)) latest = item;
    });
    setClearedBefore(latest.created_at);
    toast('화면에서만 비웠어요. 전체 보기로 다시 볼 수 있어요.');
  }

  function onDelegatedClick(event) {
    var node = event.target;
    if (!node || !node.closest) return;

    var replyBtn = node.closest('.reply-btn');
    if (replyBtn) {
      var key = replyBtn.getAttribute('data-id') + ':' + replyBtn.getAttribute('data-kind');
      var info = state.replyIndex[key];
      if (info) {
        state.reply = { who: info.who, text: info.text, label: info.label };
        renderReplyBanners();
        var input = state.tab === 'office' ? $('officeInput') : $('roomInput');
        if (input) input.focus();
      }
      return;
    }

    var actor = node.closest('[data-act]');
    if (!actor) return;
    var action = actor.getAttribute('data-act');
    if (action === 'cancel-reply') {
      clearReply();
    } else if (action === 'show-all') {
      setClearedBefore('');
    } else if (action === 'toggle-conclusion') {
      state.conclusionOpen = !state.conclusionOpen;
      renderRoom();
    } else if (action === 'clear-screen') {
      clearScreen();
    }
  }

  /* ------------------------------------------------------------------ */
  /* 입력창 컨트롤(1회 질문 / 자동 회의 · 턴 · 참여자 · 대상)            */
  /* ------------------------------------------------------------------ */

  function applyControls() {
    var meeting = state.mode === 'meeting';
    $('modeOnce').classList.toggle('active', !meeting);
    $('modeMeeting').classList.toggle('active', meeting);
    $('turnPills').classList.toggle('hidden', !meeting);
    $('participantPills').classList.toggle('hidden', !meeting);
    $('roomTargetPills').classList.toggle('hidden', meeting);

    Array.prototype.forEach.call(document.querySelectorAll('#turnPills .pill.turn'), function (pill) {
      pill.classList.toggle('active', parseInt(pill.getAttribute('data-turns'), 10) === state.turns);
    });
    Array.prototype.forEach.call(document.querySelectorAll('#participantPills .pill.part'), function (pill) {
      pill.classList.toggle('active', pill.getAttribute('data-participants') === state.participants);
    });
    Array.prototype.forEach.call(document.querySelectorAll('#roomTargetPills .pill.target'), function (pill) {
      pill.classList.toggle('active', pill.getAttribute('data-target') === state.roomTarget);
    });
    Array.prototype.forEach.call(document.querySelectorAll('#officeControls .pill.target'), function (pill) {
      pill.classList.toggle('active', pill.getAttribute('data-target') === state.officeTarget);
    });

    var input = $('roomInput');
    if (meeting) {
      input.placeholder = state.turns + '턴 회의 주제를 입력하세요 · ' + participantList().map(nameOf).join('→');
    } else {
      input.placeholder = nameOf(state.roomTarget) + '에게 한 번 질문';
    }
    $('officeInput').placeholder = nameOf(state.officeTarget) + '에게 1회 지시';

    try {
      sessionStorage.setItem(KEYS.mode, state.mode);
      sessionStorage.setItem(KEYS.turns, String(state.turns));
      sessionStorage.setItem(KEYS.participants, state.participants);
      sessionStorage.setItem(KEYS.directTarget, state.officeTarget);
      sessionStorage.setItem(KEYS.roomTarget, state.roomTarget);
    } catch (error) { /* 무시 */ }
  }

  /* ------------------------------------------------------------------ */
  /* 기타 UI                                                             */
  /* ------------------------------------------------------------------ */

  function autoGrow(element) {
    if (!element) return;
    element.style.height = 'auto';
    element.style.height = Math.min(element.scrollHeight, 100) + 'px';
  }

  // Enter = 전송, Shift+Enter = 줄바꿈 (한글 조합 중에는 보내지 않는다)
  function onComposeKey(event, send) {
    if (event.key !== 'Enter' || event.isComposing) return;
    if (event.shiftKey) return;
    event.preventDefault();
    send();
  }

  function bind() {
    document.addEventListener('click', onDelegatedClick);
    $('logout').addEventListener('click', function () { signOut(''); });
    $('tabBtnRoom').addEventListener('click', function () { switchTab('room', true); });
    $('tabBtnOffice').addEventListener('click', function () { switchTab('office', true); });

    $('roomSend').addEventListener('click', sendRoom);
    $('roomInput').addEventListener('input', function (event) { autoGrow(event.target); });
    $('roomInput').addEventListener('keydown', function (event) { onComposeKey(event, sendRoom); });

    $('officeSend').addEventListener('click', sendOffice);
    $('officeInput').addEventListener('input', function (event) { autoGrow(event.target); });
    $('officeInput').addEventListener('keydown', function (event) { onComposeKey(event, sendOffice); });

    $('modeOnce').addEventListener('click', function () { state.mode = 'once'; applyControls(); });
    $('modeMeeting').addEventListener('click', function () { state.mode = 'meeting'; applyControls(); });

    Array.prototype.forEach.call(document.querySelectorAll('#turnPills .pill.turn'), function (pill) {
      pill.addEventListener('click', function () {
        var turns = parseInt(pill.getAttribute('data-turns'), 10);
        state.turns = TURN_CHOICES.indexOf(turns) >= 0 ? turns : DEFAULT_TURNS;
        applyControls();
      });
    });
    Array.prototype.forEach.call(document.querySelectorAll('#participantPills .pill.part'), function (pill) {
      pill.addEventListener('click', function () {
        var value = pill.getAttribute('data-participants');
        state.participants = PARTICIPANT_SETS[value] ? value : DEFAULT_PARTICIPANTS;
        applyControls();
      });
    });
    Array.prototype.forEach.call(document.querySelectorAll('#roomTargetPills .pill.target'), function (pill) {
      pill.addEventListener('click', function () {
        state.roomTarget = validRoomTarget(pill.getAttribute('data-target')) || 'pickle';
        applyControls();
      });
    });
    Array.prototype.forEach.call(document.querySelectorAll('#officeControls .pill.target'), function (pill) {
      pill.addEventListener('click', function () {
        state.officeTarget = validOfficeTarget(pill.getAttribute('data-target')) || 'pickle';
        applyControls();
      });
    });

    $('tidy').addEventListener('click', function () {
      state.tidy = !state.tidy;
      try { sessionStorage.setItem(KEYS.tidy, state.tidy ? '1' : '0'); } catch (error) { /* 무시 */ }
      renderRoom();
    });

    document.addEventListener('visibilitychange', function () {
      if (document.hidden) {
        stopTimers();
      } else if (state.session) {
        if (state.tab === 'room') syncRoom(); else syncOffice();
      }
    });
  }

  /* ------------------------------------------------------------------ */
  /* 부팅                                                                */
  /* ------------------------------------------------------------------ */

  function boot() {
    bind();
    state.session = loadSession();
    if (state.session) {
      enterApp();
    } else {
      initGate();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
