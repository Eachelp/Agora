# Agora 구조 개선 실행 계획

- 작성일: 2026-11-22
- 상태: **완료(2026-11-22).** 단위별 결과는 8절의 진행 표에, 작업 중 알게 된 것과 남긴 일은 9절에 있습니다. 9절에서 고른 후속 작업(6단계)도 마쳤고, 결과는 10절에 있습니다(2026-11-22).
- 결과: `npm test` 1,445개(통과 1,436, 건너뜀 9), `npm run lint` 문제 0. push와 `main` 합치기는 하지 않았습니다.
- 기준: `main` `f9b078e`(v1.6.0 뒤 커밋 2개), `npm test` 1,415개(통과 1,410, 건너뜀 5)
- 브랜치: `codex/structure-safety-net`(0단계). 1단계부터는 이 브랜치 위에 이어서 만듭니다.
- 범위 밖: API 직접 호출은 사용자 결정으로 아주 나중에 합니다(2026-11-22).

## 1. 목표

동작을 바꾸지 않고 큰 파일을 나누고 공급자별 지식을 한 곳에 모아, 고칠 때 읽어야 하는 코드와 한 파일에서 부딪히는 작업을 줄입니다. 2026-11-22 기준으로 일이 몰린 곳은 다음과 같습니다.

| 파일 | 줄 수 | 몰린 내용 |
|---|---|---|
| `src/chat.js` | 5,266 | 화면 전체, 최상위 `let` 상태 39개 |
| `src/chat/chat-room.js` | 2,848 | `ChatRoom` 클래스 하나(메서드 약 100개, 상태 55종). `runResponseTurn` 약 440줄 |
| `src/chat/chat-ipc.js` | 2,682 | `createChatFeature` 하나가 약 2,370줄, IPC 채널 59개 |
| `src/chat/chat-agent-runner.js` | 842 | `runAgentProcess` 약 590줄 |

공급자 이름(`claude`·`codex`·`agy`)으로 갈리는 분기는 9개 파일에 60곳입니다.

## 2. 공통 규칙

- 코드를 옮기기만 하고 동작은 바꾸지 않습니다. 동작이 바뀌는 항목은 "(동작 변경)"으로 표시합니다.
- 번호 하나가 작업 단위 하나입니다. 단위마다 `npm test`를 통과시킨 뒤 커밋합니다. push와 `main` 합치기는 사용자가 따로 승인합니다.
- `reply-now-prompt-matrix`와 `question-golden`이 그대로 통과해야 합니다. 그래야 프롬프트가 한 글자도 바뀌지 않은 것입니다.
- 옮긴 줄과 고친 줄은 `git diff --color-moved`로 나눠 봅니다.
- 새 파일은 800줄을 넘기지 않습니다(0-4 시험이 막습니다).

## 3. 0단계: 안전망

| 번호 | 할 일 | 완료 기준 |
|---|---|---|
| 0-1 | 소스를 글자로 읽는 시험을 묶음 단위로 읽게 바꿉니다. `test/source-helpers.cjs`가 화면 묶음(`chat.html`에 실린 `chat.js`와 나눌 파일들)과 IPC 묶음(`chat-ipc.js`와 `src/chat/ipc/`)을 돌려주고, 화면 스크립트 전체를 vm에서 돌리는 시험은 묶음의 파일을 차례로 돌립니다. 소스는 건드리지 않습니다. | 시험 파일 22개가 도우미를 쓰고, 시험 수와 결과가 그대로 |
| 0-2 | (동작 변경) `killTree`의 비동기 `taskkill`이 5초 안에 끝나지 않으면 직계 프로세스를 직접 끕니다. 손자 프로세스까지 끝나는지 보는 시험은 시작할 때 `taskkill`을 한 번 써 보고, 이 환경에서 안 되면 이유를 적고 건너뜁니다. | Codex 샌드박스 안에서 `npm test`가 2분 안에 끝남 |
| 0-3 | ESLint를 개발용 의존성으로 넣고 `npm run lint`와 CI에 연결합니다. 메인 쪽 파일부터 없는 이름 참조, 안 쓰는 변수, 중복 키, 빈 `catch`를 잡습니다. 빈 `catch`에는 왜 비웠는지 주석을 답니다. | `npm run lint` 오류 0, CI에 단계 추가 |
| 0-4 | 파일 크기 상한 시험. 지금 큰 파일은 현재 줄 수를 상한으로 적고, 나머지는 800줄이 상한입니다. 파일을 나누면 상한을 낮춥니다. | 시험 추가, 상한 표가 시험 안에 있음 |

## 4. 1단계: `chat-ipc.js` 나누기

`createChatFeature`는 조립만 하고, 내용은 `src/chat/ipc/` 아래로 옮깁니다. 함수 안에서 함께 쓰던 변수(저장소, 방 목록 등)는 묶음 객체 하나로 넘깁니다. 시험 44개가 `createChatFeature` 하나로 들어오고, 시험이 꺼내 쓰는 이름은 `createChatFeature`, `persistInvocationMetrics`, `createRunLogWriter`, `MAX_RUN_LOG_FILES` 넷뿐이라 가장 안전한 대상입니다.

| 번호 | 할 일 (줄 번호는 `f9b078e` 기준) |
|---|---|
| 1-1 | 독립 도우미: Claude 모델 이름 기록(356~480), 첨부 도우미(720~840), 작업 기록 문맥(1020~1075). 1020~1045의 깨진 들여쓰기도 바로잡음 |
| 1-2 | 실행 준비 `makeRunAgent`(846~1000) |
| 1-3 | 프로젝트 기억·AnchorMind·기록관 저장(1320~1450) |
| 1-4 | 방 만들기 `getRoom`·`roomMeta`·`sessionState`(1000~1320) |
| 1-5 | 채널 등록 `registerIpcHandlers`(1560~2540)를 영역별로: 세션·프로젝트, 작업·결정·기억, AnchorMind, 첨부, 대화 진행, 참가자·오케스트레이터 설정, 창 |
| 1-6 | 1-5까지 마친 뒤에도 `chat-ipc.js`가 727줄이라 완료 기준을 맞추려고 더한 항목: 공급자 목록 갱신·재확인(`providersPayload`·`recheckProviders` 등)과 프로젝트·대화 목록 도우미(`getActiveProjectId`·`sessionsPayload` 등) |

완료 기준: `chat-ipc.js` 600줄 이하, 새 파일 각 500줄 이하, 위 네 이름은 그대로.

## 5. 2단계: `chat-room.js` 나누기

`ChatRoom` 클래스는 그대로 두고, 메서드 묶음을 파일로 옮겨 클래스에 붙입니다. 메서드 본문은 그대로입니다. 시험 22개가 `ChatRoom`의 공개 메서드로 들어옵니다.

| 번호 | 할 일 |
|---|---|
| 2-1 | 질문·승인(600~800) |
| 2-2 | 차례 대기열(800~1150) |
| 2-3 | 오케스트레이션(1200~1620) |
| 2-4 | 멈춤 감지(1650~1800) |
| 2-5 | 토론(2400~2760) |
| 2-6 | `runResponseTurn`(1887~2323)을 실행 설정 계산·기억 대기·프롬프트 조립·실행·결과 처리로 나눔. 코드를 실제로 고치는 유일한 항목이라 마지막에 하고 독립 검수를 붙임 |

완료 기준: `chat-room.js` 900줄 이하, `runResponseTurn` 150줄 이하, 오케스트레이터 속성 시험 통과.

## 6. 3단계: `chat.js` 나누기 (0-1이 먼저)

지금 있는 화면 보조 파일(`chat-markdown.js` 등)과 같은 방식으로 `src/renderer/chat/`에 나누고 `chat.html`에 스크립트 줄을 더합니다. 화면 스크립트는 최상위 선언을 서로 함께 쓰므로, 파일을 싣는 순서와 최상위에서 바로 실행되는 코드의 순서를 지킵니다.

| 번호 | 할 일 |
|---|---|
| 3-0 | 화면 파일을 나누기 전에 ESLint가 나눈 파일 사이의 공용 이름을 알게 합니다. 지금 설정은 화면 파일을 하나씩 따로 검사해서, 한 파일의 최상위 상태를 다른 파일에서 쓰면 `no-undef`가 막습니다. 권장안은 `eslint.config.js`가 화면 묶음 파일의 최상위 선언을 읽어 `globals`로 넘기고, 화면 파일의 `no-unused-vars`는 `vars: "local"`로 두는 것입니다. 3단계를 시작할 때 정합니다. |
| 3-1 | 전역 상태 39개와 팝오버 공통 도우미 |
| 3-2 | 사용량 띠와 팝오버(4950~5266). 얽힘이 적어 첫 대상 |
| 3-3 | 메시지 그리기(3300~4200) |
| 3-4 | 프로젝트·세션 사이드바(600~1460) |
| 3-5 | 작업 기록 팝오버(2400~3400) |
| 3-6 | 참가자·오케스트레이터 팝오버(1460~1560, 2100~2300) |
| 3-7 | 입력창·멘션·보내기(4200~4700)와 승인(4800~4950) |

완료 기준: `chat.js` 1,200줄 이하. 단위마다 실제 앱에서 대화, 작업 기록, 프로젝트 설정, 오케스트레이터 팝오버, 사용량 화면을 전후로 캡처해 비교합니다. 시험이 자르는 구간의 시작과 끝 표지가 다른 파일로 갈리면 `rendererSection`이 실패하므로, 그 시험의 표지를 같은 파일 안의 것으로 바꿉니다.

## 7. 4·5단계

| 번호 | 할 일 |
|---|---|
| 4-1 | 노력 단계 규칙(`-low/-medium/-high/-xhigh`, 순서, 한글 이름)을 메인과 화면이 함께 쓰는 파일 하나로 모음. 새 단계를 한 곳만 고쳐 더할 수 있는지 시험 |
| 4-2 | `src/providers/`에 `claude.js`·`codex.js`·`agy.js`를 두고 정의, CLI 위치 찾기, 명령 인자, 출력 해석을 옮김. 위험 우회 플래그를 옮기면 `packaging` 시험이 허용하는 파일(지금은 `chat-argv.js`)도 함께 바꿈 |
| 4-3 | `main.js`의 사용량 조회(565~700)를 `provider-usage.js` 쪽으로 옮김 |
| 5-1 | (기능 추가) 방마다 실행 1건당 한 줄 요약(참가자, 모델, 단계, 걸린 시간, 사용자 대기, 토큰, 종료 사유)을 지우지 않는 파일에 남김 |
| 5-2 | (동작 변경) 두 창에 `sandbox: true`와 CSP. 실제 앱에서 대화, 첨부 미리보기, 수식, 글꼴, 설정 창 확인 |
| 5-3 | `CODEPET_EMOTE` 패턴과 planner 필터가 옛 기록을 읽는 데 필요한지 확인한 뒤 정리 |

이번 계획에서 하지 않는 것: 실행 경계(harness) 정리, 차례마다 새 프로세스를 띄우는 방식, 계정 전환 코드, 폴더 대이동과 `regress-…` 시험 이름 바꾸기, 동기 파일 접근. 새 회귀 시험은 해당 모듈의 시험 파일에 넣습니다.

## 8. 진행 상태

커밋 메시지 앞에 번호를 붙입니다(예: `refactor(0-1): …`). `git log --grep "(0-1)"`로 찾습니다.

| 번호 | 상태 | 메모 |
|---|---|---|
| 0-1 | 완료(2026-11-22) | 시험 파일 22개의 63곳을 `test/source-helpers.cjs`로 바꿈. 바꾸기 전후 같은 시험 233개가 그대로 통과. 검수 반영: 구간을 자르는 시험 13개 파일이 `rendererSection`·`ipcSection`을 씀(표지를 못 찾거나 끝 표지가 다른 파일에 있으면 실패). 화면 묶음은 따옴표 종류와 `./` 유무에 상관없이 읽고, 주석 처리한 스크립트는 빼며, `chat.html`이 싣지 않는 `src/renderer/chat/` 파일이나 모듈 스크립트가 있으면 실패. IPC 묶음은 하위 폴더까지 읽음. 위험 플래그 시험은 `src` 전체를 봄 |
| 0-2 | 완료(2026-11-22) | `killTree`에 5초 제한, 손자 확인 시험 3개는 `test/process-tree-helpers.cjs`로 환경을 보고 건너뜀. `npm test` 샌드박스 안 29초(1,419개 중 통과 1,410·건너뜀 9), 밖 통과 1,414·건너뜀 5. 검수 반영: CI(`CI` 환경 변수)에서는 건너뛰지 않음 |
| 0-3 | 완료(2026-11-22) | ESLint 10.15(`npm run lint`, CI). 소스·`bin`·`scripts`·시험 전체에 4개 규칙. 빈 블록 67곳(소스 54, 시험 13)에 이유 주석, 안 쓰는 변수 17개 정리(그중 8개는 0-1에서 생김). 빠져 있던 확인 1개를 되살리고 흔들리던 시험 1개의 여유를 늘림(9절). 검수 반영: 동작과 어긋난 주석 2곳을 고치고, 쓰지 않는 `@eslint/js`를 빼고, `codex-proxy` 시험의 "다시 쓰지 않는다" 확인을 되살림 |
| 0-4 | 완료(2026-11-22) | `test/file-size.test.js`. 800줄 넘는 JS 8개는 현재 줄 수가 상한(`chat.js` 5,271, `chat-room.js` 2,853, `chat-ipc.js` 2,698 등), 나머지·새 파일은 800줄. 상한이 지금보다 100줄 넘게 크면 낮추라고 실패 |
| 1-1 | 완료(2026-11-22) | `src/chat/ipc/`에 `claude-models.js`(101줄)·`attachments.js`(177줄)·`workflow-context.js`(44줄). 상태가 필요 없는 함수와 상수는 모듈 최상위에, 저장소·방 목록 등을 쓰는 함수는 `create…(ctx)` 팩토리에 둠. `createChatFeature` 끝의 조립 구역이 `ctx`를 만들어 넘김(let 상태는 접근자). 옮긴 선언 15개는 `ctx.`와 들여쓰기를 빼면 옮기기 전과 같음(기계 비교). `roomMeta` 근처 들여쓰기 바로잡음. `chat-ipc.js` 2,698→2,432줄 |
| 1-2 | 완료(2026-11-22) | 실행 로그 도우미(로그 쓰기·정리, 지표 저장, 실행 번호)를 `ipc/run-logs.js`(162줄)로, `makeRunAgent`를 `ipc/run-agent.js`(182줄)로 옮김. 시험이 꺼내 쓰는 `createRunLogWriter`·`persistInvocationMetrics`·`MAX_RUN_LOG_FILES`는 `chat-ipc.js`가 계속 내보냄. 옮긴 선언은 기계 비교로 같음. `chat-project-ipc` 시험의 정규식이 `ctx.`를 허용하게 고침. `chat-ipc.js` 2,432→2,127줄 |
| 1-3 | 완료(2026-11-22) | 열린 방의 기억·작업 기록 문맥 새로 고침, AnchorMind 기억 불러오기·남기기, 기록 담당 요약 저장 함수 9개를 `ipc/project-memory.js`(145줄)로 옮김. 방 만들기도 쓰는 저장 실패 안내 표시(`saveFailureNoticed`)는 `chat-ipc.js`에 두고 `ctx`로 넘김. 옮긴 선언은 기계 비교로 같음. `chat-ipc.js` 2,127→2,017줄 |
| 1-4 | 완료(2026-11-22) | 방 만들기와 방 상태(`getRoom`·`roomMeta`·`sessionState`·`recordDiscussion` 등 9개)와 그것만 쓰던 최상위 `publicMeta`·`QUESTION_EVENT_KINDS`를 `ipc/rooms.js`(355줄)로 옮김. `publicMeta`는 `chat-ipc.js`가 계속 내보냄. 옮긴 선언은 기계 비교로 같음. 앞 단계에서 한 줄로 만든 100자 넘는 목록 6곳을 이름마다 한 줄로 고침. `chat-ipc.js` 2,017→1,718줄 |
| 1-5 | 완료(2026-11-22) | 채널 59개를 영역별 모듈 7개(`ipc/channels-app.js`·`channels-projects.js`·`channels-workflow.js`·`channels-anchormind.js`·`channels-attachments.js`·`channels-conversation.js`·`channels-room-settings.js`, 52~288줄)로 옮김. 각 모듈은 `register…Channels(ctx)` 하나를 내놓고, `registerIpcHandlers`는 이 일곱을 부름. 채널 59개 모두 기계 비교로 같음. 처리기를 글자로 찾던 시험 2곳이 `ctx.`를 허용하게 고침(그중 `anchormind-ipc`는 처리기를 못 찾으면 실패하게 함). `chat-ipc.js` 1,718→727줄이라 크기 시험의 표에서 뺌 |
| 1-6 | 완료(2026-11-22) | 공급자 목록 갱신·재확인을 `ipc/providers.js`(73줄)로, 프로젝트·대화 목록 도우미와 둘러보기 상태(`browsingReadOnly`)를 `ipc/sessions.js`(182줄)로 옮김. 옮긴 선언은 기계 비교로 같음. **1단계 완료 기준 충족:** `chat-ipc.js` 2,698→519줄, `src/chat/ipc/` 새 파일 16개 모두 355줄 이하, 시험이 꺼내 쓰는 이름 그대로 |
| 2-1 | 완료(2026-11-22) | 질문·승인 메서드 19개와 그것만 쓰던 최상위 상수·함수(`approvalGrant` 등 6개)를 `src/chat/room/questions.js`(303줄)의 `QuestionMethods`로 옮김. `chat-room.js`는 클래스 뒤에서 `attachMethods(ChatRoom, QuestionMethods)`로 붙임(`room/attach-methods.js`: 설명자 그대로 옮기고 이름이 겹치면 던짐). 옮긴 메서드·선언 26개는 글자까지 같음. `chat-room.js` 2,853→2,566줄 |
| 2-2 | 완료(2026-11-22) | 차례 대기열 메서드 31개를 둘로 나눠 옮김: 예약과 대기열 상태·끼어들기·취소 17개는 `room/turn-queue.js`(275줄, `TurnQueueMethods`), 대기열 돌리기·실행 단위·쉬는지 확인 14개는 `room/turn-pump.js`(278줄, `TurnPumpMethods`). 글자까지 같음. `chat-room.js` 2,566→2,037줄 |
| 2-3 | 완료(2026-11-22) | 오케스트레이션 메서드 16개와 단계 결과 도우미(`stageEntryFromOutcome`·`renderStageEntry`·`clipReport`·`clipTail`)·보고 길이와 단계 수 상수를 `room/orchestration.js`(439줄, `OrchestrationMethods`)로 옮김. `runResponseTurn`도 쓰는 `MAX_ORCHESTRATION_STAGES`는 `chat-room.js`가 다시 불러옴. 글자까지 같음. `chat-room.js` 2,037→1,612줄 |
| 2-4 | 완료(2026-11-22) | 멈춤 감지(시작 못 한 차례, 진전 없는 실행 안내) 7개와 실행 추적(실행 수, 입력 중 표시) 4개, 멈춤 기준 상수 2개를 `room/run-watch.js`(147줄, `RunWatchMethods`)로 옮김. 차례 대기열과 응답 실행도 쓰는 `isFreeChatContext`는 남김. 글자까지 같음. `chat-room.js` 1,612→1,475줄 |
| 2-5 | 완료(2026-11-22) | 토론 메서드 4개(`startDiscussion` 257줄 포함)와 토론 길이 범위(`DISCUSSION_TURN_BUDGET_MIN`·`MAX`·`clampDiscussionTurnBudget`)를 `room/discussion.js`(351줄, `DiscussionMethods`)로 옮김. `chat-room.js`는 이 셋을 불러와 지금처럼 다시 내보냄. 파일 머리 설명 주석이 붙어 있는 `DEFAULT_DISCUSSION_RUN_BUDGET`는 남김. 글자까지 같음. `chat-room.js` 1,475→1,144줄 |
| 2-6 | 완료(2026-11-22) | 1/2: `runResponseTurn`과 이것만 쓰던 도우미를 `room/response-turn.js`로 글자 그대로 옮김. 2/2: 그 파일 안에서 `runResponseTurn`(434→123줄)을 단계 함수로 나눔. `await`는 모두 `runResponseTurn`에 남기고 단계 함수는 동기라 실행 순서가 같음: 실행 설정 `prepareTurnSettings`, 프롬프트 조립 `turnPromptBuilder`, 실행 시작 `startTurnRun`, 실행 요청 `turnRunRequest`, 승인 불가 사유 `unapprovableResult`, 실패 기록 `recordFailedTurn`, 답 읽기·기록 `readTurnReply`·`recordTurnReply`. 줄 비교로 바뀐 줄이 연결 줄뿐임을 확인. 미세한 차이 하나: 실행 이벤트 함수가 바깥 `let runId` 대신 자기 시도의 `runId`를 씀(승인 재시도는 앞 실행이 끝난 뒤 시작하므로 실제로는 같음). **2단계 완료 기준 충족:** `chat-room.js` 2,853→625줄, `runResponseTurn` 123줄, 오케스트레이터 속성 시험 통과 |
| 3-0 | 완료(2026-11-22) | `eslint.config.js`가 채팅 화면 묶음(`chat.js`와 `src/renderer/chat/`)의 최상위 이름을 읽어 서로에게 전역으로 알려 주고, 묶음 파일의 `no-unused-vars`는 `vars: "local"`로 봄. 파서는 ESLint 위치에서 찾은 `espree`. 임시 파일 두 개로 다른 파일의 상태·함수 공유는 통과하고 오타 이름은 `no-undef`로 잡히는 것을 확인 |
| 3-2 | 완료(2026-11-22) | 사용량 함수 8개(`loadUsage`·`renderUsageStrip`·`openUsagePopover` 등)를 `src/renderer/chat/usage.js`(240줄)로 옮기고 `chat.html`이 `chat.js` 바로 앞에서 싣게 함. 옮긴 함수는 글자까지 같고 `chat.js`에 남은 함수 아닌 문장 215개는 순서까지 같음. 오프스크린 캡처 8장(대화·작업 기록·오케스트레이터·사용량·프로젝트 설정·참가자·토론·환경 진단)이 기준 화면과 바이트까지 같음. `chat.js` 5,271→5,035줄 |
| 3-3 | 완료(2026-11-22) | 메시지 그리기 함수 19개를 `renderer/chat/messages.js`(667줄)로, 실시간 실행 이벤트·실패 말풍선·입력 중 표시 함수 9개를 `renderer/chat/live-runs.js`(247줄)로 옮김. 함수는 글자까지 같고 남은 문장은 순서까지 같음. 구간이 파일 경계를 넘은 시험 3곳(`question-ui`·`reply-now-ui`·`regress-chat-renderer-state`)은 원래 구간의 선언이 그대로 실리도록 구간을 고침(`rendererSection`은 끝 표지를 생략하면 그 파일 끝까지 자름). 화면 8장 기준과 같음. `chat.js` 5,035→4,134줄 |
| 3-4 | 완료(2026-11-22) | 프로젝트 트리·대화 목록·대화 메뉴 함수 21개를 `renderer/chat/sidebar.js`(432줄)로, 프로젝트 설정·새 프로젝트 팝오버·작업 폴더 변경 반영 3개를 `renderer/chat/project-settings.js`(319줄)로 옮김. 함수는 글자까지 같고 남은 문장은 순서까지 같음. 구간이 파일 경계를 넘은 시험 2곳(`anchormind-ui`·`regress-workspace-header-sync`)은 원래 구간과 같은 함수만 싣도록 고침. 화면 8장 기준과 같음(첫 캡처의 단추 모서리 14픽셀 차이는 다시 찍어 재현되지 않음). `chat.js` 4,134→3,391줄 |
| 3-5 | 완료(2026-11-22) | 작업 기록 팝오버(`openWorkflowPopover` 733줄 등 5개)를 `renderer/chat/workflow-popover.js`(774줄)로, AnchorMind 화면(머리줄 상태, 기억하기 팝오버, AnchorMind 탭) 4개를 `renderer/chat/anchormind.js`(153줄)로 옮김. 함수는 글자까지 같고 남은 문장은 순서까지 같음. 선언만 담던 구간이 파일 경계를 넘은 시험 3곳은 새 도우미 `rendererDeclarations(이름…)`로 원래 구간과 같은 선언을 이름으로 고르게 바꿈(다시 옮겨도 깨지지 않음). 화면 8장 기준과 같음. `chat.js` 3,391→2,471줄 |
| 3-6 | 완료(2026-11-22) | 머리줄과 오케스트레이터 칩·팝오버·진행 상태 줄 함수 6개를 `renderer/chat/header.js`(253줄)로, 참가자 칩·답변 대기 줄·참가자 설정·넘기기·결론 종합 팝오버 함수 9개를 `renderer/chat/agents.js`(412줄)로 옮김. 함수는 글자까지 같고 남은 문장은 순서까지 같음. 시험 구간 8곳을 `rendererDeclarations`로 바꾸고(3-1·3-7에서 옮길 함수가 걸린 구간도 미리), 즉시 실행 문장이 섞인 1곳은 선언과 `chat.js`의 문장 구간으로 나눠 실음. 화면 8장 기준과 같음. `chat.js` 2,471→1,815줄 |
| 3-7 | 완료(2026-11-22) | 작성 중 첨부·멘션 자동완성·입력창·보내기 함수 10개를 `renderer/chat/composer.js`(174줄)로, 도구 승인 카드와 입력창 잠금 함수 6개를 `renderer/chat/approvals.js`(79줄)로 옮김. 함수는 글자까지 같고 남은 문장은 순서까지 같음. 끊긴 시험 구간 2곳 고침(즉시 실행 문장만 담던 구간은 `chat.js`의 다음 문장을 끝 표지로, 함수 넷을 담던 구간은 `rendererDeclarations`로). 화면 8장 기준과 같음. `chat.js` 1,815→1,577줄 |
| 3-1 | 완료(2026-11-22) | (계획 순서와 달리 다른 묶음을 다 옮긴 뒤 마지막에 함) 팝오버 공통 도우미 8개를 `renderer/chat/popover.js`(124줄)로, 환경 진단 창 5개를 `doctor.js`(116줄)로, 여러 파일이 함께 쓰는 도우미 13개(참가자·모델·노력 표기, 알림, `call`)를 `common.js`(147줄)로, 화면 틀 12개(응답 방식, 사이드바 너비·접기, 화면 설정, 방 바꾸기와 방별 상태)를 `shell.js`(129줄)로 옮김. 전역 상태(let·const)는 옮기지 않음: 초기값이 있는 상태를 앞 파일로 옮기면 즉시 실행 문장과의 순서가 바뀌므로, `chat.js`를 DOM 요소·상태 선언, 이벤트 연결, 상태 적용(`applyFullState`), 초기화를 맡는 파일로 남김. 끊긴 시험 구간 3곳 고침. 화면 8장 기준과 같음(흔들림 두 번은 세 번째 캡처에서 같음). **3단계 완료 기준 충족:** `chat.js` 5,271→1,075줄, 화면 파일 15개(가장 큰 `workflow-popover.js` 774줄) |
| 4-1 | 완료(2026-11-22) | (작은 동작 변경) 노력 단계 규칙을 `src/shared/effort-rules.js` 하나로 모음: 변형 단계 목록(순서), 한글 이름, 변형 id·접미사·라벨 표기 정규식. 메인(`provider-capabilities.js`·`chat-agents.js`)은 `require`로, 화면(`chat.html`)은 `chat.js`보다 먼저 싣는 일반 스크립트로 씀. 흩어져 있던 5곳(`EFFORT_LABELS` 포함)이 이 파일을 쓰고, 곳마다 대소문자 처리는 원래대로. AGY 모델 목록 캐시 지문에 단계 목록을 넣어, 단계를 더하면 이 파일만 고쳐도 캐시가 무효화됨(대신 이번에 한 번 AGY 목록을 다시 받음). 시험 `effort-rules`: 다른 파일에 목록·이름이 없음, 규칙이 원래와 같음, 시험용 단계를 이 파일에만 넣어도 세 규칙에 함께 들어감. 화면 8장 기준과 같음 |
| 4-2 | 완료(2026-11-22) | 공급자 지식을 `src/providers/`의 공급자 파일로 모음: `claude.js`(416줄: 모델 별칭과 표시명, 정의, CLI 후보 경로, 명령 인자, stream-json 해석), `codex.js`(214줄: 정의, CLI 후보 경로, app-server 모델 조회, 명령 인자, `--json` 해석), `agy.js`(526줄: 모델 목록과 노력 변형 접기, 정의, CLI 후보 경로와 GUI 흔적, 명령 인자, stream-json 해석과 승인 판별). 셋이 함께 쓰는 이벤트 모양과 도우미는 `output-events.js`(130줄)로 떼어 순환 참조를 막음. `provider-capabilities.js`에는 탐지 서비스, 공개 뷰, 공급자 목록 조립(`PROVIDER_DEFS`)과 후보 경로 분배만 남음(1,241→664줄). `chat-argv.js` 418→299줄, `chat-events.js` 492→55줄. 위험 우회 플래그가 공급자 파일로 옮겨 가서 `packaging` 시험은 그 세 파일을 허용하되, 플래그 줄마다 `if (autoApprove)` 조건이 붙었는지까지 봄. 확인: 옛 세 파일의 최상위 선언(require 제외) 96개 중 다시 쓴 3개를 뺀 93개가 글자까지 같음(58개는 공급자 파일 넷으로 옮김), 다시 쓴 셋(`PROVIDER_DEFS`·`cliCandidates`·`guiEvidencePaths`)은 옛 모듈과 값·동결 상태·경로 216개 조합의 결과가 같음, `buildAgentInvocation`은 입력 60,480개 조합에서 결과가 같음 |
| 4-3 | 완료(2026-11-22) | `main.js`의 사용량 조회(Codex 게이지 변환, 공급자별 계정·사용량 읽기, `loadProviderSnapshots`·`getUsageData`)를 `provider-usage.js`로 옮김. 계산만 하는 Codex 게이지 변환 두 함수는 최상위에 두고, 계정 전환기·Claude 로그인 확인·CLI 버전이 필요한 조회 다섯 개는 새 팩토리 `createProviderSnapshots` 안에 둠. `main.js`는 계정 전환기를 만든 직후 이 팩토리에 넘김. `main.js` 779→642줄, `provider-usage.js` 365→522줄. 확인: 옛 `main.js` 함수와 새 팩토리를 같은 가짜 의존성으로 돌려 실패 조합 4,608가지에서 결과와 호출 기록이 같음. 소스에서 두 함수를 찾던 `agora-ui` 시험은 새 위치를 보게 고침 |
| 5-1 | 완료(2026-11-22) | (기능 추가) 방 폴더의 `runs.jsonl`에 CLI를 띄운 실행 1건당 JSON 한 줄을 덧붙임(시작 전에 막힌 차례는 남지 않고, 승인 뒤 다시 실행하면 한 차례가 두 줄): 참가자, 모델·노력·CLI가 보고한 실제 모델, 오케스트레이션 역할·라운드·단계, 시작·끝 시각과 걸린 시간, 사용자 대기(질문 도구), 토큰, 성공 여부와 종료 사유. 값은 지표 파일과 같은 정규화를 거침. 원본 로그(최근 20회)·지표 파일(최근 100회)과 달리 정리하지 않고, 방을 지우면 방 폴더와 함께 휴지통으로 감. 방은 지휘·작업자 차례의 실행 요청에만 `orchestration`(`{ id, role, round, stage, stageTotal }`)을 싣고(보통 차례의 요청 모양은 그대로), 늘 null이던 지표 파일의 `stage` 칸도 `lead r2`·`worker r2 1/3`으로 채움. 요약 쓰기가 실패해도 실행과 지표 저장에는 영향 없음. 시험: 기존 지표 시험에 요약 줄 모양 확인을 더하고, 새 시험 4개(지휘·작업자 차례의 단계·토큰·대기·실제 모델, 지표 파일이 100개로 정리돼도 요약은 모두 남음, 요약 쓰기 실패, 실행 요청의 단계 정보). README 저장 위치 표에 `runs.jsonl`과 로그·지표의 보존 개수를 적음 |
| 5-2 | 완료(2026-11-22) | (동작 변경) 채팅 창과 설정 창을 `sandbox: true`로 바꾸고, 두 HTML에 CSP를 둠: `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'`. 두 preload는 `electron` 모듈만 쓰므로 그대로 돎. `style-src`의 `'unsafe-inline'`은 HTML의 `style` 속성, `img-src`의 `data:`는 첨부 미리보기, `font-src`는 KaTeX 글꼴 때문. 시험 `window-security`: 두 창의 webPreferences, preload가 `electron`만 require, CSP 지시문, HTML에 인라인 스크립트·이벤트 속성 없음(일부러 어긴 네 경우를 모두 잡음). 확인: 오프스크린 캡처(실제 `createChatFeature`·preload·HTML. 채팅 창 8장에 수식과 이미지 첨부 미리보기를 더하고 설정 창 세 탭)를 적용 전과 비교해 11장 중 10장이 바이트까지 같음. 설정 창 첫 탭 1장은 카드 모서리 124픽셀이 색 한 단계씩 다름: CSP 줄을 넣기만 해도(`script-src`만 둬도) 매번 같게 나고 sandbox만 켰을 때는 없어 첫 그리기 경로 차이로 봄(글자·이미지·배치 차이 없음). CSP 위반 기록은 없고, 개발 모드의 Electron 보안 경고(Insecure Content-Security-Policy)가 사라짐. 실제 CLI 대화, 파일 끌어다 놓기, 설치본 확인은 남음 |
| 5-3 | 완료(2026-11-22) | 확인 결과 planner 필터는 지금도 필요해 남김: 이 PC의 `workflow.json` 작업 71개 중 47개가 옛 Planner 카드(`origin: "planner"`)이고 45개가 진행 중 상태라, 필터를 지우면 매 프롬프트의 진행 중 작업에 섞임. 저장소가 읽을 때 `planner`를 그대로 두는 것도 같은 이유로 필요해(`manual`로 바뀌면 필터를 지나침) 이유를 주석으로 남기고, 쓰이지 않던 조건 분기를 지움. `CODEPET_EMOTE` 제거는 옛 기록을 읽는 길에는 쓰이지 않고 새 응답에만 적용됨. 이 PC의 대화 10개·휴지통 30개와 전역 CLI 지시 파일에는 그 표기가 없지만 팀원 환경은 확인할 수 없어, 몇 줄짜리 보호 장치는 동작 그대로 두고 설명만 바로잡음(낡은 파일 위치를 가리키던 주석 포함). 사용자 데이터는 개수만 읽었고 고치지 않음 |

## 9. 작업 중 알게 된 것

- 소스를 글자로 읽는 시험은 처음 센 11개가 아니라 22개 파일(63곳)이고, 그중 4개 파일은 `chat.js` 전체를 vm에서 실행합니다(2026-11-22).
- Codex 샌드박스 안에서 `taskkill`은 끝나지 않거나(11-22 오전, 전체 시험 중 몇 분째 살아 있음) 곧바로 실패합니다(같은 날 오후, 종료 코드 1). 어느 쪽이든 프로세스 트리를 끝내지 못합니다. 0-2 전에는 이 때문에 종료 시험 파일 4개(`chat-agent-runner`, `question-runner`, `regress-kill-tree`, `reply-now-quit-kill`)가 멈추거나 실패했습니다. 샌드박스 밖에서는 모두 통과합니다.
- `orchestrator-property` 시험은 "오케스트레이션 도중의 보통 메시지·작업자 끝남"이 실제로 일어났는지 값을 모으기만 하고 확인하지 않았습니다. 0-3에서 확인을 되살렸고 통과합니다.
- `question-runner`의 "답을 기다리는 동안은 시간 제한이 멈춘다" 시험은 여유가 200ms뿐이라, 전체 시험이 함께 돌아 자식 프로세스가 늦게 뜨면 실패했습니다(샌드박스 안 3번 중 2번). 확인 내용은 그대로 두고 여유를 600ms로 늘렸습니다.
- 0단계 독립 검수(2026-11-22): 막힐 문제는 없었습니다. 샌드박스 밖에서는 손자 확인 시험 3개를 포함한 종료 시험 50개가 모두 통과했습니다. 중간 3건은 (1) 이어 붙인 묶음에서 `indexOf`로 구간을 자르는 시험은 파일을 나누면 엉뚱한 코드가 섞이거나 헛되이 통과할 수 있다, (2) 화면 파일을 나누면 ESLint `no-undef`가 파일 사이의 공용 이름을 막는다, (3) 화면 묶음이 `chat.html`의 스크립트를 놓칠 수 있다였습니다. (1)·(3)과 낮음 항목은 바로 고쳤고(8절), (2)는 3-0으로 넣었습니다.
- `codex-proxy`의 "마커가 없으면 파일을 건드리지 않는다" 시험은 원래 수정 시각을 읽어 두기만 하고 비교하지 않았습니다. 수정 시각을 과거로 고정한 뒤 그대로인지 보게 해서, 같은 내용으로 다시 써도 잡힙니다.
- `chat-project-ipc` 시험은 `const canonicalWorkspace = canonicalWorkspaceForMeta(meta)`라는 글자를 찾습니다. 1-2에서 `makeRunAgent`를 옮기면 이 줄에 `ctx.`가 붙으므로 시험의 정규식을 함께 고칩니다.
- 1단계에서 소스를 글자로 찾는 시험 3곳(`chat-project-ipc`, `agora-ui`, `anchormind-ipc`)이 이름 앞의 `ctx.` 때문에 깨져 정규식을 고쳤습니다. 그중 `anchormind-ipc`는 처리기를 못 찾으면 빈 값끼리 비교해 헛되이 통과하는 시험이라, 먼저 찾았는지 확인하게 했습니다.
- 1단계의 코드 이동은 커밋하지 않은 임시 도구로 했습니다. 도구는 범위 분석으로 바깥 이름만 `ctx.`로 바꾸고, 옮긴 뒤에는 옮기기 전 선언·채널과 글자를 비교했습니다(`ctx.`와 들여쓰기만 다름).
- 1단계 독립 검수(2026-11-22): 막힐 문제는 없었고 높음·중간 0건, 낮음 5건이었습니다. 반영한 것: 옛 위치를 가리키던 주석 6곳을 새 파일로 고침, 이 표의 줄 수 4곳을 최종 값으로 고침, `ctx` 이름 확인 시험(`test/chat-ipc-ctx.test.js`) 추가. 이 시험은 모듈이 쓰는 `ctx.이름`이 모두 조립 구역이나 팩토리에서 주어지는지, 팩토리가 만들어지는 동안 `ctx`를 읽지 않는지 확인합니다(`ctx.오타`는 lint가 잡지 못합니다).
- 새 모듈(`src/chat/ipc/`, `src/chat/room/`)은 모두 `"use strict"`를 씁니다. 옛 `chat-ipc.js`와 `chat-room.js` 최상위에는 없었습니다(`ChatRoom` 클래스 본문은 원래 strict). 옮긴 코드에 strict에서 달라지는 문법(블록 안 함수 선언, 선언 없는 변수 쓰기, 고정된 객체에 쓰기)이 없음을 검수에서 확인했습니다.
- 다음에 손볼 만한 모듈 경계(검수 의견, 동작과 무관): `ipc/sessions.js`에 작업 기록 묶음(`workflowForProject`)과 폴더 고르기 대화 상자(`chooseWorkspace`)가 섞여 있고, `ipc/rooms.js`에 토론 기록 차례(`recordDiscussion`)가 있으며, `ipc/run-logs.js`가 바뀌는 집합(`closingRunLogs`)을 내보내 `channels-projects.js`가 읽습니다. → 6-8에서 정리했습니다(10절).
- 3단계 화면 비교(2026-11-22): 실제 메인 프로세스 코드(`createChatFeature`)와 `chat.html`을 오프스크린 창에 싣고 고정 데이터와 가짜 공급자로 화면 8장을 캡처하는 임시 하네스(커밋하지 않음)로 전후를 바이트 단위로 비교합니다. 사용자 데이터 폴더와 실행 중인 Agora는 쓰지 않습니다(임시 `AGORA_HOME`·`userData`). 같은 코드로 두 번 찍으면 같지만, 드물게 둥근 모서리의 안티에일리어싱 픽셀 수십 개가 한 단계씩 다르게 찍히는 경우가 있어, 차이가 나면 다시 찍어 재현되는지 확인합니다.
- 2-6 독립 검수(2026-11-22): 막을 문제는 없었습니다. 원래와 새 `runResponseTurn`을 가짜 러너로 4만 개 시나리오에서 비교해 반환값·말풍선·이벤트·러너 인자·마이크로태스크 시점까지 차이 0건이었고, 알고 있던 `runId` 붙잡기만 늦은 이벤트를 합성한 경우에 달랐습니다(화면은 모르는 `runId`의 이벤트를 무시하므로 무해). 반영: `prepareTurnSettings` 반환 모양에 `rememberable` 자리, 헷갈리던 `request` 이름을 `runInput`으로, "작업자 차례는 질문 도구 목적을 `other`로 묻는다(설계 `(6))" 시험 추가. 시험이 덮지 못하는 기존 경로(다음에 시험을 붙일 후보): 중지 뒤 늦은 실행 이벤트 버리기, 입력 중 표시 켜기, 프롬프트 조립 실패 반환값, 성공 반환의 `messageId`, 성공 말풍선의 `deliveries`, 실패 반환의 `stopReason` 기본값, 실패 말풍선의 `runId`, 시작할 때 참가자 사용 가능 검사, 승인 직후 중지, 지휘 모델 지정 때 `resolvedModel` 비우기, `promptMessages`의 `independent` 인자. → 6-1에서 시험을 붙였습니다(10절).
- 3단계 독립 검수(2026-11-22): 막힐 문제는 없었고 높음·중간 0건, 낮음 7건이었습니다. 검수는 옮긴 함수 139개가 글자까지 같고, `chat.html`이 싣는 스크립트의 최상위 이름 274개에 중복이 없으며, 구간을 바꾼 시험 21곳이 원래와 같은 문장을 싣는 것을 따로 확인했습니다. 반영한 것: 경계가 어긋난 함수 4개를 쓰는 곳 가까이로 옮김(`renderAgentMessageContent`→`messages.js`, 세 파일이 함께 쓰는 `requestSessionMeta`→`common.js`, `agentChipHint`→`agents.js`, `syncComposerLock`→`approvals.js`), `chat.html`의 화면 스크립트를 공통 도우미부터 화면 영역 순으로 정리, `chat.js`의 낡은 `/* global */`을 고치고 구역 머리글 끝에 함수가 있는 파일을 적음, 끝 표지 없이 파일 끝까지 자르던 시험 3곳을 `rendererDeclarations`로 바꾸고 구간 도우미가 끝 표지를 꼭 받게 함, 묶음 파일에 문법 오류가 있어도 lint가 설정 오류로 멈추지 않게 함. 새 시험 `chat-renderer-bundle`은 ESLint가 파일 사이에서 보지 못하는 세 가지를 막습니다: 화면 파일은 함수 선언만 둔다, 최상위 이름은 한 곳에서만 선언한다, 아무도 쓰지 않는 최상위 선언이 없다(묶음 파일은 `vars: "local"`이라 ESLint가 알리지 않음). 위반을 일부러 넣어 세 시험이 모두 실패하는 것을 확인했습니다. 남긴 것: 큰 함수 나누기(`openWorkflowPopover` 733줄, `renderMessage` 243줄, `openProjectSettings` 235줄, `openAgentPopover` 170줄. `workflow-popover.js`는 774줄로 기본 상한 800줄에 가까움)와 `shell.js`라는 이름.
- 4-2에서 옮기지 않은 공급자 분기(다음에 손볼 후보): 탐지 서비스(`createCapabilityService`)의 로그인 확인(Claude의 JSON 응답), 별칭 표시명 기록, 모델 카탈로그 조회 분기(Codex app-server, AGY 조회와 캐시 버전), `chat-argv.js`의 첨부 전달 방식(`buildDeliveries`)·질문 도구 인자(`questionToolArgs`)·AGY 프롬프트 전달 방식, `chat-usage.js`의 공급자별 사용량 읽기, `chat-agents.js`의 모델 해석. 탐지 서비스와 첨부·질문 규칙은 여러 공급자를 견주어 정한 규칙이라 이번에는 그대로 두었습니다. 탐지 시간 제한(`PROBE_TIMEOUT_MS`·`MODEL_PROBE_TIMEOUT_MS`)은 4-2 검수 뒤 `probe-limits.js` 한 곳으로 모았습니다. → 출력 해석기·명령 조립·탐지 서비스의 분기는 6-4~6-6에서 공급자 파일로 옮겼습니다(남긴 것은 10절).
- 4-3으로 사용량 조회(`createProviderSnapshots`)를 가짜 계정 전환기로 시험할 수 있게 됐습니다. 지금은 이 경로를 직접 보는 시험이 없으므로, 실패할 때 화면에 보이는 문구(로그인 필요·조회 불가·토큰 만료)와 공급자 순서를 지키는 시험을 붙일 만합니다. → 6-2에서 붙였습니다(10절).
- 4-2 독립 검수(2026-11-22): 막을 문제는 없었고 높음 0건, 중간 1건, 낮음 6건이었습니다. 검수는 다시 쓴 셋(`PROVIDER_DEFS`·`cliCandidates`·`guiEvidencePaths`)을 이상한 id와 env까지 넣은 20,160개 조합에서, `buildAgentInvocation`을 89,856개 조합에서, 출력 해석을 합성 JSONL 494,283줄에서 옛 모듈과 견줘 차이 0을 확인했고, require 순환도 없었습니다. 반영한 것: 중간 1건(다시 쓴 조립·분배를 지키는 시험이 거의 없음)에 계약 시험 `provider-modules`를 더함(목록 순서와 정의 동일성, 플랫폼별 후보 경로, 모르는 id는 빈 목록, GUI 흔적, 공급자 명령 인자는 workspace-write에서만 위험 우회 플래그). 같은 값이 두 곳에 있던 탐지 서비스의 두 시간 제한(`PROBE_TIMEOUT_MS`·`MODEL_PROBE_TIMEOUT_MS`)을 `probe-limits.js`로 모음(Codex 모델 조회의 기본 8초는 따로 둠). 정의를 설명하던 플래그 주석을 각 정의 위로 옮김. 남긴 것: 러너의 stderr 휴리스틱이 AGY 판정(`isInternalToolError`)을 세 공급자 모두에 씀(옮기기 전부터). `LOCALAPPDATA`가 비면 AGY 후보 경로가 상대 경로가 되어 작업 폴더 기준으로 찾음(옮기기 전부터 있던 버그 후보). 다음에 옮길 만한 분기: `createLineParser`의 if 사다리(공급자 파일이 파서·id 추출기를 내보내면 표 하나가 됨), `chat-argv.js`의 인자·전달 방식 분기, 탐지 서비스의 `claude` 분기, `chat-agents.js`와 `agy.js`에 겹쳐 있는 AGY 고정 모델 정규식. → AGY 후보 경로 버그는 6-3에서 고쳤고, 다음에 옮길 만한 분기는 6-4~6-7에서 처리했습니다(10절).
- 5-3에서 본 것: 진행 중 상태의 옛 Planner 카드 45개는 프롬프트에는 들어가지 않지만 작업 탭 목록에는 계속 보입니다. 완료로 바꾸거나 숨기는 정리는 데이터를 바꾸는 일이라 사용자가 정합니다. `control-output.js`가 HANDOFF 줄에서 읽는 `targetRole`(planner 등 옛 역할 별칭)은 시험만 쓰고 앱 코드는 쓰지 않습니다(다음에 지울 후보). 이모티콘 표기 제거를 아예 지우려면 팀원들의 CLI 지시 파일에 그 표기가 없는지 먼저 확인합니다. → `targetRole`은 6-9에서 지웠습니다(10절).
- 4-3·5단계 독립 검수(2026-11-22): 막을 문제는 없었고 높음 0건, 중간 2건이었습니다. 반영한 것: (1) CSP 주석과 시험 문구가 "앱 폴더의 스크립트만"이라고 실제보다 넓게 적었습니다. file: 문서에서 `'self'`는 로컬 파일 전체와 맞으므로, 실제로 막는 것(인라인 스크립트·eval·외부 주소)만 적도록 고쳤습니다. `'self'`를 앱 폴더로 좁히려면 화면을 file:// 대신 앱 전용 프로토콜로 싣는 일이 필요합니다(다음 후보). (2) 5-1 시험이 가짜 저장소만 써서, 실제 `ChatStore.runSummaryPath`나 `run-agent`의 전달이 끊겨도 통과할 수 있었습니다. 실제 저장소와 `makeRunAgent`로 `runs.jsonl`까지 가는 시험을 더했고, 전달을 지우거나 경로를 바꾼 세 경우를 잡습니다. 낮음: 4-3 뒤 낡은 주석(`account-switching.js`), "실행 1건당"을 "CLI를 띄운 실행 1건당"으로 바로잡음(시작 전에 막힌 차례는 남지 않고, 승인 뒤 다시 실행하면 한 차례가 두 줄), preload 시험이 샌드박스 허용 모듈(electron·events·timers·url)을 그대로 보게 함. 남긴 것: 승인 재시도의 두 줄을 잇는 칸이 없어 차례 단위로 셀 때 두 번 셀 수 있습니다. → 6-10에서 `retryOf` 칸으로 이었습니다(10절).
- 5-3과 4-2 보정 독립 검수(2026-11-22): 두 커밋 모두 동작을 바꾸지 않았고 높음·중간 0건이었습니다. 반영한 것(낮음): 작업 출처 정규화(모르는 값은 manual, planner는 그대로)를 지키는 시험, 탐지 시간 제한이 `probe-limits.js` 한 곳에서만 정해지는지 보는 시험, 위험 우회 플래그 시험에 `autoApprove: false` 경우, 이모티콘 제거가 성공한 새 응답에만 적용된다는 주석. 새 시험 셋은 일부러 어긴 경우(출처를 recorder로, 다른 파일에 시간 제한 상수, AGY의 autoApprove 조건 삭제)를 모두 잡습니다.

## 10. 6단계: 9절 후속 작업

- 시작: 2026-11-22. 브랜치 `codex/structure-followups`(`dd29175`에서 갈라짐). 화면 확인과 `main` 합치기를 기다리는 `codex/structure-safety-net`은 그대로 둡니다.
- 순서: 시험 보강(6-1·6-2) → 작은 버그(6-3) → 메인 프로세스 정리(6-4~6-9). 큰 화면 함수 나누기, `shell.js` 이름, 앱 전용 프로토콜로 CSP 좁히기는 사용자가 화면을 확인한 뒤에 합니다.
- 규칙은 2절과 같습니다. 정리 단위는 바꾸기 전 코드(`dd29175`를 풀어 둔 사본)와 새 코드를 같은 입력으로 돌려 결과를 견주고, 새 시험은 일부러 망가뜨린 코드에서 실패하는지 봅니다.
- 결과: **완료(2026-11-22).** 6-1~6-12와 검수 반영. `npm test` 1,490개(통과 1,481, 건너뜀 9), `npm run lint` 문제 0. push와 `main` 합치기는 하지 않았습니다.

| 번호 | 할 일 |
|---|---|
| 6-1 | `room/response-turn.js`에서 시험이 지키지 않던 경로 11개(2-6 검수)에 시험 붙이기 |
| 6-2 | 사용량 조회(`createProviderSnapshots`)의 공급자 순서·실패 문구·새로 고침 시험(4-3) |
| 6-3 | (동작 변경) Windows 환경 변수가 비었거나 상대 경로면 AGY 후보 경로가 상대 경로가 되는 버그(4-2 검수) |
| 6-4 | 출력 해석기 조립(`createLineParser`)의 공급자 분기를 공급자 파일의 설명으로 |
| 6-5 | `chat-argv.js`의 공급자 분기(첨부 전달, 질문 도구 인자와 붙이는 조건, 프롬프트 전달 방식, AGY 모델·노력 변환)를 공급자 파일로 |
| 6-6 | 탐지 서비스의 Claude 분기(로그인 확인 응답, 별칭 표시명, 모델 목록 조회 고르기와 캐시 지문)를 공급자 파일로 |
| 6-7 | `chat-agents.js`와 `agy.js`에 겹친 AGY 고정 모델 정규식을 하나로 |
| 6-8 | IPC 모듈 경계: `sessions.js`의 작업 기록 묶음, `rooms.js`의 토론 기록 차례, `run-logs.js`가 내보내는 `closingRunLogs` |
| 6-9 | 시험만 쓰는 `control-output.js`의 `targetRole` 지우기 |
| 6-10 | (선택, 기능 추가) 승인 재시도로 생긴 `runs.jsonl` 두 줄을 잇는 칸 |
| 6-11 | (기능 추가, 사용자 요청) 입력창 Ctrl+V로 캡처 그림과 탐색기에서 복사한 파일 첨부 |
| 6-12 | (기능 추가, 사용자 요청) 입력창에 붙여 넣은 긴 글을 칩으로 접어 두고 보낼 때 본문 뒤에 붙이기 |

| 번호 | 상태 | 메모 |
|---|---|---|
| 6-1 | 완료(2026-11-22) | 새 시험 파일 `test/response-turn-paths.test.js`(시험 12개, 소스는 그대로): 중지 뒤 늦은 실행 이벤트 버리기, 입력 중 표시 켜고 끄기, 프롬프트 조립 실패의 반환값과 안내(오류 코드가 있을 때와 없을 때), 성공 반환의 `messageId`, 성공 말풍선의 `deliveries`, 실패 반환의 `stopReason` 기본값과 우선순위, 실패 말풍선의 `runId`, 시작할 때 참가자 확인(빠짐·사용 불가·꺼짐), 승인 직후 중지, 지휘 모델을 정했을 때 `resolvedModel` 비우기, `promptMessages`의 `independent` 인자. 하위 작업자가 쓰고 변이 34건이 모두 실패하는 것을 확인했고, 그중 6건을 다시 걸어 같은 결과를 확인. 러너가 불리면 안 되는 시험은 잘못 불린 러너를 풀어 줘서 회귀가 생겨도 멈추지 않고 실패함 |
| 6-2 | 완료(2026-11-22) | `test/provider-usage.test.js`에 시험 4개(하위 시험 6개 포함). 가짜 계정 전환기와 주소별 가짜 서버(`global.fetch`)로: 게이지 순서는 Claude → Codex → AGY이고 설정 창용 묶음에 저장된 계정 목록이 실림, 실패 이유(Codex 조회 불가, Claude 로그인 필요·토큰 만료(401)·조회 불가(500), AGY 로그인 필요·조회 불가)는 실패한 공급자에만 붙음, 새로 고침은 Claude·AGY의 60초 캐시를 건너뛰고 Codex에는 `force`를 그대로 넘김, 조회한 이메일·플랜을 계정 전환기에 남김. 변이 12건(순서, 문구 다섯, 만료 판별, 새로 고침 셋, 플랜 둘, Codex 게이지)이 모두 시험을 실패시킴. 소스는 그대로. 검수 반영: 시험 제목을 실제로 확인하는 범위(Claude·AGY 캐시, Codex에는 `force` 전달)에 맞추고, AGY 계정 조회의 새로 고침, 조회 전후의 계정 저장 순서 전체, AGY 한도 조회 실패 뒤의 계정 저장, 로그인이 필요할 때 보이는 저장된 계정 목록을 더 확인해 살아남던 변이 5건(+AGY 계정 목록 1건)을 잡음 |
| 6-3 | 완료(2026-11-22) | (동작 변경) `providers/agy.js`의 Windows CLI 후보와 GUI 흔적 경로가 `LOCALAPPDATA`·`ProgramFiles`가 비었거나 상대 경로일 때 상대 경로(`agy\bin\agy.exe`)가 되어 앱의 작업 폴더를 기준으로 찾던 버그를 고침. 옛 거르기(`!candidate.startsWith(path.sep)`)는 빈 값을 거르지 못했고, 지금은 절대 경로(`path.win32.isAbsolute`)인 후보만 남김. 정상 환경 변수의 후보는 그대로. 부수 효과로 UNC(`\\server\share`), 드라이브 없는 루트(`\foo`), `\\?\` 경로의 `LOCALAPPDATA`도 이제 후보가 되고(옛 거르기는 Windows에서 이를 버렸음), `C:foo`처럼 드라이브만 붙은 상대 경로는 빠짐. 옛 거르기는 호스트의 `path.sep`에 기대 posix 호스트에서는 하나도 거르지 못했고, 새 거르기는 호스트와 상관없이 같음. 시험 `provider-modules`: 빈 값·상대 경로면 후보가 없고, 한쪽만 비면 다른 쪽 흔적은 그대로이고, UNC 경로는 후보로 남음. 옛 거르기로 되돌린 변이 2건(CLI 후보, GUI 흔적)을 잡음 |
| 6-4 | 완료(2026-11-22) | 공급자 파일 목록과 id로 찾기를 `providers/registry.js`(17줄)로 떼어 탐지 서비스와 출력 해석기 조립이 함께 씀. 공급자 파일마다 출력 해석기 설명 `outputParser`(실행마다 쓸 해석기를 주는 `create`, native id 추출기, 그 id를 알릴 콜백 이름)를 두고, `chat-events.js`의 `createLineParser`는 공급자 분기 없이 이 설명을 읽음(사용량 읽기는 그대로 `chat-usage.js`가 공급자 id로 고름). 확인: 바꾸기 전 코드와 공급자 id 10가지 × 콜백 조합 6가지에서 줄 32개의 이벤트·알린 id·텔레메트리·사용량이 같고, 바탕 해석기와 추출기는 글자까지 같음. `PROVIDER_DEFS`의 값과 동결 상태, 후보 경로, 탐지 모듈의 내보내기 이름도 같음. 시험 `provider-modules`: 목록 순서와 `providerModule`, 설명의 모양, 모르는 공급자는 해석기 없음, 세션 id는 Claude만 `onSessionId`로, 대화 id는 AGY만 `onConversationId`로 알림(Claude 쪽 알림은 처음 시험함). 변이 5건을 잡음. 검수 반영: 해석기를 부를 때마다 새로 만드는지 보는 시험을 더해, Claude 해석기를 실행끼리 나눠 쓰게 바꾼 변이(앞 실행이 시작한 도구를 다음 실행이 이어 받음)도 잡음 |
| 6-5 | 완료(2026-11-22) | 공급자 파일마다 명령 조립 설명 `invocation`(명령 인자 `argv`, 첨부 전달 방식 `attachmentMethod`, 질문 도구 인자 `questionToolArgs`(Claude·Codex), 프롬프트 전달 방식 `promptTransport`, AGY의 모델·노력 변환 `modelAndEffort`)을 두고, `chat-argv.js`는 `registry.js`로 설명을 찾아 공통 검사와 조립만 함(공급자 id 비교 13곳→0곳, 299→228줄). 첨부 규칙 주석과 Codex의 TOML 문자열 도우미(`tomlString`)도 공급자 파일로 옮김. 질문 도구 시간 제한(`QUESTION_TOOL_TIMEOUT_SEC`)은 Claude(실행기가 더하는 환경 변수)와 Codex(인자)가 함께 쓰므로 `chat-argv.js`에 두고 Codex 인자에 넘김. 머리 주석의 '프롬프트는 항상 stdin'을 실제(AGY는 runner가 argv 끝에 붙임)에 맞게 고침. 확인: 바꾸기 전 코드와 806,610개 입력 조합(공급자 10가지 × 권한 4 × 자동 승인 2 × 모델 8 × 노력 6 × 첨부 묶음 5 × 질문 도구 7 × 승인 폴더 3 × 작업 폴더 2와 빈 첨부 폴더·작업 폴더 경우)에서 결과가 같고, 내보내기 이름·값과 옮긴 `tomlString`은 글자까지 같음. 바뀐 분기를 기존 시험이 지키는지 변이 12건으로 확인(모두 실패). 계약 시험 `provider-modules`에 설명의 모양을 더함. 실행기(`ipc/run-agent.js`)의 Claude 질문 도구 환경 변수와 Codex 출력 파일 분기는 그대로 둠 |
| 6-6 | 완료(2026-11-22) | 공급자 파일에 탐지 설명 `detection`을 둠. Claude: 로그인 확인(`claude auth status`) 출력 읽기 `readAuthStatus`, 실행 확인 뒤 기록에 더할 별칭 표시명 `recordFields`, 화면에 보일 모델 표시명 `publicModelLabel`. AGY: 노력 변형 접기 `collapseModelOptions`, 저장된 목록을 다시 쓸지 가리는 접기 규칙 버전 `catalogVersion`. 탐지 서비스(`provider-capabilities.js`)는 이 설명을 읽음(공급자 id 비교 9곳→1곳, 655→645줄). 남긴 한 곳은 모델 목록 조회 고르기(`def.id === "agy" && agyModelProbe`)로, 시험이 공급자별 조회 함수(`codexModelProbe`·`agyModelProbe`)를 바꿔 끼우는 자리와 묶여 있어 그대로 둠(Codex 목록의 기본값 항목 만들기도 그 안에 남음). 확인: 바꾸기 전 코드와 같은 가짜 환경 2,615가지(로그인 출력 9 × 환경 변수 3 × CLI 버전 2 × 캐시 4 × 강제 새로 고침 2 × AGY 조회 함수 2 × 조회 성공·실패 3, CLI 없음·실행 실패, 이상한 기록의 공개 뷰)에서 탐지 기록, 공개 뷰(실행 확인값 3가지), 오래된 목록 재조회, 캐시 저장이 같음. 시험: `provider-capabilities`에 Claude 로그인 출력(로그아웃, API 공급자와 이름 검사, 예전 출력)과 AGY 목록 조회 실패 때 `models`가 접힌 id와 같음을, `provider-modules`에 설명의 모양을 더함. 변이 11건을 잡음 |
| 6-7 | 완료(2026-11-22) | AGY에서 노력을 받지 않는 모델 계열 정규식(`/^(claude-\|gpt-oss-)/i`)을 `agy.js`의 `NO_EFFORT_FLAG_MODEL` 하나로 두고, 고정 변형 모델 판별 `isFixedAgyModel(model, option)`을 설명 주석과 함께 `chat-agents.js`에서 `agy.js`로 옮김. `chat-agents.js`는 AGY 기록일 때만 이 판별을 씀. 확인: 바꾸기 전 코드와 기록 4가지 × 모델 20가지 × 노력 7가지(560조합)에서 참가자의 노력(`resolvedEffort`), 참가자 만들기(`roomAgentFromCapability`), AGY `--effort` 값(`agyEffortForModel`)이 같음. 시험 `chat-agents`에 'AGY가 아닌 공급자는 이름이 claude-·gpt-oss-로 시작해도 고른 노력을 지우지 않는다'를 더함(전부터 이 경로를 지키는 시험이 없었음). 변이 3건을 잡음 |
| 6-8 | 완료(2026-11-22) | IPC 모듈 경계 정리. `run-logs.js`는 바뀌는 집합 `closingRunLogs`를 내보내지 않고 `waitForClosingRunLogs()`만 내놓음(세션 삭제가 씀). 작업 기록 묶음 `workflowForProject`는 `sessions.js`에서 `workflow-context.js`(작업 기록의 화면용 묶음과 프롬프트용 글)로, 폴더 고르기 대화 상자 `chooseWorkspace`는 새 파일 `workspace-picker.js`(27줄)로, 토론 기록 차례(`recordDiscussion`·`setPendingDiscussionRecord`)는 `rooms.js`에서 기록 담당 요약 저장이 있는 `project-memory.js`로 옮김. 옮긴 함수 넷은 `ctx.` 접두어와 들여쓰기를 빼면 글자까지 같고(둘은 그대로도 같음), 옛 파일에 남은 함수는 `ctx.`를 붙인 호출 두 곳만 다름. `sessions.js` 182→149줄, `rooms.js` 355→291줄. 시험 주석의 옛 위치 두 곳을 고침. 바뀐 연결을 기존 시험이 지키는지 변이 7건으로 확인해 6건을 잡음. 놓친 1건은 작업 기록 저장소 초기화가 예외를 던질 때만 닿는 기본 묶음의 `readOnly` 표시로, 옮기기 전부터 시험이 없고 손상된 파일로는 재현되지 않음(저장소가 읽기 전용으로 열림) |
| 6-9 | 완료(2026-11-22) | `control-output.js`의 HANDOFF 결과에서 시험만 쓰던 `targetRole` 칸과, 그것만 쓰던 `HANDOFF_TARGETS`·마지막 대상 계산을 지움. 앱은 HANDOFF 줄을 'ASK_USER가 아니니 산문으로 남긴다'를 가리는 데만 쓰고 결과 칸은 읽지 않음. 별칭 표(`HANDOFF_TARGET_ALIASES`)는 같은 대상을 다른 별칭으로 적은 줄을 한 대상으로 보는 데(ambiguous 판정) 계속 씀. 확인: 바꾸기 전 코드와 제어 줄 조합 22,736개에서 `parseControlOutput`(targetRole 칸 제외)과 `stripControlOutput` 결과가 같음. 시험 `control-output`: targetRole 확인을 지우고, 별칭 시험을 '같은 대상의 다른 별칭은 한 대상으로 본다'로 바꿈(별칭 정규화를 끄거나 별칭 하나를 빼는 변이를 잡음). 같은 성격의 `purpose`·`reason` 칸도 앱이 읽지 않지만 이번 범위 밖이라 둠 |
| 6-10 | 완료(2026-11-22) | (기능 추가) 실행 요약 `runs.jsonl`의 줄마다 `retryOf` 칸을 둠: 승인 뒤 다시 실행한 실행이면 승인을 요청한 앞 실행의 runId, 아니면 null(`schemaVersion`은 1 그대로, 칸만 더함). 방은 승인 재시도 요청에만 `retryOf`를 싣고(보통 실행의 요청 모양은 그대로), 실행기(`run-agent.js`)와 지표 저장(`run-logs.js`)이 요약 줄까지 넘김. 이제 한 차례가 남긴 두 줄을 이어 차례 단위로 셀 수 있음(5-1 검수에서 남긴 것). README 저장 위치 표에 적음. 시험: 승인 재시도 요청이 앞 실행의 runId를 싣고 보통 요청에는 그 칸이 없음(`response-turn-paths`), 실제 저장소의 `runs.jsonl`까지 가는 연결과 기존 줄 모양의 `retryOf: null`(`chat-ipc-run-metrics`). 변이 5건을 잡음. 검수 반영: `retryOf`를 `runId`와 같은 128자에서 자르고 값 정리(문자열이 아니거나 빈 값이면 null) 시험을 더함. 칸은 줄의 `runId` 바로 뒤에 있고, 이 칸이 생기기 전에 쌓인 옛 줄에는 칸 자체가 없으므로 읽는 쪽은 없으면 null로 봄 |
| 6-11 | 완료(2026-11-22) | (기능 추가, 사용자 요청) 입력창에서 Ctrl+V로 첨부하기. 전에는 첨부 버튼과 끌어다 놓기뿐이라 클립보드의 캡처 그림을 받을 길이 없었음(이번 정리로 깨진 것이 아니라 처음부터 없던 기능). 붙여 넣은 것에 파일이나 그림이 있고 글자가 없으면 첨부함: 경로가 있는 파일(탐색기에서 복사)은 끌어다 놓기와 같은 길로, 경로가 없는 그림(캡처)은 내용을 새 채널 `chat:attachments:add-pasted`로 보내 임시 폴더에 `캡처-날짜-시각.png`로 쓴 뒤 파일 첨부와 같은 검사(크기 20MiB, 실행 파일, 한 번에 10개, 방 200MiB)와 사본 저장을 거치고 임시 폴더는 지움. 글자가 함께 오면(엑셀·워드에서 복사하면 그림도 함께 실린다) 글자 붙여넣기로 둠. 읽기 전용 저장소에서는 다른 첨부처럼 막힘. 시험: 새 `paste-attachments`(화면 쪽: 글자 붙여넣기를 막는 조건, 경로·내용 나누기, 실패 알림, 대화를 옮겼을 때), `regress-attachments`(이름, 그림 판정, 사본 내용, 임시 폴더 정리, 거절 다섯 가지), `regress-stores-b5`(읽기 전용). 변이 10건을 잡음. 실제 Electron 창(샌드박스 preload)에 붙여넣기 이벤트를 보내 그림만이면 첨부되고 글자와 함께면 글자 붙여넣기로 남는 것, 같은 내용의 사본, 콘솔 오류·CSP 위반 없음을 확인. 탐색기에서 복사한 파일은 시험(가짜 경로)으로만 확인했고 실제 클립보드로는 확인하지 않음 |
| 6-12 | 완료(2026-11-22) | (기능 추가, 사용자 요청) 1,000자 이상이거나 20줄 이상인 글을 붙여 넣으면 입력창에 풀지 않고 입력창 위에 `붙여넣은 글 N · 글자 수 · "첫 줄 앞부분"` 칩으로 접어 두고, 쓰던 본문은 건드리지 않음. 칩의 글 부분을 누르면 입력창의 캐럿 자리에 펼치고(고른 글자는 지우지 않음), ×는 칩만 뺌. 보낼 때는 본문 뒤에 칩을 붙인 차례대로 `[붙여넣은 글 N]` 머리와 함께 이어 보내므로 대화 기록과 말풍선에는 전체 글이 남고 AI도 전체 글을 받음(Antigravity는 전부터 있던 명령줄 한도 24K자를 넘으면 대화 가운데가 줄어듦. 말풍선에서 접는 것은 `renderMessage`를 나눌 때). 본문 없이 칩만 보낼 수 있음. 칩은 방마다 따로 두고(입력 초안처럼 화면에만 있어 창을 새로 열면 사라짐), 보내면 쓴 글처럼 바로 비워 다시 눌러도 두 번 가지 않으며, 전송이 실패하면 보낸 방으로 돌아가 그사이 접은 글 앞에 섬. 지운 방의 칩은 버림. 짧은 글과 파일·그림 붙여넣기는 전과 같고, 글자와 그림이 함께 오면(엑셀·워드에서 복사) 글자 규칙을 따름. 붙여넣기 처리 본문을 `composer.js`의 `onComposerPaste`로 옮겨 `chat.js`는 1,074→1,071줄. 시험: 새 `composer-paste-fold` 6개(기준값, 첨부와 함께 올 때, 보낼 글 모양과 두 번 누르기, 실패·방 나누기·방 지우기, 펼치기·×, 방이 바뀐 뒤 남은 칩), `paste-attachments`·`room-isolation-ui`는 옮긴 함수와 새 상태를 싣게만 고침. 변이 21건을 잡음. 실제 Electron 창(샌드박스 preload)에서 짧은 글은 그대로 붙고 긴 글은 칩으로 접히는 것, ×와 펼치기, 보낸 글이 대화 기록에 `본문 + [붙여넣은 글 1] + 원문`으로 남는 것, 콘솔 오류·CSP 위반 없음을 확인 |

- 6-1~6-4 독립 검수(2026-11-22): 막을 문제는 없었고 높음 0건, 중간 1건, 낮음 5건이었습니다. 반영한 것: (중간) 6-4 기록이 '잡지 못한다'고 적은 변이를 잡는 시험(해석기를 부를 때마다 새로 만드는지), (낮음) 6-3 기록에 바뀐 경우를 더 적고 UNC 경로 시험을 더함, 6-2 시험 제목을 실제 범위에 맞추고 살아남던 변이를 잡는 확인을 더함. 고치지 않은 것: 같은 결함이 `account-switching.js`의 `resolveAntigravityExecutable`(Windows 분기)에도 있지만, 계정 전환 코드는 7절에서 범위 밖으로 정했습니다(고친다면 `guiEvidencePaths("agy", …)`를 쓰게 하고 동작 변경으로 표시합니다). `home`이 빈 값이면 Claude·AGY의 posix 후보도 상대 경로가 되지만 `os.homedir()`가 비는 일은 드뭅니다. 6-1 커밋 메시지의 시험 수(1,468개)는 6-1~6-3을 함께 둔 작업 트리에서 센 값입니다. push 전이라도 메시지를 고치려면 이력을 다시 써야 해서 그대로 두었습니다. 검수에서 앱은 native id 콜백(`onSessionId`·`onConversationId`)을 넘기지 않아, 이 연결은 지금 시험에서만 쓰인다는 것도 확인했습니다.
- 6-5·6-6과 앞 검수 반영의 독립 검수(2026-11-22): 막을 문제는 없었고 높음·중간 0건, 낮음 5건이었습니다. 검수는 옛 코드와 `buildAgentInvocation` 약 180만 건, 탐지 서비스 가짜 환경 약 8,000가지를 견줘 정상 입력에서 차이가 없음을 확인했습니다. 반영한 것: 만든 명령 인자의 안전 검사(`assertSafeArgv`)를 지키는 시험(전부터 없던 확인), Claude 로그인 출력에 `loggedIn` 칸이 없으면 로그아웃으로 보지 않는다는 확인, 새 시험이 끼어들어 엉뚱한 시험 위로 간 주석 되돌림, '도달할 수 없다'던 주석을 실제(정책은 id 앞뒤 공백을 지우고 보므로 공백 낀 id는 설명이 없는 분기에 닿음. 결과는 바꾸기 전과 같음)에 맞게 고침, 질문 도구를 붙일 수 있는 공급자 판단(`user-question-run.js`의 `questionToolSupport`)도 공급자 파일의 질문 도구 인자 유무를 보게 해 두 곳을 하나로 맞춤(433가지 입력에서 결과가 같음). 남긴 것(다섯째 항목의 일부): Codex 질문 도구 인자 함수는 시간 제한 인자를 빼고 부르면 `tool_timeout_sec=undefined`가 들어가지만, 부르는 곳이 `chat-argv.js` 한 곳이라 그대로 둠.
- 6-7~6-10과 두 번째 검수 반영의 독립 검수(2026-11-22): 막을 문제는 없었고 높음·중간 0건, 낮음 3건이었습니다. 검수는 6-7을 47,179개 입력, 6-9를 무작위 제어 줄 20,000개, 질문 도구 지원 판단을 765개 조합에서 옛 코드와 견줘 차이가 없음을 확인했고, 6-8의 조립 순서와 세션 삭제·다시 연 방의 토론 기록 재시도·설정 창의 폴더 고르기 연결, 6-10의 `retryOf`가 승인 재시도에만 실리는 것을 확인했습니다. 반영한 것: `retryOf`를 `runId`와 같은 128자에서 자르고 값 정리 시험을 더함, 새 칸의 자리와 옛 줄 처리(칸이 없으면 null)를 6-10 행에 적음, 9절에서 6단계가 처리한 항목마다 처리한 단위를 이어 적음.
