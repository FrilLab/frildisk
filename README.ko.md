# FrilDisk — 브라우저 저장소 관리자

**탐색. 분석. 정리.**

FrilDisk는 웹사이트가 브라우저에 저장하는 데이터를 로컬에서 탐색, 시각화, 검사 및 안전하게 관리할 수 있는 개인정보 보호 중심 Chrome 확장 프로그램입니다.

- **100% 로컬 처리**: 계정, 구독, 원격 분석, 외부 서버 또는 원격 실행 코드가 없습니다.
- **기본 읽기 전용**: OPFS, IndexedDB, Cache Storage, Local/Session Storage, Service Worker, Storage Buckets, 로컬 AI 모델 파일 및 SQLite 데이터베이스 복사본을 안전하게 검사합니다.
- **안전한 범위 지정 정리**: 보호된 출처(Protected Origins) 정책을 코어에서 강제하며, 쿠키는 보존됩니다(단, 쿠키 보존이 로그인 유지를 보장하지는 않습니다).
- **스냅샷 및 자동화**: 메타데이터 JSON 스냅샷, SHA-256 무결성 검증 ZIP 전체 스냅샷, 스냅샷 비교, 드라이런 선택적 복원, 중복 파일 탐지, 임계치 알림 규칙을 지원합니다.

> **릴리스 상태**: `v2.0.0-rc.3` (보안·무결성 강화 릴리스 후보 — 수동 Chrome QA 및 스토어 검토 대기)

## 향후 제품 방향

FrilDisk는 저장소 편집, 관찰, 데이터 생명주기 분석 및 로컬 개발·테스트를 위한 **Browser Storage Workbench**로 발전합니다. Popup은 실행 선택, Side Panel은 현재 페이지 작업, Workspace 탭은 독립적인 데이터베이스 및 테스트 작업을 담당하도록 계획합니다. 아래 방향은 RC.3의 구현 완료 기능이 아닙니다. [로드맵](docs/roadmap.md) · [진행 이슈 #1](https://github.com/FrilLab/frildisk/issues/1).

## 주요 한계 및 안내

- **측정 범위**: 권한이 허용되어 스캔된 출처만 표시하며 전체 브라우저 물리 디스크 사용량을 의미하지 않습니다.
- **알 수 없음과 0의 구분**: 불투명(opaque) 캐시 응답이나 측정 불가 항목은 `알 수 없음`으로 표시하며 `0 B`로 변환하지 않습니다.
- **쿠키와 로그인**: FrilDisk는 쿠키를 삭제하지 않지만, Local Storage 또는 IndexedDB에 인증 토큰을 저장하는 앱은 로그아웃될 수 있습니다.

## 개발 명령어

```sh
pnpm install --frozen-lockfile
pnpm lint && pnpm typecheck && pnpm test && pnpm build && pnpm zip
pnpm test:browser
```

[English README](README.md) · [日本語 README](README.ja.md) · [개인정보 처리방침](PRIVACY.md) · [보안 정책](SECURITY.md)
