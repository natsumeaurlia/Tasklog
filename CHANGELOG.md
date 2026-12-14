# Changelog

## [3.1.0](https://github.com/natsumeaurlia/Tasklog/compare/v3.0.0...v3.1.0) (2026-12-10)


### Features

* **cli:** add local Backlog importer and migration guide ([#31](https://github.com/natsumeaurlia/Tasklog/issues/31)) ([7ac8d5a](https://github.com/natsumeaurlia/Tasklog/commit/7ac8d5a7804165eba5df1f1f7463ba7af465a970))
* **files:** share chosen project files through a link ([#35](https://github.com/natsumeaurlia/Tasklog/issues/35)) ([a64cdb0](https://github.com/natsumeaurlia/Tasklog/commit/a64cdb05fc373a4b16d02d2c76512f9b5118de69))
* **issues:** add an optional time of day to start and due dates ([#53](https://github.com/natsumeaurlia/Tasklog/issues/53)) ([e789d83](https://github.com/natsumeaurlia/Tasklog/commit/e789d83c2ea0ef15298da60ee904ddc0d7f3415c))
* **markdown:** draw mermaid code blocks as diagrams ([#64](https://github.com/natsumeaurlia/Tasklog/issues/64)) ([72fe5bd](https://github.com/natsumeaurlia/Tasklog/commit/72fe5bdb053189ffe6377bb05d33293bc7053baa))


### Bug Fixes

* **cli:** keep `tasklog deploy` on the Worker it looked up, and tell a Tasklog install by its tables ([#66](https://github.com/natsumeaurlia/Tasklog/issues/66)) ([5c282c6](https://github.com/natsumeaurlia/Tasklog/commit/5c282c6d9195c0c089c2a6748747d171db0bac4a))
* **dashboard:** keep typed order, focus and IME composition in the filters ([#78](https://github.com/natsumeaurlia/Tasklog/issues/78)) ([212198d](https://github.com/natsumeaurlia/Tasklog/commit/212198d17db9e8fc00c7e175261da09139fcaddf))
* **deps:** override transitive esbuild and ws to patched versions ([#43](https://github.com/natsumeaurlia/Tasklog/issues/43)) ([7eded7c](https://github.com/natsumeaurlia/Tasklog/commit/7eded7c1a819d0db6b66ed2ced284e70001d02bc))
* **files:** show an uploaded file inline only when its type is safe ([#61](https://github.com/natsumeaurlia/Tasklog/issues/61)) ([efcbaf0](https://github.com/natsumeaurlia/Tasklog/commit/efcbaf0188a28d19d3f537e7758fd97c12574481))
* **filters:** refuse a saved filter for a project that does not exist ([#75](https://github.com/natsumeaurlia/Tasklog/issues/75)) ([dd9330b](https://github.com/natsumeaurlia/Tasklog/commit/dd9330b93494c7c0c75c369822573d576463fdf6))
* **http:** read a JSON body that is not an object as an empty body ([#51](https://github.com/natsumeaurlia/Tasklog/issues/51)) ([424f175](https://github.com/natsumeaurlia/Tasklog/commit/424f175a27de00372610ef05b88b3e118aa7636f))
* **issue-detail:** stop saving an empty comment draft on assigned issues ([#69](https://github.com/natsumeaurlia/Tasklog/issues/69)) ([9344563](https://github.com/natsumeaurlia/Tasklog/commit/93445637f1474841a961d4c9dcebcc9521e7e312))
* **issues:** apply an issue edit and its people lists in one batch ([#52](https://github.com/natsumeaurlia/Tasklog/issues/52)) ([2f97c3e](https://github.com/natsumeaurlia/Tasklog/commit/2f97c3e94bfd0f8c81b8eb5ec11ce6453d959b57))
* **issues:** hide native select in filter fields replaced by searchable box ([#81](https://github.com/natsumeaurlia/Tasklog/issues/81)) ([4231a8b](https://github.com/natsumeaurlia/Tasklog/commit/4231a8b06c4b7b470e53fc1ceb62e6d1b66fdfe0))
* **issues:** list issues in key order for a sort name that every object has ([#84](https://github.com/natsumeaurlia/Tasklog/issues/84)) ([0f39bd1](https://github.com/natsumeaurlia/Tasklog/commit/0f39bd1de2f9b1ccbd40ad27031fb53fba4976ae))
* **lint:** split prefix and suffix anchors in feature-flag env check ([#41](https://github.com/natsumeaurlia/Tasklog/issues/41)) ([f57599d](https://github.com/natsumeaurlia/Tasklog/commit/f57599dc2cac86726b5bf03bc9ff1c965ae0acc0))
* **markdown:** draw a mermaid diagram that holds a control character ([#82](https://github.com/natsumeaurlia/Tasklog/issues/82)) ([bf0a502](https://github.com/natsumeaurlia/Tasklog/commit/bf0a5026d7581e121a86aebb18494967bfefe7ad))
* **markdown:** show a drawn mermaid diagram without its code below ([#68](https://github.com/natsumeaurlia/Tasklog/issues/68)) ([e726d47](https://github.com/natsumeaurlia/Tasklog/commit/e726d474f089c1676dc348fcf4b21bf798d5de2a))
* **recurring:** run a rule after the skipped DST hour east of UTC ([#49](https://github.com/natsumeaurlia/Tasklog/issues/49)) ([e793d1d](https://github.com/natsumeaurlia/Tasklog/commit/e793d1d52e1ce425a576256df448d319bedebc42))
* **security:** check cross-site requests that carry an unusable API key ([#62](https://github.com/natsumeaurlia/Tasklog/issues/62)) ([3e4fcad](https://github.com/natsumeaurlia/Tasklog/commit/3e4fcad686306cff3858d9a0f6daedc693beeb53))
* **security:** keep issue list page index numeric ([#38](https://github.com/natsumeaurlia/Tasklog/issues/38)) ([0c4b41e](https://github.com/natsumeaurlia/Tasklog/commit/0c4b41edbe70f3784689e5e9fc92ffecd820ff41))
* **security:** normalize space settings tab against allowed names ([#42](https://github.com/natsumeaurlia/Tasklog/issues/42)) ([ed6ecaf](https://github.com/natsumeaurlia/Tasklog/commit/ed6ecaf8511a248b118a9463179799fffe4cf917))
* **security:** read inbound email HTML with htmlparser2 instead of regexes ([#40](https://github.com/natsumeaurlia/Tasklog/issues/40)) ([41d409b](https://github.com/natsumeaurlia/Tasklog/commit/41d409b3c0787e3c8ea0fdeae147849e4a1e9c0d))
* **wiki:** keep the tag list in plain page-name order ([#67](https://github.com/natsumeaurlia/Tasklog/issues/67)) ([28229fa](https://github.com/natsumeaurlia/Tasklog/commit/28229faf7d378074cdfb05c3c76954b091342f38))
* **wiki:** keep what was saved as internal out of a guest's history and feeds ([#76](https://github.com/natsumeaurlia/Tasklog/issues/76)) ([3fd6664](https://github.com/natsumeaurlia/Tasklog/commit/3fd66649be233b5be56b33f98bff4c3a964a8821))
* **wiki:** list every wiki page right after its parent ([#63](https://github.com/natsumeaurlia/Tasklog/issues/63)) ([1d60efe](https://github.com/natsumeaurlia/Tasklog/commit/1d60efec177de792f2a9d8570eea536f54a19f30))

## [3.0.0](https://github.com/natsumeaurlia/Tasklog/compare/v2.2.0...v3.0.0) (2026-12-09)


### ⚠ BREAKING CHANGES

* streamline project migration around portable JSON and CSV ([#28](https://github.com/natsumeaurlia/Tasklog/issues/28))

### Features

* **cli:** deploy and update Tasklog with `tasklog deploy` ([#33](https://github.com/natsumeaurlia/Tasklog/issues/33)) ([19659b5](https://github.com/natsumeaurlia/Tasklog/commit/19659b517131b48f035d7b62b151ee9b1716c437))
* **cli:** publish the CLI to npm as tasklog-cli ([#32](https://github.com/natsumeaurlia/Tasklog/issues/32)) ([720a015](https://github.com/natsumeaurlia/Tasklog/commit/720a015a1496d8b2b8d14564e8aef44315f0fcae))
* streamline project migration around portable JSON and CSV ([#28](https://github.com/natsumeaurlia/Tasklog/issues/28)) ([439f4e5](https://github.com/natsumeaurlia/Tasklog/commit/439f4e515b57d3c706d5f02c14032843615e9d3c))

## [2.2.0](https://github.com/natsumeaurlia/Tasklog/compare/v2.1.0...v2.2.0) (2026-12-08)


### Features

* **documents:** add preview toggle switch in editor header ([#22](https://github.com/natsumeaurlia/Tasklog/issues/22)) ([65e8100](https://github.com/natsumeaurlia/Tasklog/commit/65e8100be87b5e6027a0ac41af67a7711552213a))
* inline video preview in Markdown and HTTP Range for attachment downloads ([#25](https://github.com/natsumeaurlia/Tasklog/issues/25)) ([c84f3cf](https://github.com/natsumeaurlia/Tasklog/commit/c84f3cf0c2131e4884ebd9dc4584e8b735207b0e))


### Bug Fixes

* **csp:** remove remaining inline onclick handlers and adopt split-sidepanel-host in issues view ([#26](https://github.com/natsumeaurlia/Tasklog/issues/26)) ([902d626](https://github.com/natsumeaurlia/Tasklog/commit/902d626ef44648c905a6d8d9ee1db3d2e47b0d2e))

## [2.1.0](https://github.com/natsumeaurlia/Tasklog/compare/v2.0.0...v2.1.0) (2026-12-08)


### Features

* add client share, multi-assignees, notification controls, drafts, recurring cron, JP search, and built-in security defense ([#9](https://github.com/natsumeaurlia/Tasklog/issues/9)) ([1d95ae2](https://github.com/natsumeaurlia/Tasklog/commit/1d95ae23af01d4e19655c6a77867478310e0a4ef))

## 2.0.0 (2026-12-08)


### Features

* add a public API reference, the tasklog CLI and an MCP server ([8b6877c](https://github.com/natsumeaurlia/Tasklog/commit/8b6877c3fd2e60ca3ad2bce5bec0f2f079bc206e))
* add enterprise security, D1 optimization, and review fixes ([e180611](https://github.com/natsumeaurlia/Tasklog/commit/e1806118c6d45a55c8e4e0703ea73c5c719c43a2))
* give Tasklog its own look with a white sidebar, lighter badges and no default green ([#6](https://github.com/natsumeaurlia/Tasklog/issues/6)) ([9422094](https://github.com/natsumeaurlia/Tasklog/commit/9422094180ab5170ea2639a8283b5284b75db83e))
* initial Tasklog release ([3fc9b5f](https://github.com/natsumeaurlia/Tasklog/commit/3fc9b5f683831aca5210f6adf4813baee2d68a4d))
* make indigo the default theme ([0c32249](https://github.com/natsumeaurlia/Tasklog/commit/0c322496d276a8afcced8a796c33b9a5f4e72823))
* rebuild Tasklog in TypeScript on Void ([1c486b4](https://github.com/natsumeaurlia/Tasklog/commit/1c486b42ed87f6e26ff78ded89d8f080c53c84a1))
* show uncategorized issues on the project home, and rework the issue list ([14c111e](https://github.com/natsumeaurlia/Tasklog/commit/14c111e633cd6fc9e5a37b229a87e6b82abbf2c4))


### Bug Fixes

* convert webhooks saved under the old JSON format name ([4d26554](https://github.com/natsumeaurlia/Tasklog/commit/4d265545d71d06034ce23af5778fa3bb334bb744))
* keep dashboard project rows the same height on hover ([44f37e2](https://github.com/natsumeaurlia/Tasklog/commit/44f37e2cde896ad74765a74560b5c3fd47768eab))


### Performance Improvements

* code-split views, drop dayjs/woff, batch D1 queries, compact spec, and fix CI ([d836327](https://github.com/natsumeaurlia/Tasklog/commit/d8363274729e2b6be2cc081d92f3449fd6b0ffdb))
