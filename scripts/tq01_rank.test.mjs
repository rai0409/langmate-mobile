import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function component(path, modules = {}) {
  const js = ts.transpileModule(readFileSync('src/' + path + '.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const out = {};
  new Function('require', 'exports', js)((name) => {
    assert.ok(Object.hasOwn(modules, name), name);
    return modules[name];
  }, out);
  return out;
}
const languages = component('utils/profileLanguages', {
  '../constants/options': component('constants/options'),
});
const { calculateMatchScore, filterAndRankCandidates } = component('services/matchingService', {
  '../utils/profileLanguages': languages,
});

const me = {
  uid: 'me',
  nativeLang: 'ja',
  targetLang: 'en',
  level: 'beginner',
  learningGoal: 'travel',
  interests: ['Go', 'Art', 'Books', 'Sports', 'Music'],
  availableTimes: ['weekend_night'],
  isDiscoverable: true,
};
const other = {
  nativeLang: 'ko',
  targetLang: 'es',
  level: 'advanced',
  learningGoal: 'exam',
  availableTimes: [],
  interests: [],
  isDiscoverable: true,
};
const reciprocal = 'You can help each other with your target languages.';

test('RANK-01 reciprocal, one-sided, tied, missing, undiscoverable and self', () => {
  const candidates = [
    { ...other, uid: 'missing', targetLang: undefined },
    { ...other, uid: 'them', targetLang: 'ja' },
    { ...other, uid: 'z', nativeLang: 'en' },
    { ...me, uid: 'hidden', nativeLang: 'en', targetLang: 'ja', isDiscoverable: false },
    { ...other, uid: 'zero' },
    { ...other, uid: 'a', targetLang: 'ja', level: 'intermediate' },
    { ...other, uid: 'pair', nativeLang: 'en', targetLang: 'ja' },
    { ...me, uid: 'full', nativeLang: 'en', targetLang: 'ja', level: 'elementary' },
    me,
  ];
  const before = structuredClone(candidates);
  const rows = filterAndRankCandidates(me, candidates);
  assert.deepEqual(
    rows.map(({ profile, scoreResult }) => [profile.uid, scoreResult.score]),
    [
      ['full', 100],
      ['pair', 45],
      ['z', 25],
      ['a', 25],
      ['them', 20],
      ['zero', 0],
      ['missing', null],
    ],
  );
  assert.deepEqual(rows[0].scoreResult.whyMatched, [
    reciprocal,
    'You share 5 interests.',
    'You have the same learning goal.',
    'You have overlapping availability.',
    'Your levels look compatible.',
  ]);
  assert.deepEqual(rows.at(-1).scoreResult, {
    score: null,
    whyMatched: [],
    missingFields: ['candidateProfile.targetLang'],
  });
  assert.deepEqual(candidates, before);
});

test('RANK-02 secondary languages match and interest points stop at twenty before the total cap', () => {
  const candidate = {
    ...other,
    uid: 'multi',
    nativeLangs: ['ko', 'en'],
    targetLangs: ['es', 'ja'],
    interests: ['go', 'art', 'books', 'MUSIC', 'sports'],
  };
  assert.deepEqual(calculateMatchScore(me, candidate), {
    score: 65,
    whyMatched: [reciprocal, 'You share 5 interests.'],
    missingFields: [],
  });
});
