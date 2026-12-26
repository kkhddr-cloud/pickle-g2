# 🕶️ 피클 G2 체크리스트 (`pickle-g2`)

Even Realities G2 + MentraOS용 커스텀 미니앱. **피클(Pickle) 앱 알림**이나 **붙여넣은 목록**을 안경 화면(576×288)에 **사라지지 않게 고정 표시**하는 체크리스트입니다.

- 패키지 이름: `io.github.kkhddr_cloud.pickle_g2`
- 미니앱 주소: <https://kkhddr-cloud.github.io/pickle-g2/>
- 설치(바로 열기): <https://apps.mentraglass.com/open?url=https://kkhddr-cloud.github.io/pickle-g2/>

## 설치

1. Mentra 앱에서 Even Realities G2를 연결합니다.
2. 위 **설치(바로 열기)** 링크를 폰에서 열거나, Mentra 앱 → **Add a miniapp**에 `https://kkhddr-cloud.github.io/pickle-g2/` 를 붙여넣습니다.
3. 권한 요청에서 **알림 읽기(READ_NOTIFICATIONS)** 를 허용합니다. (안경 화면 표시는 별도 권한이 없습니다.)

## 기능

| 위치 | 기능 |
| --- | --- |
| Background | `session.phone.notifications.on`으로 폰 알림을 읽어, 피클 앱(기본: `Pickle`, `피클`) 또는 제목·본문에 키워드(`[`, `수정`, `권영학`, `여성일`, `체크`)가 있으면 줄 단위로 파싱해 `session.display.render`로 G2 화면에 **durationMs 없이 고정 표시** |
| 페이지 | 긴 목록은 자동으로 쪽을 나눔 (G2 288px 기준 6줄 + 머리글) |
| 안경 조작 | 위/아래 스와이프 = 다음/이전 쪽 · 한 번 탭 = 지금 쪽 첫 미완료 항목 완료(✓) · 두 번 탭 = 되돌리기 · 길게 = 표시/숨김 · 세 번 탭 = 첫 쪽 · 버튼(있으면) 짧게 = 다음 쪽 / 길게 = 표시 전환 |
| UI (폰) | ① 목록 이름+텍스트를 붙여넣어 안경에 바로 띄우기 ② 각 줄을 탭해 완료(✓) 토글·안경 즉시 동기화 ③ 최근 받은 피클 알림 목록에서 선택해 고정 ④ 전체 지우기(안경 화면 비우기) ⑤ 앱 이름·키워드·자동 고정·알림 감시 설정 |

- 다른 미니앱이 화면을 가져가면(`blocked`) 2초 뒤 다시 띄웁니다.
- 같은 알림이 다시 뜨면 이미 체크한 항목의 ✓는 유지합니다.
- 상태(목록·쪽·알림 기록·설정)는 `session.storage`에 저장되어 앱을 껐다 켜도 남습니다.

## 변경사항

- **v1.0.1** (2026-12-26)
  - 안경 화면을 7개 개별 요소(`header` + `item-0..5`) 대신 **단일 `text` 요소(`id: "board"`)** 로 렌더링 (머리글 + 줄바꿈 + 항목들, `breakMode: "word"`). 호스트 element budget·구형 호스트 호환 문제로 화면이 비어 보이던 문제 대응.
  - `display.render()` 결과(`status`·`reason`·`degraded`·`dropped`)와 `capabilities.display`(`width`·`height`·`canPosition`)를 `AppState.displayDebug` / `displayDiag`에 기록해 UI 상단 상태 배지에 한 줄로 표시 (예: `안경: 576×288 · displayed`, `안경: 미연결`, `blocked: …`).
  - `ready`·`capabilities` 이벤트 수신 시 자동 재렌더, UI의 "안경에 띄우기"·상태 배지 탭 시 `rerender` RPC로 강제 재렌더.
- **v1.0.0** (2026-12-26) — 최초 배포.

## 저장소 구조

이 저장소의 **루트가 그대로 GitHub Pages에 배포되는 미니앱 폴더**입니다. (`main` / `(root)`)

```
/                         ← https://kkhddr-cloud.github.io/pickle-g2/ 로 서빙되는 산출물
├── miniapp.json          ← 번들(zip)과 sha256을 담은 배포용 매니페스트 (pack이 생성)
├── io.github.kkhddr_cloud.pickle_g2-1.0.1-<hash>.zip   ← 최신 미니앱 번들 (1.0.0 zip도 versions 호환용으로 유지)
├── icon.png
├── index.html            ← 사람이 주소를 열었을 때 보는 안내 페이지
└── project/              ← 미니앱 소스 (MentraOS Miniapp SDK)
    ├── miniapp.json      ← 소스 매니페스트 (bundle/versions 없음)
    ├── package.json · build.ts · tsconfig.json · icon.png
    ├── src/
    │   ├── background/index.ts   ← MentraOS 진입점 (registerMiniapp)
    │   ├── background/app.ts     ← 알림 감시 · 파싱 · 표시 · 제스처 · 저장 로직
    │   ├── shared/channels.ts    ← UI ↔ background 채널 타입
    │   ├── shared/parse.ts       ← 체크리스트 파싱 · 알림 매칭
    │   └── ui/                   ← 폰 WebView (React)
    ├── test/smoke.ts     ← 가짜 세션(fakeSession)으로 background 로직 자동 검증
    └── ci/deploy.yml     ← GitHub Actions 자동 빌드·배포 워크플로 템플릿
```

## 다시 빌드하기

```bash
cd project
bun install
bun run typecheck
bun run test        # smoke test (fakeSession)
bun run pack        # mentra-miniapp pack --url https://kkhddr-cloud.github.io/pickle-g2/
cp build/miniapp.json build/*.zip build/icon.png ..
```

`bun run pack`은 공식 `@mentra/miniapp-cli`로 `dist/`(background `iife`, ui)를 만들고 매니페스트를 검증한 뒤 `build/<packageName>-<version>-<sha256앞8자>.zip`과 `bundle`·`versions`가 채워진 `miniapp.json`을 만듭니다. 같은 소스는 항상 같은 ZIP이 되어, 바뀐 게 없으면 폰이 업데이트하지 않습니다.

`.github/workflows/deploy.yml`(Actions 자동 빌드)은 `project/ci/deploy.yml`에 템플릿으로 두었습니다. 워크플로 푸시 권한이 있으면 `.github/workflows/deploy.yml`로 옮겨 쓰세요.

## 참고

- 공식 문서: <https://docs.mentraglass.com/app-devs/getting-started/overview>
- SDK: `@mentra/miniapp` 3.5.0, CLI: `@mentra/miniapp-cli` 0.1.0-dev.5
- 번들은 서명하지 않았습니다(unsigned).
