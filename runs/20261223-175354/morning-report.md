# 18:21 Wake up

Good morning. Some of these alarms had been ringing for nobody.

Run 20261223-175354, 28 min. 3 alarms found: 0 switched off, 0 bugs fixed, 0 replaced by proper types, 2 SonarQube issues fixed, 1 left snoozed, 0 not finished.

## Needs you (2)

- [The quality gate passed. Review this pull request and merge it if you agree: aamithkishoretj/excalidraw \#2](https://github.com/aamithkishoretj/excalidraw/pull/2)
- [The quality gate failed. Do not merge this one yet; see what SonarQube found: aamithkishoretj/uptime-kuma \#1](https://github.com/aamithkishoretj/uptime-kuma/pull/1)
  - quality gate failed: new\_security\_rating is D, needs A
  - test/frontend-test/test-status-page-refresh.ts:44 Make sure that this dynamic injection or execution of code is safe. (typescript:S1523). Left because: The dynamic execution is deliberate and only runs the repository's own StatusPage.vue script, read from a fixed path, inside a test harness that stubs browser-only imports, so no untrusted input reaches it.

## Silent alarms switched off (0)

None. Every alarm still had an opinion, or never got its turn.

## Bugs fixed (0)

None. Nobody caught a real burglar tonight.

## Suppressions replaced by proper types (0)

None.

## SonarQube issues fixed (2)

- [excalidraw: packages/excalidraw/tests/element/frame.test.tsx:518 (sonar-issue)](https://github.com/aamithkishoretj/excalidraw/blob/0a3bfd60e9810e5585f1541af29845e3c96b20b9/packages/excalidraw/tests/element/frame.test.tsx#L518)
  - Remove the "async" keyword from this test suite callback; a test suite callback must be synchronous. (typescript:S8785)
  - The describe callback at line 518 only registers tests and never awaits anything, so removing its "async" keyword is a one-word change that keeps every test title and assertion.
  - Proof: test code only: every existing test title and assertion is still there, and all checks pass
- [excalidraw: packages/excalidraw/tests/flip.test.tsx:437 (sonar-issue)](https://github.com/aamithkishoretj/excalidraw/blob/0a3bfd60e9810e5585f1541af29845e3c96b20b9/packages/excalidraw/tests/flip.test.tsx#L437)
  - 5 new lines repeat other code, on lines 437, 448, 463, 472, 545 (new\_duplicated\_lines\_density)
  - The five re-enabled tests repeat the same steps: create the curved line or arrow, set its angle, add it to the scene and select it.
  - Proof: test code only: every existing test title and assertion is still there, and all checks pass

## Turned away by the doorman (0)

Nobody. Either everyone behaved or nobody came.

## Left snoozed (1)

- uptime-kuma: 1 alarm: The dynamic execution is deliberate and only runs the repository's own StatusPage.vue script, read from a fixed path, inside a test harness that stubs browser-only imports, so no untrusted input reaches it.
  - test/frontend-test/test-status-page-refresh.ts:44 (sonar-issue)

## Never finished (0)

None. Every alarm got an answer.

## Crashes and resumes (0)

None. The night shift stayed on its feet.

## Usage-limit waits (0)

None. The plan lasted all night.

## Follow-up rounds (2)

- SonarQube's answer, and what the crew did with it
  - 18:09 excalidraw: quality gate failed: new\_reliability\_rating is C, needs A; new\_duplicated\_lines\_density is 10.6, needs 3 or less, 2 new issues on changed lines, 0 failed Tirion calls to retry, round 1 of 3; uptime-kuma: quality gate failed: new\_security\_rating is D, needs A, 1 new issues on changed lines, 0 failed Tirion calls to retry, round 1 of 3
  - 18:20 excalidraw: quality gate passed, after 1 rounds of fixes; uptime-kuma: quality gate failed: new\_security\_rating is D, needs A, 0 new issues on changed lines, nothing left to try
