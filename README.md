# ai-office-web · AI 비서실 대시보드

피클 AI · 제미나이 · Cue 와 대화하는 웹 화면입니다. (2026-12-14부터 메타 뮤즈 대신 제미나이) GitHub Pages(공개)에서 정적으로 돌아가고, 실제 대화는 `ai-office-relay`(Render)가 중계합니다.

- 구성: `index.html` · `styles.css` · `app.js` · `config.js`
- 로그인: Google 로그인(GIS) → 릴레이가 ID 토큰을 검증 → **24시간 세션 토큰을 sessionStorage 에만** 저장
- 401 이 오면 자동 로그아웃 화면으로 돌아갑니다.

## 채워야 할 값 (2개)

`config.js`:

```js
window.AI_OFFICE_CONFIG = {
  GOOGLE_CLIENT_ID: "....apps.googleusercontent.com",
  RELAY_URL: "https://ai-office-relay.onrender.com"
};
```

값이 비어 있으면 화면에 설정 안내가 뜹니다. **비밀값(공용 키·세션 시크릿)은 이 저장소에 절대 넣지 않습니다.**

Google Cloud 의 **승인된 JavaScript 원본**에 `https://<계정>.github.io` 를 등록해야 로그인 버튼이 동작합니다.

## 미리보기

`preview.html` — 샘플 데이터로 화면만 보는 페이지입니다(로그인·릴레이 연결 없음, 가짜 세션·가짜 응답). Google 설정을 채우기 전에 폰에서 레이아웃을 확인할 때 씁니다.

https://jaehwanjeong386-coder.github.io/ai-office-web/preview.html

## 화면

1. **비서실 지시** — 대상(**피클AI**(기본) / ♊ 제미나이 / 🩵 Cue)을 고르고 한 번 질문합니다. 제미나이는 몇 초 안에 자동으로 답합니다(릴레이가 Gemini API 호출). 25초마다 새 답변을 확인하고, 답변이 화면에 뜨는 즉시 `ack` 처리합니다.
2. **에이전트 채팅방** — 28초마다 전체 피드를 동기화합니다. 말풍선으로 대화가 이어지고, 입력창 위에서 **💬 1회 질문 / 🤝 자동 회의**를 고르고 회의는 **4턴·6턴·8턴**(기본 4턴) 중에 정합니다.
   - 1회 질문은 고른 대상(기본 피클AI)이 한 번 답합니다.
   - **제미나이 모델** 토글로 `Flash-Lite`(기본, 무료 하루 500회) / `Flash`(무료 하루 20회)를 고릅니다. 고른 값은 `gemini_model`로 릴레이에 전달됩니다.
   - 자동 회의는 **참여자**를 고릅니다: `피클 + 제미나이`(기본) · `피클 + Cue` · `3인 전체(피클·제미나이·Cue)`. 고른 순서대로 턴이 돕니다(예: 피클 + Cue 4턴 = 피클 → Cue → 피클 → Cue).
   - 회의를 시작할 때는 `POST /api/muse-chat/meeting` 에 `participants` 를 같이 보내고, 예전 릴레이(경로 없음)면 `/send` 로 대신 시작합니다.
   - 회의 1턴은 머리말을 떼고 주제만 보여 줍니다.
   - 2턴부터는 가운데 한 줄 배지(`🤝 회의 2/4 · 피클AI에게 전달 중`)로 중계됩니다.
   - 모든 메시지에 `회의 n/N` 배지, 상태줄에는 `다음 답변을 기다려요`가 표시됩니다.
   - `정리`는 화면에서만 오래된 대화를 접고 `되돌리기`로 복원합니다(서버 기록은 그대로).

## 색 구분

| 누구 | 위치 | 색 |
| --- | --- | --- |
| 나 | 오른쪽 | 노랑 `#FEE500` |
| 피클AI | 왼쪽 | 민트 |
| ♊ 제미나이 | 왼쪽 | 연파랑(왼쪽 파란 띠) |
| (옛) 메타 뮤즈 | 왼쪽 | 연보라 — 2026-12-14 이전 기록만 |
| Cue | 왼쪽 | 에메랄드·청록(왼쪽 초록 테두리, 이름도 초록) |

## 배포

GitHub Pages — Settings → Pages → Source: `Deploy from a branch`, Branch: `main` / root.
`.nojekyll` 이 있어 Jekyll 처리를 건너뜁니다.

로컬에서 보려면 `python3 -m http.server` 로 폴더를 열면 됩니다(Google 원본에 `http://localhost:8000` 등록 필요).
