# 02:11 Wake up

Good morning. Some of these alarms had been ringing for nobody.

Run 20261223-014917, 22 min. 126 alarms found: 0 switched off, 0 bugs fixed, 2 replaced by proper types, 124 left snoozed, 0 not finished.

## Needs you (1)

- [SonarQube has not analyzed this, so the quality gate has not passed. It stays a draft. Do not merge until it passes: aamithkishoretj/excalidraw \#1](https://github.com/aamithkishoretj/excalidraw/pull/1)
  - Last answer: SonarQube has not analyzed this: the project has no analysis at all

## Silent alarms switched off (0)

None. Every alarm still had an opinion, or never got its turn.

## Bugs fixed (0)

None. Nobody caught a real burglar tonight.

## Suppressions replaced by proper types (2)

- [excalidraw: excalidraw-app/app-jotai.ts:28 (ts-ignore)](https://github.com/aamithkishoretj/excalidraw/blob/c2afe49b0c37eef1983e65fc6a4a15d873a1fd0c/excalidraw-app/app-jotai.ts#L28)
  - The error is only a TypeScript narrowing limit: after the typeof check, initialValue is \`(() =\> T) \| (T & Function)\`, and the bare Function part is not callable.
  - Not a bug: the compiled code is unchanged. The repo's working checks pass without the suppression.
- [excalidraw: packages/excalidraw/subset/harfbuzz/harfbuzz-loader.ts:29 (ts-expect-error)](https://github.com/aamithkishoretj/excalidraw/blob/c2afe49b0c37eef1983e65fc6a4a15d873a1fd0c/packages/excalidraw/subset/harfbuzz/harfbuzz-loader.ts#L29)
  - The suppression comment is wrong: \`memory\` is the module's exported WebAssembly.Memory, whose \`.buffer\` is a standard property, and TypeScript only complains because exports are typed as the broad ExportValue union.
  - Not a bug: the compiled code is unchanged. The repo's working checks pass without the suppression.

## Turned away by the doorman (0)

Nobody. Either everyone behaved or nobody came.

## Left snoozed (124)

- excalidraw: 113 alarms: not tried: this run was limited to 6 alarms
  - excalidraw-app/tests/collab.test.tsx:94 (eslint-disable)
  - excalidraw-app/tests/collab.test.tsx:133 (eslint-disable)
  - excalidraw-app/tests/collab.test.tsx:148 (eslint-disable)
  - packages/common/debug.ts:146 (eslint-disable)
  - packages/common/debug.ts:149 (eslint-disable)
  - packages/common/src/utils.ts:1161 (eslint-disable)
  - packages/common/src/utils.ts:1167 (eslint-disable)
  - packages/common/tests/url.test.tsx:8 (eslint-disable)
  - packages/common/tests/url.test.tsx:10 (eslint-disable)
  - packages/element/src/Scene.ts:93 (eslint-disable)
  - packages/element/src/binding.ts:650 (eslint-disable)
  - packages/element/src/binding.ts:658 (eslint-disable)
  - packages/element/src/linearElementEditor.ts:218 (ts-ignore)
  - packages/element/src/newElement.ts:134 (ts-ignore)
  - packages/element/src/renderElement.ts:1415 (ts-ignore)
  - packages/element/src/textWrapping.ts:109 (eslint-disable)
  - packages/element/tests/sizeHelpers.test.ts:11 (ts-ignore)
  - packages/excalidraw/actions/actionProperties.tsx:1624 (eslint-disable)
  - packages/excalidraw/actions/actionProperties.tsx:1753 (eslint-disable)
  - packages/excalidraw/actions/actionProperties.tsx:1792 (eslint-disable)
  - packages/excalidraw/clipboard.ts:276 (ts-ignore)
  - packages/excalidraw/components/App.modifiers.ts:33 (eslint-disable)
  - packages/excalidraw/components/CommandPalette/CommandPalette.tsx:752 (eslint-disable)
  - packages/excalidraw/components/ConvertElementTypePopup.tsx:792 (eslint-disable)
  - packages/excalidraw/components/FontPicker/FontPickerList.tsx:369 (eslint-disable)
  - packages/excalidraw/components/FontPicker/FontPickerList.tsx:436 (eslint-disable)
  - packages/excalidraw/components/FontPicker/useFontCatalog.tsx:250 (eslint-disable)
  - packages/excalidraw/components/LibraryMenuItems.tsx:92 (eslint-disable)
  - packages/excalidraw/components/SVGLayer.tsx:27 (eslint-disable)
  - packages/excalidraw/components/TTDDialog/CodeMirrorEditor.tsx:188 (eslint-disable)
  - packages/excalidraw/components/TTDDialog/hooks/useTextGeneration.ts:105 (eslint-disable)
  - packages/excalidraw/components/TTDDialog/useTTDChatStorage.ts:80 (eslint-disable)
  - packages/excalidraw/components/TTDDialog/useTTDChatStorage.ts:150 (eslint-disable)
  - packages/excalidraw/components/TopPicksDnD/topPicksDnD.tsx:701 (eslint-disable)
  - packages/excalidraw/components/Trans.test.tsx:12 (ts-ignore)
  - packages/excalidraw/components/dropdownMenu/DropdownMenuItemLink.tsx:36 (eslint-disable)
  - packages/excalidraw/components/dropdownMenu/dropdownMenuUtils.ts:8 (ts-ignore)
  - packages/excalidraw/components/dropdownMenu/dropdownMenuUtils.ts:10 (ts-ignore)
  - packages/excalidraw/components/dropdownMenu/dropdownMenuUtils.ts:16 (ts-ignore)
  - packages/excalidraw/data/library.ts:468 (eslint-disable)
  - packages/excalidraw/data/resave.ts:7 (eslint-disable)
  - packages/excalidraw/data/restore.ts:502 (ts-ignore)
  - packages/excalidraw/data/restore.ts:663 (ts-ignore)
  - packages/excalidraw/data/restore.ts:664 (eslint-disable)
  - packages/excalidraw/editor-jotai.ts:1 (eslint-disable)
  - packages/excalidraw/index.tsx:187 (ts-ignore)
  - packages/excalidraw/index.tsx:199 (ts-ignore)
  - packages/excalidraw/polyfill.ts:4 (eslint-disable)
  - packages/excalidraw/reactUtils.ts:30 (ts-ignore)
  - packages/excalidraw/renderer/staticSvgScene.ts:852 (ts-ignore)
  - packages/excalidraw/subset/harfbuzz/harfbuzz-wasm.ts:2 (eslint-disable)
  - packages/excalidraw/subset/subset-main.ts:61 (eslint-disable)
  - packages/excalidraw/subset/woff2/woff2-bindings.ts:1 (eslint-disable)
  - packages/excalidraw/subset/woff2/woff2-wasm.ts:2 (eslint-disable)
  - packages/excalidraw/tests/App.test.tsx:28 (ts-ignore)
  - packages/excalidraw/tests/data/reconcile.test.ts:61 (ts-ignore)
  - packages/excalidraw/tests/data/restore.test.ts:1579 (ts-ignore)
  - packages/excalidraw/tests/drawShape.test.tsx:734 (ts-ignore)
  - packages/excalidraw/tests/element/cropElement.test.tsx:520 (ts-ignore)
  - packages/excalidraw/tests/element/cropElement.test.tsx:536 (ts-ignore)
  - packages/excalidraw/tests/element/duplicate.test.tsx:96 (ts-ignore)
  - packages/excalidraw/tests/element/duplicate.test.tsx:108 (ts-ignore)
  - packages/excalidraw/tests/element/ellipseArc.test.ts:234 (ts-expect-error)
  - packages/excalidraw/tests/element/fractionalIndex.test.ts:1 (eslint-disable)
  - packages/excalidraw/tests/element/frame.test.tsx:518 (skipped-test)
  - packages/excalidraw/tests/element/frame.test.tsx:562 (skipped-test)
  - packages/excalidraw/tests/element/frame.test.tsx:607 (skipped-test)
  - packages/excalidraw/tests/element/frame.test.tsx:618 (skipped-test)
  - packages/excalidraw/tests/element/frame.test.tsx:629 (skipped-test)
  - packages/excalidraw/tests/element/frame.test.tsx:686 (skipped-test)
  - packages/excalidraw/tests/element/frame.test.tsx:736 (skipped-test)
  - packages/excalidraw/tests/element/frame.test.tsx:756 (skipped-test)
  - packages/excalidraw/tests/element/frame.test.tsx:768 (skipped-test)
  - packages/excalidraw/tests/element/frame.test.tsx:779 (skipped-test)
  - packages/excalidraw/tests/element/frame.test.tsx:790 (skipped-test)
  - packages/excalidraw/tests/element/frame.test.tsx:1292 (skipped-test)
  - packages/excalidraw/tests/element/frame.test.tsx:1306 (skipped-test)
  - packages/excalidraw/tests/element/resize.test.tsx:848 (skipped-test)
  - packages/excalidraw/tests/element/resize.test.tsx:864 (skipped-test)
  - packages/excalidraw/tests/element/sortElements.test.ts:383 (skipped-test)
  - packages/excalidraw/tests/element/sortElements.test.ts:411 (skipped-test)
  - packages/excalidraw/tests/element/textElement.test.ts:238 (ts-ignore)
  - packages/excalidraw/tests/element/typeChecks.test.ts:89 (ts-expect-error)
  - packages/excalidraw/tests/element/typeChecks.test.ts:93 (ts-expect-error)
  - packages/excalidraw/tests/flip.test.tsx:437 (skipped-test)
  - packages/excalidraw/tests/flip.test.tsx:448 (skipped-test)
  - packages/excalidraw/tests/flip.test.tsx:463 (skipped-test)
  - packages/excalidraw/tests/flip.test.tsx:472 (skipped-test)
  - packages/excalidraw/tests/flip.test.tsx:510 (skipped-test)
  - packages/excalidraw/tests/flip.test.tsx:521 (skipped-test)
  - packages/excalidraw/tests/flip.test.tsx:530 (skipped-test)
  - packages/excalidraw/tests/flip.test.tsx:545 (skipped-test)
  - packages/excalidraw/tests/helpers/api.ts:120 (eslint-disable)
  - packages/excalidraw/tests/helpers/api.ts:150 (ts-ignore)
  - packages/excalidraw/tests/helpers/api.ts:155 (ts-ignore)
  - packages/excalidraw/tests/helpers/api.ts:177 (ts-ignore)
  - packages/excalidraw/tests/history.test.tsx:3140 (skipped-test)
  - packages/excalidraw/tests/library.test.tsx:45 (ts-ignore)
  - packages/excalidraw/tests/minimap.test.tsx:362 (eslint-disable)
  - packages/excalidraw/tests/renderOverrides.test.tsx:62 (eslint-disable)
  - packages/excalidraw/tests/scrollConstraints.test.tsx:1104 (eslint-disable)
  - packages/excalidraw/tests/scrollConstraints.test.tsx:1146 (eslint-disable)
  - packages/excalidraw/tests/selection.test.tsx:1148 (skipped-test)
  - packages/excalidraw/tests/test-utils.ts:327 (ts-ignore)
  - packages/excalidraw/tests/viewMode.test.tsx:109 (eslint-disable)
  - packages/excalidraw/workers.ts:119 (eslint-disable)
  - packages/excalidraw/wysiwyg/textWysiwyg.test.tsx:638 (skipped-test)
  - packages/excalidraw/wysiwyg/textWysiwyg.test.tsx:662 (ts-ignore)
  - packages/excalidraw/wysiwyg/textWysiwyg.test.tsx:793 (ts-ignore)
  - packages/sloppy/src/hachure.ts:5 (eslint-disable)
  - packages/sloppy/src/pathData/absolutize.ts:5 (eslint-disable)
  - packages/utils/tests/export.test.ts:120 (ts-expect-error)
  - packages/utils/tests/utils.unmocked.test.ts:47 (skipped-test)
- excalidraw: 6 alarms: the repo's types check does not cover this file
  - examples/with-nextjs/src/app/page.tsx:23 (ts-expect-error)
  - examples/with-nextjs/src/pages/excalidraw-in-pages.tsx:19 (ts-expect-error)
  - examples/with-script-in-browser/components/ExampleApp.tsx:164 (ts-ignore)
  - examples/with-script-in-browser/components/ExampleApp.tsx:180 (ts-ignore)
  - examples/with-script-in-browser/utils.ts:105 (ts-ignore)
  - vitest.config.mts:12 (ts-ignore)
- excalidraw: 1 alarm: The suppression is deliberate: app-jotai.ts is the app-specific wrapper module that the lint rule tells other code to use, so it has to import from "jotai" directly.
  - excalidraw-app/app-jotai.ts:1 (eslint-disable)
- excalidraw: 1 alarm: The empty dependency array is deliberate: the hook sets the atom's initial value once on mount.
  - excalidraw-app/app-jotai.ts:33 (eslint-disable)
- excalidraw: 1 alarm: The suppression is deliberate: it marks a compatibility fallback that reads the legacy misspelled \`socketID\` field from older clients' messages (\#2094, \#2097), which the current payload type intentionally omits.
  - excalidraw-app/collab/Collab.tsx:781 (ts-ignore)
- excalidraw: 1 alarm: The test pins exact arrow coordinates (85.76, then 234 by 117) through a long bind, move, unbind and re-bind sequence, while the arrow now ends at the pointer (150), and I did not establish whether that is a real defect or outdated expectations.
  - packages/excalidraw/tests/element/binding.test.tsx:575 (skipped-test)
- excalidraw: 1 alarm: a todo has no test body to run
  - packages/excalidraw/tests/element/linearElementEditor.test.tsx:1373 (skipped-test)

## Never finished (0)

None. Every alarm got an answer.

## Crashes and resumes (1)

- Last saved 02:01, back at 02:01, during: Doorman: checking the fix for 7

## Usage-limit waits (0)

None. The plan lasted all night.
