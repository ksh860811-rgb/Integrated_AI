# Integrated AI 버전 관리

## Git과 GitHub

- **Git:** 이 PC의 `D:\Integrated_AI`에서 변경 이력을 저장합니다. 인터넷 연결이 없어도 사용할 수 있습니다.
- **GitHub:** Git 이력을 다른 서버에 보관하고 공유하는 서비스입니다. `push`를 실행할 때 파일과 이력이 외부로 전송됩니다.

GitHub 주소를 로컬 `origin`으로 등록해도 코드가 전송되지는 않습니다. 실제 전송은 `push`할 때 시작됩니다. 회사 업무용 코드의 외부 보관은 회사 정책과 저장소 소유 계정을 확인한 뒤 결정하세요. 비공개 GitHub 저장소도 외부 서버에 자료를 보관합니다.

## 지금 기록하는 것

프로그램 코드, 테스트, 실행 스크립트, 아이콘, 설명서, `config.example.json`을 기록합니다. `runs/`, PC별 `config.json`, 브라우저 프로필, 바로가기, 생성된 GUI 실행 파일, 로그와 검토 산출물은 `.gitignore`로 제외합니다. 실제 입력 자료는 `D:\Integrated_AI` 밖에 있으며 이 저장소에 넣지 않습니다.

## 이후 수정할 때

PowerShell에서 다음 순서로 확인합니다.

```powershell
Set-Location 'D:\Integrated_AI'
git status
git diff
npm test
```

테스트 후 변경한 **코드 파일만 지정해서** 추가하고 저장합니다. 예를 들어 `src\engine.mjs`만 고쳤다면:

```powershell
git add -- src/engine.mjs
git diff --cached
git commit -m "Word 출력 오류 수정"
git log --oneline --decorate -5
```

`git add .`는 실행 파일이나 민감한 새 파일을 함께 담을 수 있으므로 사용하지 않는 편이 안전합니다. 큰 기능은 `v0.2.0`, 작은 수정은 `v0.1.1`처럼 버전 이름을 붙일 수 있습니다.

- `v0.1.0`: 최초 작동 초안
- `v0.1.1`: PowerShell 터미널 창 없이 실행되는 GUI 바로가기
- `v0.2.0`: 작업 폴더별 채팅, 작업 방식별 역할, Antigravity CLI, 역할별 모델 선택
- `v0.2.1`: Word 변환 테스트의 대기 시간을 Office 시작 지연에 맞게 조정
- `v0.3.0`: 프로젝트별 채팅과 동시 실행, HEAD 자동 역할·파일 선택, 채팅 첨부와 스크린샷 입력, 기존 파일 변경 감지
- `v0.3.1`: 작업 방식 아래에 역할별 AI 지정 메뉴를 바로 표시하고 사용 가능 역할과 충돌을 안내

- `v0.4.0`: 프로젝트 경로 선택·이름 변경·삭제 확인, 역할별 모델 목록, 이전 실행 이어가기, 채팅의 HEAD 최종 답변 표시

## GitHub를 나중에 사용할 때

1. 회사가 허용하는 계정과 저장소 위치를 확인합니다.
2. 전송할 파일뿐 아니라 **기존 Git 기록 전체**에 기밀정보가 없는지 확인합니다.
3. 비공개 저장소를 만들고 `remote`를 연결합니다.
4. 마지막으로 `push`하여 업로드합니다.

GitHub 주소 연결과 실제 업로드는 별개 단계입니다. 현재 업로드 여부는 `git status -sb`와 GitHub 저장소 화면에서 확인하세요.
