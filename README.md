# Integrated AI Workbench

Windows PC 안에서 Codex, Claude, Antigravity의 역할을 배정해 작업하는 독립 구현입니다. 공개된 AI DEV DIRECTOR의 코드·화면 자산을 복사하지 않았습니다.

## 현재 기능

- 작업 폴더별 채팅을 만들고, 같은 채팅에서 후속 요청과 이전 결과 요약을 이어서 사용
- **수행 → 독립 검토**: HEAD가 계획, 수행자가 작성, 검토자가 독립 검토, HEAD가 최종 확인
- **협업**: HEAD가 계획, 참여자 A와 B가 제안을 주고받은 뒤 HEAD가 통합·최종 확인
- **분업**: HEAD가 두 부분을 정하고 수행자 A와 B가 각 부분을 맡은 뒤 HEAD가 통합·최종 확인
- 세 역할에 Codex, Claude, Antigravity를 선택하고 역할마다 모델 ID 지정 가능. 모델 입력을 비우면 CLI 기본값 사용
- 단계·담당 AI·경과 시간·검토 왕복·오류·결과 파일 표시
- 최대 5회 검토 왕복, 중단과 체크포인트 기반 이어서 실행
- 선택한 파일을 실행 폴더로 복사하여 분석. 모의 실행과 보호된 폴더는 원본에 쓰지 않음
- 그 외 작업 폴더에서는 최종 확인을 통과한 결과 파일을 반영하고 교체 전 원본은 `runs/<실행 ID>/backup`에 백업
- HEAD가 요청 내용과 선택 자료를 보고 텍스트, Word, PPT 수정 중 결과 형식을 결정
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
실제 실행에는 선택한 Codex, Claude, Antigravity CLI의 설치와 로그인이 필요합니다. 각 실행 파일의 절대 경로는 PC별 `config.json`의 `providers`에 지정합니다. Antigravity의 이 PC 경로는 `D:\Program Files\Antigravity\bin\agy.exe`입니다. 모델 후보는 `config.json`의 `modelOptions`와 Antigravity CLI의 `agy models`에서 가져오며, 목록에 없는 모델 ID도 직접 입력할 수 있습니다.

데스크톱 창을 닫으면 해당 창이 시작한 로컬 서버도 종료됩니다. 작업 실행 중에 창을 닫은 경우 작업을 끊지 않도록 서버를 계속 실행합니다. 다시 바로가기를 열어 진행 상태를 확인할 수 있습니다. 바로가기가 없어졌다면 `create-shortcut.ps1`을 실행해 다시 만들 수 있습니다. `IntegratedAI.Launcher.exe`는 이 PC에서 `build-launcher.ps1`로 생성되며 Git에는 소스 `Launcher.cs`와 빌드 스크립트만 저장합니다.

## 사용

1. 작업 폴더를 입력하거나 **찾기**로 선택한 뒤 **새 채팅**을 만듭니다. 이전 채팅은 왼쪽 목록에서 다시 열 수 있습니다.
2. 작업 방식, 각 역할의 AI와 선택적인 모델 ID를 지정하고 목표를 입력합니다. 작업 종류는 HEAD가 계획 단계에서 판단합니다.
3. 파일을 사용할 때는 현재 작업 폴더 목록에서 명시적으로 선택합니다. 첫 실행은 **모의 실행**으로 확인하세요.
4. 실제 AI 호출은 모의 실행을 끄고 외부 전송 확인란을 선택해야 시작됩니다. 요청, 이전 채팅 요약, 선택 파일의 추출 텍스트가 각 서비스로 전달될 수 있습니다.
5. 모든 결과와 기록은 `D:\Integrated_AI\runs\<실행 ID>`에 저장됩니다. 실제 실행에서 보호되지 않은 작업 폴더는 결과 파일이 반영되며, 기존 파일은 `backup`에 보관됩니다. 보호 대상 폴더는 PC별 `config.json`의 `readOnlyRoots`에 등록합니다.

작업 폴더에는 대상자 수준 자료와 자격 증명 파일이 있을 수 있습니다. 이 도구는 `.env`, `.sas7bdat`, `.xpt`, `.csv`를 선택 목록에서 제외하며, 첫 실제 시범은 익명 모의 자료를 권장합니다. **로컬 서버가 PC에서 실행되어도 실제 AI CLI 호출 시 전달 텍스트는 각 서비스로 전송됩니다.** 결과 파일은 최대 12개, 텍스트 내용 합계 1MB까지 작성할 수 있으며, PPT는 입력 파일의 텍스트 도형만 수정합니다.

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
node tests/provider-smoke.mjs antigravity --live
```
