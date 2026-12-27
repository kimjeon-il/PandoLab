# 프로젝트·자료 정책

## 프로젝트와 외부 자료

- Pando는 Viewer·공통 제품 계산·런타임 빌드/저장 지원·계약·fixture·앱 검사를 소유한다. 외부 `kimjeon-il/PandoLab-Data`는 라이브러리 객체·원본 GIS·런타임 지도·보고서와 비Viewer 작성/관리 도구 및 해당 집중 검사를 소유한다. 자료 전용 worktree는 storage-only다.
- 프로젝트는 역사 객체·지명·수계·타임라인·표시 기록의 문서 경계다. 불변 원자료 및 검증된 형상은 재사용하고 프로젝트별 선택·보기 상태·세대는 격리한다. 외부 자료는 명시적인 ID·리비전·해시 참조 또는 검증된 스냅샷으로 수용한다.
- `config/library-data.json`은 브랜치별 자료 커밋을 고정한다. `node tools/data/library-data.mjs`는 고정 캐시·마운트를 준비하며 마운트 자료를 앱 Git에 넣지 않는다. 도구 코드 핀과 자료 핀, 보고서 revision은 독립적이다. 브랜치의 자료/WASM 짝을 검토 없이 다른 브랜치 핀으로 바꾸지 않는다. 보고서 원본·판본·발행과 공개 배포는 AGENTS.md의 별도 소유권·완료 규칙을 따른다.

기본 프로젝트의 `lakes` 자원 키는 호수 표시 자료가 수록된 수계 매니페스트를 가리킨다. 수록된 객체 유형은 고정 판본의 자료에서 확인한다. 지도에 표시할 수역과 호수는 [지도 표시 정책](map-rendering.md)을 따른다.

## 문서·세션·원본 조회

- `src/document/project-state.js`의 `PROJECT_STATE_FIELDS`가 문서·표현·세션 필드의 정본이다. `projectSetup`은 `initialMonth`, nullable `timelineRange`·`initialMapBounds`, `sourceMode: builtin | empty`를 소유한다. 커서는 유효한 비영년 월이며 선택 범위 안에 있어야 한다. 초기 bounds는 카메라에만 영향을 주며 형상 archive를 자르지 않는다.
- `territorialEntities`, `timelineRecords`, `geometries`, 작성 `labels`·`hydroFeatures`, 분포 자료·출처와 작성 스타일은 프로젝트 콘텐츠다. `timelineCursor`, `projection`, `view`, `layerVisibility`, `itemVisibility`, `physicalSettings`는 세션 상태다. 문서별 보기 상태는 `documentId`로 격리하고 늦은 복구 응답이 다른 문서/세대를 바꾸지 못하게 한다.
- 기본 세계지도는 검증된 국가별 원본의 정체성·전체 유효기간 기록·참조 형상을 하나의 프로젝트로 수용한다. 최초 표시 월 때문에 이력을 잘라내거나 무기한으로 바꾸지 않는다. 진입 시 수용한 뒤 날짜 이동은 같은 문서와 본문을 유지하며 Core의 커서·`resolveWorld`를 사용한다. 월마다 문서나 국가 요청을 다시 만들지 않으며 화면 게시 실패는 이전 커서로 복원한다.
- [공통 자원 색인](../../src/document/project-resource-index.js)은 승인된 지명과 수계의 원자료 대체 참조를 읽기 전용으로 연결한다. 원본·타일·명칭 이력을 삭제하지 않으며 동일 불변 입력의 색인을 재사용한다. 날짜마다 현재 유효 집합을 조회하고 실제 변경만 표시 자원에 반영한다. 기본 지명·수계 전체를 프로젝트 JSON에 복제하거나 사전 로딩·재해시하지 않는다.

## 프로젝트 파일과 복원

- 현행 프로젝트 형식 버전은 [버전 계약](../../src/runtime/version-contract.js)이 소유한다. 정본 JSON과 C++ 문서는 documentId, 전체 타임라인·형상 참조와 객체·출처를 소유하며 공간표는 표시·교환 파생물이다. 현행 저장 필드는 버전 계약 및 Core의 정본을 따르고 구형 개발 스키마를 지원하지 않는다. 외부 도구의 GPKG 저장·복원 계약은 해당 도구에서 유지한다.
- 기존 프로젝트의 출처 ID·형상 버전·라이브러리 원본 참조를 보존하며 최신 카탈로그로 묵시적 재연결·ID 재발급을 하지 않는다. 원본 복원은 현재 달이나 미고정 자료 판본에 의존하지 않는다.
- 로딩 검증은 분리된 후보에서 완료한 뒤 활성 프로젝트를 교체한다. 실패한 파일·Worker 응답·참조·기간·형상은 기존 표시 문서와 선택을 변경하지 않는다. Viewer IndexedDB는 문서별 보기 상태를 소유한다. 외부 자료 작성 및 파일 저장은 해당 소유자의 현재 계약을 따른다.

## 통합 영토 정본

- 한 PC의 편집 도구는 라이브러리의 `.pando-store/world-face-edits.sqlite`를 공유한다. 영토 조각과 경계선은 각각 독립된 영구 번호로 참조한다. 원격에서 범위를 예약한 뒤 로컬 트랜잭션에서 발급하고, 같은 작업을 재시도하면 앞서 발급한 번호를 반환한다. 폐기·취소된 번호는 재사용하지 않는다. 빈 DB에서 다시 시작할 때는 과거 예약 상한을 건너뛴다.
- 좌표 보정과 소유권 변경은 기존 번호를 유지한다. 분할·병합은 새 번호와 부모·자식·적용일·작업 식별자를 함께 저장한다. 경계선의 일부를 고를 때는 방향과 원래 좌표 구간을 확인한다. 배열 순번과 GPU 슬롯은 실행 중에만 쓰고 해시는 무결성 확인에 사용한다. 여러 구간이 일치하면 해당 건만 보류한다.
- 확정한 변경분은 부모 판본과 연결해 게시한다. 복원할 때는 기준 판본에서 자식 순으로 블록과 작업을 확인하고, 무관한 판본의 설치 순서로 버전을 정하지 않는다. 별도 원격 검증 채널은 자체 번호 원장과 포인터를 사용하며 운영 자료와 Viewer 핀을 변경하지 않는다.

- 영토 정본은 저장을 마치면 그대로 검수·표시·게시할 수 있어야 한다. 검수기, 외부 편집기, 일괄 수정 도구와 표준 저장기는 같은 저장 계약을 따른다. 하나의 판본은 여러 불변 블록으로 나눌 수 있다. 별도 형식의 렌더링 원본이나 독립적으로 갱신하는 배포판을 두지 않는다.
- 공유 WGS 84 꼭짓점과 경계선은 한 번 저장한다. 조각은 방향이 있는 공유선과 링으로 구성한다. 조각별 채움과 공유선 그리기에 필요한 인덱스·공간 정보는 같은 좌표를 참조한다. 공간 검색, 피킹, 인접 관계, 변경 의존 관계, 검수 범위와 국명 배치에 필요한 색인·기준점도 정본에 포함한다. 특정 GPU의 버퍼 주소나 텍스처 크기를 저장 형식에 고정하지 않는다.
- 조각 소유권과 주체 간 상하관계는 기간별로 독립 관리한다. 직할지, 떨어진 속령, 소속 변경을 위해 완성 폴리곤을 복제하지 않는다. 소유권만 달라지면 해당 기간의 귀속·가시 경계·표시 범위·라벨 의존성만 갱신하고 좌표와 채움 인덱스를 재사용한다.
- 경계 편집은 해당 선을 공유하는 모든 적용 기간에 반영한다. 기간을 명시하면 해당 구간에서만 참조를 분기한다. 저장기는 역색인으로 양쪽 조각과 실제 의존 범위를 구하고, 바뀐 렌더링 정보와 색인을 저장 과정에서 함께 갱신한다. 변경되지 않은 블록은 해시와 바이트를 유지한다.
- 같은 기준 판본과 입력 해시에서 변경 블록·참조·기간·무결성을 검증한 뒤 매니페스트를 원자적으로 확정한다. 동시 편집으로 의존 입력이 달라졌으면 충돌 범위를 다시 검토한다. 실패하면 기존 판본과 미저장 작업을 보존한다. 누락된 렌더링 정보를 배포나 첫 접속 때 재생성해 보충하지 않는다.

- 영토 편집과 게시에는 내장 세계지도 카탈로그 `assets/data/territories/index.json` 한 개를 쓴다. 검수기와 자료 저장기는 `tools/data/territory-catalog.mjs`에서 읽는다. 경계와 국가 기록을 갱신할 때 관측 목록을 유지하고, 관측을 갱신할 때는 같은 색인에서 날짜별 귀속과 경계를 유지한다.`에서 날짜별 영토 조각과 출처를 연결한다. 원자료 관측 목록은 같은 색인의 `sourceCatalog`에 두고 `observations/`에서 읽는다. 귀속·경계 편집과 관측 편집은 서로의 기록을 보존한다. `worldFacesSha256`은 공유 영토 조각 매니페스트, `sourceIdentities[].originals`는 실제 원본 파일을 가리킨다. 별도 국가 파일이 없는 역사 주체는 저장된 이력의 식별자를 사용한다. 원본에서 만든 조사용 색인과 압축 파일에 표시용 기간이나 경계를 덮어쓰지 않는다. 출처의 관측 기간과 검수된 영토 귀속 기간은 서로 다를 수 있다. 영토를 저장하면 해당 원본 연결과 조각 매니페스트를 같은 판본에서 검증하고, 변경된 파일만 게시한다.

## 국가 원자료·파생 자산

다음 규칙은 원자료·관측 기록과 전환 중 남은 소비자의 무결성을 보호한다. 현재 영토의 좌표·귀속·렌더링 정보는 지정한 자료 판본의 통합 영토 정본에서 읽는다. 국가별 자료나 파생 색인으로 이를 덮어쓰지 않는다.
- 기존 중복 파생본 제거는 손실 없는 복원과 소비자 전환이 입증된 범위로 제한한다. 원자료와 편집 증빙은 기존 소유자가 보존한다.

- `assets/data/territorial-entities/source/countries/`의 객체별 원본은 메타데이터·존속기간·날짜별 `geometryVersions`를 소유한다. lineage는 명시적 참조·관계만 가지며 좌표를 복제하지 않는다. `metadata.representativeGeometryVersionId`는 무일자 대표 선택일 뿐 과거 자료 공백의 fallback이 아니다. `lifetime`은 단일 기간 객체 또는 서로 중첩되지 않는 날짜순 기간 객체 배열을 허용하며, 재성립 사이 공백에는 국가를 표시하지 않는다. 미상 기간은 null로 보존하며 역사 정확성을 뜻하지 않는다.
- `source/views/world.json`은 공통 관측일 없는 명시적 entity/version 표시 선택이다. `source/snapshots/`의 실제 날짜 선택과 구별한다. donor 형상이 다르면 먼저 정본 선택 버전에 출처·검토와 함께 수용해야 한다.
- sourceIndex를 사용하는 reader/생성기는 소비 원본마다 정확히 한 행과 저장 chunk SHA·해독 객체·메타데이터·bbox를 확인한다. 주입한 `entities`/`readSource`도 같은 검증 책임을 가진다. 국가별 날짜 기록·원본 binding·coverage는 각각의 현행 payload 계약을 따르며 별도 datePrecision·device-current mode를 만들지 않는다. 경로의 v1/v2 이름을 payload schema로 추정하지 않는다.
- 현재 내장지도 index의 저장 layout은 `src/data/builtin-country-files.js`가 검증하는 `descriptor-geometries-v1`이다. 좌표 없는 국가 descriptor의 geometryRefs와 별도 geometryAssets를 연결하고 불변 readIndex로 날짜를 조회한다. 이전 country-files/합본 packed 형식의 compatibility reader를 만들지 않는다. 국가 gzip의 물리 파일은 최대 512KiB이며 큰 국가는 국가 소유 parts로 나눈다. 각 part와 재조립한 전체 gzip의 해시·길이·encoding, 해독 형상 content hash를 검증한다. 전체 국가 합본 전송이나 저장된 세계 프로젝트를 요구하지 않는다. 불변 archive payload와 chunk 원본·과거 판본은 보존하고 현재 런타임 참조 여부와 구별한다.
- 읽기 전용 Viewer의 Core는 검증된 불변 형상 참조·타입·해시·길이와 전체 시간축만 먼저 수용한다. 렌더링 참조는 공유 좌표에 연결하며 날짜 전환은 좌표 전체를 요구하지 않는다. 객체 이동 등 실제 좌표 소비자가 요청한 형상만 Core 검증·캐시에 수용한다. 만료 요청은 게시하지 않으며 JS 원문 캐시는 16 MiB, Core 좌표 캐시의 기본 목표는 64 MiB다. 개별 형상과 사용 중인 요청의 임시 메모리는 별개다. 영토 저장 검증은 변경 조각과 실제 의존 범위로 한정한다. 시작용 묶음은 전체 형상을 실제로 요구하는 소비자만 사용한다.
- 정본 저장기는 바뀌지 않은 파일의 경로·해시·encoding·저장/해독 길이를 그대로 재사용한다. 런타임 로더는 최대 여섯 개 읽기와 동일 자산의 in-flight 요청을 공유한다. 만료된 조회가 다른 소비자의 읽기를 취소하거나 오래된 장면을 게시해서는 안 된다. 좌표가 필요한 요청에 필요한 정본 형상만 읽으며 별도 국가 문서/세계 모델을 재구성하지 않는다.
- 영토 외 자료의 선택 생성은 기존 원본/chunk와 `config/generated-artifacts.json` 의존 그래프를 사용하고 무관한 출력은 재사용한다. 연결된 부모·형상 겹침·표시 대체 입력 범위와 실제 검증 대상 ID를 구분한다. 연결 범위에 미선택 WIP가 있으면 중단한다. 이름 전용 생성은 비명칭 변경을 거부하고 형상·기간·관계·coverage를 유지한다. 국가/월 및 연결 부모에 필요한 범위만 생성하고 비대상 출력 receipt를 유지한다. 생성만으로 런타임 자료 pin을 전진시키지 않는다.
- 기본 관계·영토 합성 예외의 데이터 소유자는 외부 `assets/data/builtin-world/display-policy-v1.json`이다. 생성기는 검증 후 적용하고 출처·적용된 표시 정보를 프로젝트 metadata에 보존한다. 표시 정책은 법적 주권 판정이 아니며 기존 프로젝트나 원자료 좌표를 재분류하지 않는다. 날짜별 명시적 부모 규칙은 근거와 bounded interval을 요구하고 자기 참조·중첩·순환·누락을 거부한다. lineage 승계로 행정 부모를 추론하지 않는다.

## 허용되는 원자료 수정과 활성화

- 현대 원본 채택은 기존 `tools/gis/historical-display-review.mjs`의 source-only 검토 경계로만 한다. 미일자 단일 현대 버전 또는 두 대표 선택기가 이미 가리키는 선택된 dated open-ended current proxy 한 버전만 허용한다. 열린 끝점만으로 현대 자료 자격을 추정하지 않는다. 다른 버전·순서·기간·명칭·존속·부모·기존 불확실성과 출처를 유지한다.
- 공식 World Polygons 99.5%를 표시 형상으로 채택할 때는 원본을 보존하고 확인된 Viewer 형상 구간에만 적용한다. 보관된 출처 바이트, 원본 피처 식별자 및 교체 전후의 표시 좌표 해시를 연결한다. 어느 외곽선과도 면적이 겹치지 않는 내부 링과 다른 면에 완전히 포함된 중복 폴리곤은 원본 위치를 기록하고 표시 파생본에서만 제외할 수 있다. 과거 판본 전체를 교체하려면 현대 형상의 재사용 근거와 기존 Viewer 형상 일치가 모두 필요하다.
- `modernBoundarySupplement.sourceAdoptionReview`는 보관된 JSON의 경로·SHA로 entity/version·전후 형상 digest·원본 receipt·좌표 roundtrip·위상/소유 검사를 연결한다. 종전 attribution은 `priorPreparedAttribution`에 남긴다. 새 sourceInfo 형상 digest는 선언한 `sha256(JSON.stringify([geometry.type, geometry.coordinates]))` 기준으로 검증한다. source-only 채택에 역사 복원·생성 chunk·표시 출판물을 섞거나 다른 역사 버전을 함께 바꾸지 않는다. 원본 수용은 렌더링 승인이 아니다.
- 확인된 잘못된 current identity의 폐기는 기존 `--retirement-manifest` 경계를 사용한다. 역사적 소멸일·과거 형상 재귀속을 만들지 않는다. 단일 선택 버전·관계 없는 단독 lineage·짝지어진 display subunit만 허용하고 모든 유입 참조를 검사한다. 일반 entity scope나 전체 prefix는 폐기 승인이 아니다.
- 같은 scoped write lease에서 이전/활성 index·world view·display policy·builtin index/coverage/current-world 및 대상 source/chunk/lineage의 정확한 `{path,sha256}` 원본 receipt를 보존·검증한다. 선언한 파일과 정확한 view 선택만 제거하며 남은 descriptor·국가 bytes·비대상 revision을 유지한다. 폐기 producer의 정확한 file Map과 recovery receipts를 검증한 후 index를 마지막에 게시한다. 실패 시 이전 bytes를 복원하고 복원 실패는 불완전 복구로 보고한다. 이를 파일 여러 개의 원자적 filesystem 쓰기라고 주장하지 않는다.
- 최종 scoped storage도 동일 manifest·정확한 prefix·명시적 `--remove-path`와 원래 archive receipts를 검증한다. 앞선 소스 revision 변경을 unchanged compiled payload로 숨기지 않는다. 원시 참고 자료·원본 증거·기존 content-addressed payload는 폐기 대상이 아니다.

## 외부 지도 검수기의 저장과 공개

- 보존할 수정과 근거는 외부 자료 저장소의 로컬 기록에 먼저 확정한다. 공유선과 상대편을 함께 묶고 독립 수정은 따로 처리한다. 자료 작업판 동기화는 앱의 핀과 공개 지도를 변경하지 않는다.
- 독립 채널은 `config/map-channel.json`에서 명시적으로 활성화한다. 게시와 복구는 현재 공개판에서 확인한 묶음만 적용한다. 원자료·초안·근거를 제외한 Viewer 파일과 목록을 불변 주소에서 대조한 다음 `map-public/current.json`을 갱신한다. 강제 갱신은 하지 않는다.
- 전체 복구는 보존한 공개판을 다시 지정한다. 개별 복구는 해당 수정만 빼고 나머지를 재적용한다. 두 경우 모두 작업판과 미게시 수정은 유지한다. 기존 세션과 Worker는 시작 때 읽은 목록을 계속 사용한다.

## 읽기 전용 검수와 자료 revision

- 검수 sidecar는 프로젝트/Core/원자료를 바꾸지 않는다. 서로 다른 확정 library Git SHA의 `baseRevision`·`candidateRevision`에 고정하며 candidate는 base의 자손이어야 한다. 코드 revision, 자료 revision, 역사 시점, 독립 보고서 revision은 각각 구별한다. 같은 역사 시점에서 두 자료 revision을 비교하는 행위를 역사 날짜 이동과 혼동하지 않는다.
- 제안은 불변이며 상태는 append-only 이벤트로 계산한다. 수정 제안은 새 ID와 supersedes 참조를 사용한다. 원본 `sourceEntityId`, 원래 endpoint 정밀도, 필드별 before/after, 고정 보고서 경로·SHA 근거를 보존한다. 좌표·국기 이미지 원문을 제안서에 복제하지 않는다. 이벤트의 ci/actor 문자열만으로 실제 인증·검사·승인·Git 반영을 증명하지 않는다.
- 검증은 실제 실행한 schema·temporal·source-integrity 및 변경에 필요한 topology·parent-graph 결과를 구별한다. failed/not-run을 passed로 바꾸지 않는다. 사람 승인은 validated 뒤에, CI applied는 승인과 실제 반영 revision 근거 뒤에만 기록한다. 자동 비교는 승인·반영 이벤트를 생성하지 않는다.
- E3는 archive index의 논리 해시로 바뀐 국가만 읽고 정확한 payload의 압축/내용 해시를 검증한다. 불명확한 기간 대응·형상/국기 해시·지원 밖 도메인은 issue로 남기며 추정하지 않는다. 배치는 전체 변경 수·index/count·scope.complete를 명시하고 전 배치 근거를 확인하기 전 전체 검증으로 표현하지 않는다. 지도 변경 없음도 정상 결과다. 역사 정확성·인접 국경 위상을 실행하지 않았다면 미검증으로 남긴다.
- Viewer는 선택 파일과 manifest의 크기·SHA, repository·두 revision·비교 월·필드·전후 값을 대조한다. 원본 비교는 변경 객체만 요청하고 객체/형상 ID·version·실제 좌표 해시를 확인한다. 실패한 자료는 기존 패널 상태를 교체하지 않는다. 비교 화면은 현재 pin의 세계지도나 Core에 좌표를 적용하지 않는다. 선택/초점 이동은 정확한 원본↔프로젝트 대응에서만 허용하고 수정 요청 JSON은 로컬 초안이다. 점검기에 편집·저장·자동 승인·Git 쓰기 권한을 추가하지 않는다.

## URL·보존 경계

- 참조가 끝난 구형 정적 URL의 영구 유지·자동 redirect·대체 호스팅 의무는 없다. 현재 pin·Viewer·Worker·생성기·매니페스트·유효 fixture가 참조하는 파일과 원본 무결성·역사 증거는 유지한다. 낮은 버전·오래된 이름만으로 삭제하지 않는다.
- 과거 개별 삭제 승인을 다른 자산의 포괄 삭제나 main 통합·배포 승인으로 재사용하지 않는다. 소비자·정확한 bytes·복구 가능성과 현재 보존 정책을 확인한 범위만 정리한다. 미복원 archive/report의 부재는 삭제가 아니다. 실제 공개는 배포된 앱 main의 자료 pin으로만 결정한다.

- 원본 enclave hole 채택은 원래 ordered ring 좌표와 전후 해시, 대응 객체/version을 hash-bound receipt에 보존한다. 선언하지 않은 좌표·형상·소유 필드는 유지하고 부분 원본을 전체 원본으로 주장하지 않는다. source-only 승인은 표시·compiled 게시 승인이 아니다.
