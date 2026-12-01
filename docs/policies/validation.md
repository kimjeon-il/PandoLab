# 핵심 동작 검증

검사 등록은 [application-checks.json](../../scripts/contracts/application-checks.json), 실행은 [run-application-checks.mjs](../../scripts/run-application-checks.mjs)이 소유한다. Node는 현재 구현을 직접 호출해 자료·프로젝트·Worker·원본 보존을 검증하고, Playwright는 실제 Viewer 사용자 흐름을 검증한다. 치명적인 JavaScript 오류는 lint가 맡는다. 같은 결함을 unit·native·WASM·browser에서 반복 검사하지 않는다.

공통 Node 검사에는 자료와 무관한 합성 fixture 기반 회귀 검사를 등록한다. 국가·시기별 원본 증빙, GIS 승인 조건 및 개별 라이브러리 편집 검사는 별도 `gis` 그룹으로 등록하며 기본 실행 대상에는 포함하지 않는다. 관련 파일만 `node scripts/run-application-checks.mjs --group=gis --file=tests/unit/data/registered-original-proof.test.mjs`처럼 선택한다. 같은 원본 증빙 누락이나 디스패처 경로는 공통 fixture·시나리오로 통합하되 국가별 경계·날짜·원본 해시·승인 규칙은 보존한다.

새 검사는 Viewer 실사용 또는 자료 준비·게시·파일 보존의 어떤 중대한 결함을 막는지 설명할 수 있을 때만 추가한다. 함수명·파일 배치·소스 문자열·사소한 외형을 고정하지 않는다. 독립 fixture와 확정 요구사항에서 기대값을 정하며 현재 함수의 출력을 정답으로 복제하지 않는다. 검사 수는 통과 조건이 아니다. 기능을 삭제하면 전용 검사·fixture·helper·등록도 함께 제거한다.

변경에 필요한 최소 검사만 실행한다. `--group`은 필수이며, `--file`을 반복 지정해 선택한 그룹의 검사 파일 또는 lint 대상 JS 파일만 실행한다. Node·GIS·브라우저는 `--test-name-pattern`으로 시나리오를 한정할 수 있고, `--plan`은 실행 없이 선택 범위를 출력한다. CI 검사는 단일 수동 [Viewer core checks](../../.github/workflows/application-architecture.yml)에서 파일 또는 브라우저 시나리오를 지정한다. 그룹 전체 실행은 실행기 자체가 `--allow-whole-group`(API: `allowWholeGroup: true`) 없이는 거부한다. 원격 CI의 `whole_group` 입력이 참일 때만 이 인수를 전달하며, 기본값은 거짓이다. Node·GIS는 시나리오 이름만으로 모든 파일을 불러오지 않도록 파일을 지정해야 한다. 등록된 파일 전부를 무필터로 지정하거나 브라우저 파일만 지정하는 것도 전체 검사로 처리한다. 범위 누락·빈 패턴은 전체 검사로 대체하지 않는다. 승인 없는 이름 필터는 일반 제목 문자열(정규식 문자는 이스케이프)만 허용하며, 광범위 정규식은 승인 인수가 있어야 한다. 브라우저는 실행 전 실제 선택 목록을 확인하여 0건 또는 전체 시나리오 선택을 거부한다. Node·GIS는 파일 자체의 통과 집계가 아니라 실제 시나리오의 통과를 확인하고, 전부 미선택·건너뜀인 검사도 실패 처리한다. Playwright의 스크린샷·trace는 실패한 실행만 보존한다. pnpm 검사 별칭에도 승인 인수를 자동 추가하지 않는다. 예: `pnpm test:node --file=tests/unit/data/globe-picking.test.mjs`, `pnpm test:browser --test-name-pattern="coastal fill"`. 전체 그룹 실행은 사용자가 명시 승인한 경우에만 `--allow-whole-group`을 사용한다. 일반 push·자료 변경·WASM 게시에는 별도 회귀 검사를 자동 연결하지 않는다. WASM 생성 워크플로는 생성·소스/ABI/해시 정합·안전한 게시만 담당하며, 실행 검사는 이미 생성된 일치 산출물을 소비한다. 브라우저를 선택했을 때만 라이브러리 자료와 Chromium을 준비한다. 전체 검증은 사용자가 해당 범위를 명시했을 때만 실행한다. 실패·차단·미실행을 성공으로 처리하지 않는다. 필요한 WASM은 source·ABI·컴파일러·파일 해시가 맞는 CI 산출물 하나를 사용하며 로컬 도구를 설치하지 않는다. 성능 검사는 실제 Viewer의 캔버스와 프레임 승인에 연결해 측정한다. 일반 지도 데이터의 동일 확대 배율·카메라에서 실제 WebGL 제출량과 조작 성능을 비교하며, 가상의 대량 배수 증폭을 전제로 긴급 표시·예산·집계 경로를 추가하거나 이를 위한 스트레스 검사를 기본 검사에 등록하지 않는다. 작은 합성 fixture는 정확한 동작·형상 보존 검증에만 사용한다.

실제 생성·저장·게시 경로는 원문 해시·자료 revision·writer 잠금·중간 실패 원자성·원격 경합 거부를 유지한다. Pages는 [게시 전 식별값 검증](../../tools/checks/verify-pages-identity.mjs)과 [게시 후 실제 바이트 검증](../../tools/checks/verify-pages-deployment.mjs)을 수행한다. 자료 고유의 검증은 변경한 입력과 필요한 의존성만 다룬다. 별도 라이브러리의 도구 검사를 이 저장소의 검사 목록으로 복제하지 않는다.

성능 비교는 동일한 데이터 핀·WASM·브라우저·카메라 경로·화면 크기와 실제 DPR에서 순차 측정한다. 첫 표시와 날짜 전환, 조작 프레임 간격을 각각 측정한다. 캐시 상태와 네트워크 지연·속도를 기록한다. 한 번의 실행은 해당 조건의 관측값이며, 성능 개선 판정에는 반복 측정과 분포를 사용한다. 기기와 에뮬레이션의 결과를 기록한다.

## 명시적으로 선택하는 성능·안정성 진단

실제 GPU 조작 성능은 물리 GPU가 연결된 기존 소스 작업공간에서 `pnpm verify:hardware`로 선택 실행한다. `pnpm verify:hardware spatial`은 실제 형상 제출량을 독립 측정한다. 자동 의존성 설치·worktree 생성·자료 pin 변경은 하지 않는다. WebGL2 unmasked renderer와 Chromium CDP의 GPU 상태를 함께 확인하고 소프트웨어·미확인 GPU는 실제 GPU 결과로 인정하지 않는다. 드래그, 미방문 영역 이동, LOD 전환마다 120개 고정 입력과 실제 제출 카메라·프레임 간격을 측정한다. 입력 간섭 또는 횟수 불일치는 실패로 기록하고 원시 결과를 보존한다. WebGL 제출은 GPU 완료 또는 디스플레이 scanout이 아니다.

서로 다른 커밋은 단일 작업공간에서 순차 측정한다. 기존 완료 JSON을 검사 출력 디렉터리 밖에 보존하고 다음 실행에서 `PANDOLAB_BENCHMARK_REFERENCE`로 지정하면 동일 data pin, 실제 WASM/JS·manifest·lock 해시, GPU·브라우저·카메라·DPR·입력 조건을 확인한 후 비교한다. 조건이 다르면 비교를 거부하며 과거 핀으로 되돌리지 않는다. 기본 실행은 현재판 단독 반복 측정이다. 기존 수동 CI에서 성능 시나리오 제목을 명시적으로 선택할 경우 확인된 소프트웨어 렌더러의 진단만 실행하며, 실제 GPU 결과와 섞어 비교하지 않는다. 순차 측정은 실행 순서에 따른 환경 변화 가능성이 있으므로 결과 분포와 반복 관측을 함께 해석한다. `PANDOLAB_NAVIGATION_SCENARIO`는 pan, cold-pan, lod-zoom 중 하나를 선택할 수 있다.

장시간 안정성은 기존 수동 Viewer core checks의 browser 그룹에서 `Viewer long-duration stability` 제목을 지정한 경우에만 100회 실제 시점 전환과 30분 지도 이동·시점 변경을 실행한다. 평상시 검사 및 배포에는 연결하지 않는다. 실제 승인 프레임, 오류, 동일 시점·카메라로 복귀한 heap 추세, DOM 및 렌더 자원 상태를 기록하며 중간 실패는 불완전 결과로 표시한다. JS heap만으로 GPU 메모리 누수나 장기 안전성을 단정하지 않는다.

## 코드 참조 감사

`pnpm audit:references`는 현행 Embind 선언에서 이름을 수집하고 JS AST, Worker·모듈 경로, C++ 원문 토큰의 참조를 분류한다. `--symbol=Identifier`를 반복 지정해 선택 이름만 조사하고, `--wasm`은 이미 검증된 현행 WASM의 실제 공개 속성도 확인한다. 출력은 `test-results/reference-audit/`의 진단 자료이며 소스 수정·삭제를 하지 않는다. 미참조 후보는 동적 호출·외부 소비자·네이티브 선언 및 실제 링크 결과를 검토하기 전에는 미사용 확정으로 취급하지 않는다. 파싱 오류나 WASM 불일치는 불완전 검사로 기록한다.

C++ AST와 정적 아카이브 심볼이 필요한 경우 기존 수동 Viewer core checks에서 `native-audit` 그룹과 명시적인 `audit_symbols` 이름들을 선택한다. 기존 CI의 core preset과 clang을 사용하며 로컬 컴파일러를 설치하거나 일반 push/배포에 검사 작업을 추가하지 않는다. 이는 선택한 이름의 읽기 전용 진단이며 전체 회귀 검사 승인을 대체하지 않는다.
