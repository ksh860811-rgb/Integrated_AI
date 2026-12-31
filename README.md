# Integrated AI Workbench

Windows PC 안에서 Codex와 Claude의 역할을 배정해 공동 작업하거나 작성·검토를 분리하는 독립 구현입니다. 공개된 AI DEV DIRECTOR의 코드·화면 자산을 복사하지 않았습니다.

## 현재 기능

- **수행 → 검토**, **공동 제안 → 통합**, **부분 분업 → 통합** 중 선택
- HEAD, BUILDER, REVIEWER 역할에 Codex 또는 Claude 배정
- 단계·담당 AI·경과 시간·검토 왕복·오류·결과 파일 표시
- 최대 5회 검토 왕복, 중단과 체크포인트 기반 이어서 실행
- 원본 폴더의 선택 파일을 실행 폴더로 복사하여 사용하고 결과는 별도 저장
- 텍스트, SAS, Python, R, DOCX의 내용 검토와 텍스트 결과 파일 작성
- **Word 문서 만들기** 작업에서 검토된 텍스트 결과를 새 DOCX 파일로 변환
- PPTX의 텍스트 도형 문구·채우기 색상 수정본 작성. 슬라이드 수를 확인하고 원본과 별도로 저장

기존 DOCX의 서식을 유지하면서 편집하거나 PPT의 그림·차트·노트를 해석하고 수정하는 기능은 현재 포함되지 않습니다. Word 변환은 제목·본문·간단한 목록을 지원합니다. 생성된 코드와 문서는 사람이 검토한 뒤 사용하세요.

## 시작

**데스크톱 창:** `D:\Integrated_AI\Integrated AI.lnk`를 더블클릭합니다. 콘솔 없는 실행기가 로컬 서버를 시작하고, 전용 아이콘과 주소창·탭이 없는 Edge 앱 창을 엽니다. 프로그램 서버와 파일은 PC 안에서 실행됩니다. 별도의 웹사이트에 배포하지 않습니다.

기존 브라우저 방식으로 실행하려면 PowerShell에서 다음을 실행하고 `http://127.0.0.1:8765`를 엽니다.

```powershell
Set-Location 'D:\Integrated_AI'
.\start.ps1
```

Node.js 20 이상이 필요합니다. 별도 npm 패키지 설치는 필요하지 않습니다. 모의 실행은 CLI 로그인 없이 작동합니다.
실제 실행에는 설치·로그인된 Codex CLI와 Claude CLI가 필요합니다. 설치 위치가 바뀌면 `config.json`의 `providers.codex`, `providers.claude` 절대 경로를 수정하세요. Windows Claude 경로는 `claude.exe`를 지정합니다.

데스크톱 창을 닫으면 해당 창이 시작한 로컬 서버도 종료됩니다. 작업 실행 중에 창을 닫은 경우 작업을 끊지 않도록 서버를 계속 실행합니다. 다시 바로가기를 열어 진행 상태를 확인할 수 있습니다. 바로가기가 없어졌다면 `create-shortcut.ps1`을 실행해 다시 만들 수 있습니다. `IntegratedAI.Launcher.exe`는 이 PC에서 `build-launcher.ps1`로 생성되며 Git에는 소스 `Launcher.cs`와 빌드 스크립트만 저장합니다.

## 사용

1. 작업 방식, AI 역할, 목표를 선택합니다.
2. 첫 실행은 **모의 실행**으로 확인합니다. 실제 파일 없이도 각 단계와 로그를 볼 수 있습니다.
3. 파일을 사용할 때는 목록에서 명시적으로 선택합니다. 원본 폴더에는 쓰지 않습니다.
4. 실제 AI 호출은 모의 실행을 끄고 외부 전송 확인란을 선택해야 시작됩니다. 선택한 파일에서 추출한 텍스트와 작업 요청이 각 AI 서비스로 전달될 수 있습니다.
5. 결과는 `D:\Integrated_AI\runs\<실행 ID>\output`에 저장됩니다. 원본에는 자동 반영하지 않습니다.

`config.json`의 `sourceRoot`에는 대상자 수준 자료와 자격 증명 파일이 있을 수 있습니다. 이 도구는 `.env`, `.sas7bdat`, `.xpt`, `.csv`를 선택 목록에서 제외하며, 첫 실제 시범은 익명 모의 자료를 권장합니다. **로컬 서버가 PC에서 실행되어도 실제 AI CLI 호출 시 전달 텍스트는 각 서비스로 전송됩니다.**

Git 버전 관리 방법은 [VERSIONING.md](VERSIONING.md)에 정리했습니다. PC별 경로가 들어 있는 `config.json`은 Git에서 제외하고 `config.example.json`만 기록합니다.

## 검증

```powershell
Set-Location 'D:\Integrated_AI'
npm test
```

실행별 `state.json`, `events.jsonl`, `steps`, `output`을 확인합니다. CLI가 멈추면 설정된 시간 제한으로 종료하고, 실행 화면에서 다시 이어갈 수 있습니다. 사용자 입력·비밀 키를 로그에 기록하지 않도록 선택 파일을 제한하세요.

실제 CLI 연결만 익명 문장으로 점검하려면 아래 명령을 각각 실행할 수 있습니다. 이 명령은 AI 서비스에 익명 테스트 문장을 보냅니다.

```powershell
node tests/provider-smoke.mjs codex --live
node tests/provider-smoke.mjs claude --live
```
