/* AI 비서실 대시보드
 * - Google 로그인 게이트: ID 토큰을 릴레이에서 검증하고 24시간 세션을 받는다.
 * - 세션 토큰은 sessionStorage 에만 둔다(탭을 닫으면 사라짐). localStorage 사용 금지.
 * - 비밀값은 이 파일과 config.js 어디에도 두지 않는다.
 */
(function () {
  'use strict';

  var CFG = window.AI_OFFICE_CONFIG || {};

  var KEYS = {
    session: 'aiOffice.session',
    mode: 'aiOffice.mode',
    turns: 'aiOffice.turns',
    participants: 'aiOffice.participants',
    geminiModel: 'aiOffice.geminiModel',
    directTarget: 'aiOffice.target',
    roomTarget: 'aiOffice.roomTarget',
    tidy: 'aiOffice.tidy'
  };

  var LEGACY_MUSE = '메타 뮤즈'; // 옛 기록(web·agent-room)만 이 이름으로 보여 준다
  var PICKLE = '피클AI';
  var GEMINI = '제미나이';
  var CUE = 'Cue';

  // 회의 참여자 조합 — 순서가 곧 턴 순서다. 2026-12-14부터 기본은 피클+제미나이.
  var PARTICIPANT_SETS = {
    'pickle,gemini': ['pickle', 'gemini'],
    'pickle,cue': ['pickle', 'cue'],
    'pickle,gemini,cue': ['pickle', 'gemini', 'cue']
  };
  var DEFAULT_PARTICIPANTS = 'pickle,gemini';

  // 제미나이 모델 — 값은 릴레이에 gemini_model 로 그대로 보낸다.
  var GEMINI_MODELS = ['gemini-2.5-flash-lite', 'gemini-2.5-flash'];
  var DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash-lite';

  var OFFICE_POLL_MS = 25000; // 비서실 지시: 25초
  var ROOM_POLL_MS = 28000;   // 에이전트 채팅방: 28초
  var HEADER_RE = /^\[자동 회의\s*(\d+)\s*\/\s*(\d+)\]\s*주제:\s*/;

  var state = {
    session: null,
    tab: 'office',
    mode: 'once',
    turns: 4,
    participants: DEFAULT_PARTICIPANTS,
    geminiModel: DEFAULT_GEMINI_MODEL,
    tidy: false,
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
    var match = text.match(HEADER_RE);
    if (match) text = text.replace(HEADER_RE, '');
    var quoted = text.indexOf('\n\n상대 직전 답변:');
    if (quoted !== -1) text = text.slice(0, quoted);
    return text.trim();
  }

  function targetName(source) {
    if (source === 'pickle') return PICKLE;
    if (source === 'gemini') return GEMINI;
    if (source === 'cue') return CUE;
    return LEGACY_MUSE; // 옛 기록(web·agent-room)
  }

  // 말풍선 클래스 · 뱃지용 — 모르는 source 는 옛 뮤즈 색으로 본다.
  function authorOf(source) {
    if (source === 'pickle') return 'pickle';
    if (source === 'gemini') return 'gemini';
    if (source === 'cue') return 'cue';
    return 'muse';
  }

  function participantList() {
    return PARTICIPANT_SETS[state.participants] || PARTICIPANT_SETS[DEFAULT_PARTICIPANTS];
  }

  function fmtTime(iso) {
    if (!iso) return '';
    var date = new Date(iso);
    if (isNaN(date.getTime())) return '';
    try {
      return date.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });
    } catch (error) {
      return '';
    }
  }

  function toast(message, ms) {
    var el = $('toast');
    if (!el) return;
    el.textContent = message;
    el.classList.remove('hidden');
    window.clearTimeout(toast._timer);
    toast._timer = window.setTimeout(function () { el.classList.add('hidden'); }, ms || 3200);
  }

  function escapeText(node, text) {
    node.textContent = text == null ? '' : String(text);
    return node;
  }

  // (escapeText 는 textContent 사용을 돕는 검사용 헬퍼)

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
    if (message) showGateError(message);
    try {
      if (window.google && google.accounts && google.accounts.id) {
        google.accounts.id.disableAutoSelect();
      }
    } catch (error) { /* 무시 */ }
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

    state.mode = sessionStorage.getItem(KEYS.mode) === 'meeting' ? 'meeting' : 'once';
    var savedTurns = parseInt(sessionStorage.getItem(KEYS.turns) || '4', 10);
    state.turns = [4, 6, 8].indexOf(savedTurns) >= 0 ? savedTurns : 4;
    var savedParticipants = sessionStorage.getItem(KEYS.participants) || DEFAULT_PARTICIPANTS;
    state.participants = PARTICIPANT_SETS[savedParticipants] ? savedParticipants : DEFAULT_PARTICIPANTS;
    state.officeTarget = validTarget(sessionStorage.getItem(KEYS.directTarget)) || 'pickle';
    state.roomTarget = validTarget(sessionStorage.getItem(KEYS.roomTarget)) || 'pickle';
    var savedModel = sessionStorage.getItem(KEYS.geminiModel);
    state.geminiModel = GEMINI_MODELS.indexOf(savedModel) >= 0 ? savedModel : DEFAULT_GEMINI_MODEL;
    state.tidy = sessionStorage.getItem(KEYS.tidy) === '1';

    applyTargets();
    applyMode();
    switchTab(state.tab, true);
  }

  // 1회 질문 대상 — 피클AI · 제미나이 · Cue
  function validTarget(value) {
    return value === 'pickle' || value === 'gemini' || value === 'cue' ? value : '';
  }

  function applyTargets() {
    $('target').value = state.officeTarget;
    $('roomTarget').value = state.roomTarget;
    $('participants').value = state.participants;
  }

  function stopTimers() {
    if (state.officeTimer) { window.clearTimeout(state.officeTimer); state.officeTimer = null; }
    if (state.roomTimer) { window.clearTimeout(state.roomTimer); state.roomTimer = null; }
  }

  /* ------------------------------------------------------------------ */
  /* 탭                                                                  */
  /* ------------------------------------------------------------------ */

  function switchTab(tab, immediate) {
    state.tab = tab === 'room' ? 'room' : 'office';
    var isOffice = state.tab === 'office';
    $('paneOffice').classList.toggle('hidden', !isOffice);
    $('paneRoom').classList.toggle('hidden', isOffice);
    $('tabBtnOffice').classList.toggle('active', isOffice);
    $('tabBtnRoom').classList.toggle('active', !isOffice);
    $('tabBtnOffice').setAttribute('aria-selected', String(isOffice));
    $('tabBtnRoom').setAttribute('aria-selected', String(!isOffice));

    stopTimers();
    if (immediate) {
      if (isOffice) { syncOffice(); } else { syncRoom(); }
    }
    schedulePoll();
  }

  function schedulePoll() {
    stopTimers();
    if (document.hidden) return;
    if (state.tab === 'office') {
      state.officeTimer = window.setTimeout(function () { syncOffice(); }, OFFICE_POLL_MS);
    } else {
      state.roomTimer = window.setTimeout(function () { syncRoom(); }, ROOM_POLL_MS);
    }
  }

  /* ------------------------------------------------------------------ */
  /* 비서실 지시                                                         */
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
    var thread = $('officeThread');
    thread.textContent = '';
    var items = state.officeItems;

    if (!items.length) {
      var empty = document.createElement('p');
      empty.className = 'empty';
      empty.textContent = '아직 보낸 지시가 없어요. 아래 입력창에서 대상을 고르고 한 번 물어보세요.';
      thread.appendChild(empty);
    }

    items.forEach(function (item) {
      thread.appendChild(bubbleRow('me', item.message ? stripHeader(item.message) : '', '', item.created_at, false));
      if (item.status === 'done' && item.reply) {
        thread.appendChild(bubbleRow(authorOf(item.source), item.reply, '', item.replied_at, false));
      } else if (item.status === 'pending') {
        var typing = document.createElement('p');
        typing.className = 'typing';
        typing.textContent = targetName(item.source) + ' 답변 작성 중…';
        thread.appendChild(typing);
      }
    });

    var pending = items.filter(function (item) { return item.status === 'pending'; }).length;
    $('officeStatus').textContent = pending
      ? '다음 답변을 기다려요 · ' + pending + '건'
      : (state.lastOfficeSync ? '모두 답변했어요 · 마지막 확인 ' + fmtTime(state.lastOfficeSync.toISOString()) : '불러오는 중…');
    scrollToBottom(thread);
  }

  async function sendOffice() {
    if (state.officeBusy) return;
    var input = $('officeInput');
    var text = input.value.trim();
    if (!text) { input.focus(); return; }
    var target = validTarget($('target').value) || 'pickle';

    state.officeBusy = true;
    $('officeSend').disabled = true;
    try {
      await api('/api/muse-chat/send', {
        method: 'POST',
        body: JSON.stringify({
          message: text,
          source: target,
          meeting_turns: 1,
          gemini_model: state.geminiModel
        })
      });
      input.value = '';
      autoGrow(input);
      toast(target === 'pickle'
        ? '피클AI에게 보냈어요. 5분 안에 확인해요.'
        : (target === 'cue'
          ? 'Cue에게 보냈어요. Cue가 붙어 있으면 바로 읽어요.'
          : '♊ 제미나이에게 보냈어요. 몇 초 안에 답해요.'));
      await syncOffice();
    } catch (error) {
      if (error.status !== 401) toast(error.message);
    } finally {
      state.officeBusy = false;
      $('officeSend').disabled = false;
    }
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

  function buildBubbles(items) {
    var out = [];
    items.forEach(function (item) {
      var isMeeting = Boolean(item.meeting_id);
      var turn = item.turn_index || 0;
      var max = item.max_turns || 1;

      if (isMeeting && turn >= 2) {
        out.push({
          kind: 'relay',
          key: item.id + '-relay',
          text: item.status === 'done'
            ? '🤝 회의 ' + turn + '/' + max + ' · ' + targetName(item.source) + '의 답변'
            : '🤝 회의 ' + turn + '/' + max + ' · ' + targetName(item.source) + '에게 전달 중',
          done: item.status === 'done',
          pending: item.status === 'pending'
        });
      } else {
        out.push({
          kind: 'bubble',
          key: item.id + '-q',
          author: 'me',
          text: stripHeader(item.message),
          chip: isMeeting ? '회의 ' + turn + '/' + max : '',
          at: item.created_at,
          pending: item.status === 'pending'
        });
      }

      if (item.status === 'done' && item.reply) {
        out.push({
          kind: 'bubble',
          key: item.id + '-a',
          author: authorOf(item.source),
          text: item.reply,
          chip: isMeeting ? '회의 ' + turn + '/' + max : '',
          at: item.replied_at,
          pending: false
        });
      } else if (item.status === 'pending') {
        out.push({
          kind: 'typing',
          key: item.id + '-t',
          text: targetName(item.source) + ' 답변 작성 중…'
        });
      }
    });
    return out;
  }

  function renderRoom() {
    var thread = $('feed');
    thread.textContent = '';

    var bubbles = buildBubbles(state.roomItems);
    var pendingCount = bubbles.filter(function (bubble) { return bubble.pending; }).length;

    if (!bubbles.length) {
      var empty = document.createElement('p');
      empty.className = 'empty';
      empty.textContent = '아직 대화가 없어요. 1회 질문을 보내거나 🤝 자동 회의를 시작해 보세요.';
      thread.appendChild(empty);
    }

    if (state.tidy && bubbles.length > 12) {
      var recentStart = bubbles.length - 10;
      var kept = bubbles.filter(function (bubble, index) {
        return index >= recentStart || bubble.pending;
      });
      var note = document.createElement('p');
      note.className = 'tidy-note';
      note.textContent = '이전 대화 ' + (bubbles.length - kept.length) + '개는 정리했어요';
      thread.appendChild(note);
      bubbles = kept;
    }

    bubbles.forEach(function (bubble) {
      if (bubble.kind === 'relay') {
        var relay = document.createElement('p');
        relay.className = 'relay' + (bubble.done ? ' done' : '');
        relay.textContent = bubble.text;
        thread.appendChild(relay);
      } else if (bubble.kind === 'typing') {
        var typing = document.createElement('p');
        typing.className = 'typing';
        typing.textContent = bubble.text;
        thread.appendChild(typing);
      } else {
        thread.appendChild(bubbleRow(bubble.author, bubble.text, bubble.chip, bubble.at, bubble.pending));
      }
    });

    $('roomStatus').textContent = pendingCount
      ? '다음 답변을 기다려요 · ' + pendingCount + '건'
      : (state.lastRoomSync ? '28초마다 자동 동기화 · 마지막 ' + fmtTime(state.lastRoomSync.toISOString()) : '불러오는 중…');
    $('tidy').textContent = state.tidy ? '되돌리기' : '정리';
    scrollToBottom(thread);
  }

  function bubbleRow(author, text, chip, at, pending) {
    var row = document.createElement('div');
    row.className = 'row ' + author;

    var who = document.createElement('div');
    who.className = 'who-line';
    who.textContent = author === 'me' ? '나' : targetName(author);
    row.appendChild(who);

    var bubble = document.createElement('div');
    bubble.className = 'bubble';
    bubble.textContent = text;
    row.appendChild(bubble);

    if (chip || at) {
      var meta = document.createElement('div');
      meta.className = 'meta-line';
      if (chip) {
        var chipEl = document.createElement('span');
        chipEl.className = 'turn-chip';
        chipEl.textContent = chip;
        meta.appendChild(chipEl);
      }
      if (at) {
        var time = document.createElement('span');
        time.textContent = fmtTime(at);
        meta.appendChild(time);
      }
      if (pending) {
        var wait = document.createElement('span');
        wait.textContent = '답변 대기';
        meta.appendChild(wait);
      }
      row.appendChild(meta);
    }
    return row;
  }

  function scrollToBottom(thread) {
    if (!thread) return;
    thread.scrollTop = thread.scrollHeight;
  }

  async function sendRoom() {
    if (state.roomBusy) return;
    var input = $('roomInput');
    var text = input.value.trim();
    if (!text) { input.focus(); return; }

    var meeting = state.mode === 'meeting';
    var participants = participantList();
    var visible = participants.map(targetName).join('·');

    state.roomBusy = true;
    $('roomSend').disabled = true;
    try {
      if (meeting) {
        var body = {
          message: text,
          meeting_turns: state.turns,
          participants: participants,
          gemini_model: state.geminiModel
        };
        try {
          await api('/api/muse-chat/meeting', { method: 'POST', body: JSON.stringify(body) });
        } catch (error) {
          // 예전 릴레이(meeting 경로 없음)만: /send 로 대신 시작한다.
          if (error.status !== 404 && error.status !== 405) throw error;
          await api('/api/muse-chat/send', {
            method: 'POST',
            body: JSON.stringify({
              message: text,
              source: participants[0],
              meeting_turns: state.turns,
              participants: participants,
              gemini_model: state.geminiModel
            })
          });
        }
      } else {
        await api('/api/muse-chat/send', {
          method: 'POST',
          body: JSON.stringify({
            message: text,
            source: state.roomTarget,
            meeting_turns: 1,
            gemini_model: state.geminiModel
          })
        });
      }
      input.value = '';
      autoGrow(input);
      toast(meeting
        ? '🤝 ' + state.turns + '턴 회의(' + visible + ')를 시작했어요.'
        : targetName(state.roomTarget) + '에게 질문을 보냈어요.');
      await syncRoom();
    } catch (error) {
      if (error.status !== 401) toast(error.message);
    } finally {
      state.roomBusy = false;
      $('roomSend').disabled = false;
    }
  }

  /* ------------------------------------------------------------------ */
  /* 입력창 모드(1회 질문 / 자동 회의)                                   */
  /* ------------------------------------------------------------------ */

  function turnOrder(turns) {
    // 참여자 순서대로 돈다: 피클 + 뮤즈면 피클 → 뮤즈 → …
    var names = [];
    var participants = participantList();
    for (var index = 1; index <= turns; index += 1) {
      names.push(targetName(participants[(index - 1) % participants.length]));
    }
    return names.join(' → ');
  }

  function applyMode() {
    var meeting = state.mode === 'meeting';
    $('modeOnce').classList.toggle('active', !meeting);
    $('modeMeeting').classList.toggle('active', meeting);
    $('turnPills').classList.toggle('hidden', !meeting);
    $('roomTargetRow').classList.toggle('hidden', meeting);
    $('participantsRow').classList.toggle('hidden', !meeting);

    Array.prototype.forEach.call(document.querySelectorAll('.pill[data-turns]'), function (pill) {
      pill.classList.toggle('active', parseInt(pill.getAttribute('data-turns'), 10) === state.turns);
    });
    Array.prototype.forEach.call(document.querySelectorAll('.pill.model'), function (pill) {
      pill.classList.toggle('active', pill.getAttribute('data-model') === state.geminiModel);
    });
    if ($('participants')) $('participants').value = state.participants;

    var input = $('roomInput');
    var hint = $('composeHint');
    if (meeting) {
      input.placeholder = state.turns + '턴 회의 안건을 적어 주세요. ' + targetName(participantList()[0]) + '부터 답해요.';
      hint.textContent = state.turns + '턴 회의 · ' + turnOrder(state.turns);
    } else {
      input.placeholder = '질문을 적어 보내세요. 고른 대상이 한 번 답해요.';
      hint.textContent = targetName(state.roomTarget) + '가 한 번 답해요.';
    }
    try {
      sessionStorage.setItem(KEYS.mode, state.mode);
      sessionStorage.setItem(KEYS.turns, String(state.turns));
      sessionStorage.setItem(KEYS.participants, state.participants);
      sessionStorage.setItem(KEYS.geminiModel, state.geminiModel);
    } catch (error) { /* 무시 */ }
  }

  /* ------------------------------------------------------------------ */
  /* 기타 UI                                                             */
  /* ------------------------------------------------------------------ */

  function autoGrow(element) {
    if (!element) return;
    element.style.height = 'auto';
    element.style.height = Math.min(element.scrollHeight, 132) + 'px';
  }

  function bind() {
    $('logout').addEventListener('click', function () { signOut(''); initGate(); });
    $('tabBtnOffice').addEventListener('click', function () { switchTab('office', true); });
    $('tabBtnRoom').addEventListener('click', function () { switchTab('room', true); });

    $('officeSend').addEventListener('click', sendOffice);
    $('officeInput').addEventListener('input', function (event) { autoGrow(event.target); });
    $('officeInput').addEventListener('keydown', function (event) {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); sendOffice(); }
    });

    $('roomSend').addEventListener('click', sendRoom);
    $('roomInput').addEventListener('input', function (event) { autoGrow(event.target); });
    $('roomInput').addEventListener('keydown', function (event) {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); sendRoom(); }
    });

    $('modeOnce').addEventListener('click', function () { state.mode = 'once'; applyMode(); });
    $('modeMeeting').addEventListener('click', function () { state.mode = 'meeting'; applyMode(); });
    $('target').addEventListener('change', function () {
      state.officeTarget = validTarget($('target').value) || 'pickle';
      try { sessionStorage.setItem(KEYS.directTarget, state.officeTarget); } catch (error) { /* 무시 */ }
    });
    $('roomTarget').addEventListener('change', function () {
      state.roomTarget = validTarget($('roomTarget').value) || 'pickle';
      applyMode();
      try { sessionStorage.setItem(KEYS.roomTarget, state.roomTarget); } catch (error) { /* 무시 */ }
    });
    $('participants').addEventListener('change', function () {
      var value = $('participants').value;
      state.participants = PARTICIPANT_SETS[value] ? value : DEFAULT_PARTICIPANTS;
      applyMode();
    });
    Array.prototype.forEach.call(document.querySelectorAll('.pill[data-turns]'), function (pill) {
      pill.addEventListener('click', function () {
        state.turns = parseInt(pill.getAttribute('data-turns'), 10) || 4;
        applyMode();
      });
    });
    Array.prototype.forEach.call(document.querySelectorAll('.pill.model'), function (pill) {
      pill.addEventListener('click', function () {
        var model = pill.getAttribute('data-model');
        state.geminiModel = GEMINI_MODELS.indexOf(model) >= 0 ? model : DEFAULT_GEMINI_MODEL;
        applyMode();
        toast(state.geminiModel === 'gemini-2.5-flash'
          ? '제미나이 Flash 로 보내요 (무료 하루 20회).'
          : '제미나이 Flash-Lite 로 보내요 (무료 하루 500회).');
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
      } else {
        if (state.session) {
          if (state.tab === 'office') syncOffice(); else syncRoom();
        }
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
