import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractExplicitPathCandidates, resolveReferenceRoots, wantsBackupExcluded,
  buildReferenceInventory, rankReferenceCandidates, validateReferenceSelection, referenceKey } from '../src/references.mjs';

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'integrated-ai-references-'));
  const projectRoot = path.join(root, 'project');
  fs.mkdirSync(projectRoot);
  const runsRoot = path.join(root, 'runs');
  fs.mkdirSync(runsRoot);
  const config = { runsRoot, maxFileBytes: 1_000_000 };
  return { root, projectRoot, config };
}

test('extractExplicitPathCandidates finds quoted and unquoted Windows paths, never UNC/relative text', () => {
  const goal = '참고는 D:\\study\\refs 폴더와 "D:\\study\\with space\\deck.pptx", \'D:\\other\\x.docx\' 입니다. \\\\server\\share는 무시.';
  const candidates = extractExplicitPathCandidates(goal, 10);
  assert.ok(candidates.includes('D:\\study\\refs'));
  assert.ok(candidates.includes('D:\\study\\with space\\deck.pptx'));
  assert.ok(candidates.includes('D:\\other\\x.docx'));
  assert.ok(!candidates.some(c => c.startsWith('\\\\server')));
});

test('wantsBackupExcluded recognizes Korean/English backup-exclusion phrasing only when intended', () => {
  assert.ok(wantsBackupExcluded('D:\\data 폴더를 보되 백업은 제외하고 검토하세요'));
  assert.ok(wantsBackupExcluded('please exclude the backup folder'));
  assert.ok(!wantsBackupExcluded('백업 파일도 함께 분석해 주세요'));
  assert.ok(!wantsBackupExcluded('일반적인 검토 요청입니다'));
});

test('resolveReferenceRoots accepts an existing directory even with a glued-on Korean particle', () => {
  const { projectRoot, config } = setup();
  const external = path.join(path.dirname(projectRoot), 'external_refs');
  fs.mkdirSync(external);
  const goal = `${external}에서 자료를 참고해 문서를 작성해 주세요`;
  const { roots, missing, rejected } = resolveReferenceRoots(config, goal, projectRoot, { maxRoots: 8 });
  assert.deepEqual(missing, []);
  assert.deepEqual(rejected, []);
  assert.equal(roots.length, 2);
  assert.equal(roots[0].source, 'project');
  assert.equal(roots[1].source, 'explicit');
  assert.equal(path.resolve(roots[1].root), path.resolve(external));
});

test('resolveReferenceRoots accepts an existing directory even with a glued-on Korean "와/과" particle', () => {
  const { projectRoot, config } = setup();
  const external = path.join(path.dirname(projectRoot), 'external_refs_2');
  fs.mkdirSync(external);
  const goal = `${external}와 프로젝트 폴더를 함께 참고해 주세요`;
  const { roots, missing, rejected } = resolveReferenceRoots(config, goal, projectRoot, { maxRoots: 8 });
  assert.deepEqual(missing, []);
  assert.deepEqual(rejected, []);
  assert.equal(roots.length, 2);
  assert.equal(roots[1].source, 'explicit');
  assert.equal(path.resolve(roots[1].root), path.resolve(external));
});

test('resolveReferenceRoots reports a genuinely missing path without throwing', () => {
  const { projectRoot, config } = setup();
  const goal = 'D:\\definitely_not_real_path_xyz\\refs 폴더를 참고하세요';
  const { roots, missing } = resolveReferenceRoots(config, goal, projectRoot, { maxRoots: 8 });
  assert.equal(roots.length, 1);
  assert.ok(missing.some(item => item.raw.includes('definitely_not_real_path_xyz')));
});

test('resolveReferenceRoots never widens a missing child path to an existing ancestor, and never scans the ancestor', () => {
  const { projectRoot, config } = setup();
  const parent = path.join(path.dirname(projectRoot), 'existing_parent');
  fs.mkdirSync(parent);
  fs.writeFileSync(path.join(parent, 'sentinel_should_not_be_seen.txt'), 'x', 'utf8');
  const missingChild = path.join(parent, 'MissingChildFolder');
  const goal = `${missingChild} 폴더를 참고하세요`;
  const { roots, missing } = resolveReferenceRoots(config, goal, projectRoot, { maxRoots: 8 });
  // Only the project root was accepted: the nonexistent child must never fall back to its
  // existing parent directory.
  assert.equal(roots.length, 1);
  assert.equal(roots[0].source, 'project');
  assert.ok(missing.some(item => item.raw === missingChild));
  assert.ok(!roots.some(r => path.resolve(r.root) === path.resolve(parent)));
});

test('resolveReferenceRoots rejects the program result folder, a system folder and a drive root', () => {
  const { projectRoot, config } = setup();
  const systemLike = path.join(path.dirname(projectRoot), 'AppData', 'Local', 'something');
  fs.mkdirSync(systemLike, { recursive: true });
  const goal = `${config.runsRoot}와 ${systemLike}를 참고하세요`;
  const { roots, rejected } = resolveReferenceRoots(config, goal, projectRoot, { maxRoots: 8 });
  assert.equal(roots.length, 1); // only the project root; both explicit candidates rejected
  assert.equal(rejected.length, 2);
  assert.ok(rejected.some(item => /결과 폴더/.test(item.reason)));
  assert.ok(rejected.some(item => /시스템/.test(item.reason)));
});

test('resolveReferenceRoots caps the number of accepted roots and reports the rest as rejected', () => {
  const { projectRoot, config } = setup();
  const dirs = [];
  for (let i = 0; i < 5; i++) {
    const dir = path.join(path.dirname(projectRoot), `ref${i}`);
    fs.mkdirSync(dir);
    dirs.push(dir);
  }
  const goal = dirs.join(' ');
  const { roots, rejected } = resolveReferenceRoots(config, goal, projectRoot, { maxRoots: 3 });
  // maxRoots=3 total including the project root itself -> at most 2 explicit roots accepted
  assert.ok(roots.length <= 3);
  assert.ok(rejected.length >= 3);
});

test('resolveReferenceRoots rejects a symlinked directory', t => {
  const { projectRoot, config } = setup();
  const real = path.join(path.dirname(projectRoot), 'real_target');
  fs.mkdirSync(real);
  const link = path.join(path.dirname(projectRoot), 'linked_refs');
  try {
    fs.symlinkSync(real, link, 'junction');
  } catch {
    t.skip('symlink/junction creation requires elevated privileges on this machine');
    return;
  }
  const goal = `${link} 폴더를 참고하세요`;
  const { roots, rejected } = resolveReferenceRoots(config, goal, projectRoot, { maxRoots: 8 });
  assert.equal(roots.length, 1);
  assert.ok(rejected.some(item => /심볼릭 링크/.test(item.reason)));
});

test('buildReferenceInventory is bounded by depth/count and excludes backup folders on request', () => {
  const { projectRoot, config } = setup();
  fs.writeFileSync(path.join(projectRoot, 'plan.docx'), 'x', 'utf8');
  fs.mkdirSync(path.join(projectRoot, 'backup_2023'));
  fs.writeFileSync(path.join(projectRoot, 'backup_2023', 'old_plan.docx'), 'x', 'utf8');
  fs.mkdirSync(path.join(projectRoot, 'a', 'b', 'c', 'd', 'e', 'f', 'g'), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'deep.txt'), 'x', 'utf8');

  const roots = [{ source: 'project', root: projectRoot, label: '프로젝트 폴더' }];
  const withBackup = buildReferenceInventory(config, roots, [], { maxDepth: 6 });
  assert.ok(withBackup.some(item => item.relative === 'plan.docx'));
  assert.ok(withBackup.some(item => item.relative.includes('old_plan.docx')));
  assert.ok(!withBackup.some(item => item.relative.includes('deep.txt'))); // beyond depth 6

  const excluded = buildReferenceInventory(config, roots, [], { maxDepth: 6, excludeBackup: true });
  assert.ok(!excluded.some(item => item.relative.includes('old_plan.docx')));
  assert.ok(excluded.some(item => item.relative === 'plan.docx'));
});

test('buildReferenceInventory offers a goal-named file even past 150 irrelevant filler files in the same root', () => {
  const { projectRoot, config } = setup();
  for (let i = 0; i < 200; i++) {
    fs.writeFileSync(path.join(projectRoot, `filler_${String(i).padStart(4, '0')}.txt`), 'x', 'utf8');
  }
  fs.writeFileSync(path.join(projectRoot, 'quarterly_budget_plan.docx'), 'x', 'utf8');
  const roots = [{ source: 'project', root: projectRoot, label: '프로젝트 폴더' }];
  const inventory = buildReferenceInventory(config, roots, [], { maxItemsPerRoot: 150, maxItemsTotal: 400,
    goal: 'quarterly_budget_plan 문서를 참고해서 검토해 주세요' });
  assert.ok(inventory.some(item => item.relative === 'quarterly_budget_plan.docx'),
    '관련성 높은 파일이 앞선 필러 파일들에 가려지면 안 됩니다.');
});

test('buildReferenceInventory never reads a .sas7bdat/.xpt/.csv file as content and tags explicit files', () => {
  const { projectRoot, config } = setup();
  fs.writeFileSync(path.join(projectRoot, 'adsl.csv'), 'SUBJECT_ID,AGE\n001,45', 'utf8');
  const explicitFile = path.join(path.dirname(projectRoot), 'named.pdf');
  fs.writeFileSync(explicitFile, '%PDF-fake', 'utf8');
  const roots = [{ source: 'project', root: projectRoot, label: '프로젝트 폴더' }];
  const inventory = buildReferenceInventory(config, roots, [{ raw: explicitFile, full: explicitFile }], {});
  const csvItem = inventory.find(item => item.relative === 'adsl.csv');
  assert.equal(csvItem.kind, 'metadata-only');
  assert.ok(!('text' in csvItem));
  const explicitItem = inventory.find(item => item.explicit);
  assert.equal(explicitItem.full, explicitFile);
  assert.equal(referenceKey(explicitItem), `explicit::${explicitFile}`);
});

test('rankReferenceCandidates ranks an explicitly-named filename above unrelated goal-keyword matches', () => {
  const inventory = [
    { rootIndex: 0, relative: 'unrelated_notes.txt', explicit: false },
    { rootIndex: 0, relative: 'quarterly_deck.pptx', explicit: false },
    { rootIndex: -1, relative: 'explicit_only.pdf', full: 'D:\\x\\explicit_only.pdf', explicit: true }
  ];
  const ranked = rankReferenceCandidates('quarterly_deck 내용을 참고해 문서를 작성하세요', inventory, 60);
  assert.equal(ranked[0].explicit, true); // explicitly-typed path always ranks first
  assert.ok(ranked.slice(1).some(item => item.relative === 'quarterly_deck.pptx'));
  const quarterlyIndex = ranked.findIndex(item => item.relative === 'quarterly_deck.pptx');
  const unrelatedIndex = ranked.findIndex(item => item.relative === 'unrelated_notes.txt');
  assert.ok(quarterlyIndex < unrelatedIndex);
});

test('validateReferenceSelection rejects unknown keys, duplicates and over-the-cap counts, but allows multiple PPTX', () => {
  const candidates = [
    { rootIndex: 0, relative: 'deck1.pptx', explicit: false },
    { rootIndex: 0, relative: 'deck2.pptx', explicit: false },
    { rootIndex: 0, relative: 'notes.sas', explicit: false }
  ];
  const keys = candidates.map(referenceKey);
  assert.throws(() => validateReferenceSelection(['root0::not-in-list.pptx'], candidates, 5));
  assert.throws(() => validateReferenceSelection([keys[0], keys[0]], candidates, 5));
  assert.throws(() => validateReferenceSelection(keys, candidates, 2));
  const selected = validateReferenceSelection([keys[0], keys[1]], candidates, 5);
  assert.equal(selected.length, 2);
  assert.ok(selected.every(item => /\.pptx$/.test(item.relative)));
});
