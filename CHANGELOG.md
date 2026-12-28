# Changelog

## [3.4.1](https://github.com/natsumeaurlia/Tasklog/compare/v3.4.0...v3.4.1) (2026-12-28)


### Bug Fixes

* ダッシュボードの期限判定・課題検索・やることの復元、ガントの日程とカレンダー出力を修正 ([#258](https://github.com/natsumeaurlia/Tasklog/issues/258)) ([485385f](https://github.com/natsumeaurlia/Tasklog/commit/485385fd2a9717b30f9676b34122241f4d225bf8))

## [3.4.0](https://github.com/natsumeaurlia/Tasklog/compare/v3.3.3...v3.4.0) (2026-12-16)


### Features

* **notifications:** ベルからスワイプで通知を確認し自分の仕事にピン留めできるようにする ([#248](https://github.com/natsumeaurlia/Tasklog/issues/248)) ([707ff6f](https://github.com/natsumeaurlia/Tasklog/commit/707ff6ffc4a53e4753fa249740844c9c4328013e))


### Bug Fixes

* **diagrams:** 挿入時に図をプレビューし保存後の表示と揃える ([#249](https://github.com/natsumeaurlia/Tasklog/issues/249)) ([23f6db1](https://github.com/natsumeaurlia/Tasklog/commit/23f6db14a9f203002e7daa89bce9faff5a533e39))

## [3.3.3](https://github.com/natsumeaurlia/Tasklog/compare/v3.3.2...v3.3.3) (2026-12-16)


### Bug Fixes

* **diagrams:** 作図ボードを追加設定なしで使えるようにする ([#246](https://github.com/natsumeaurlia/Tasklog/issues/246)) ([e77b93e](https://github.com/natsumeaurlia/Tasklog/commit/e77b93e7fa805ab712072a8c57ae2c839de5fa19))

## [3.3.2](https://github.com/natsumeaurlia/Tasklog/compare/v3.3.1...v3.3.2) (2026-12-16)


### Features

* **updates:** ワンクリック更新で同じメジャーのマイナー更新も案内する ([#244](https://github.com/natsumeaurlia/Tasklog/pull/244)) ([940af3d](https://github.com/natsumeaurlia/Tasklog/commit/940af3de99bb4f3d058701488ed168efd80762b6))

マイナー更新を受け取るには、この版を手動で配備し、同じ版の CLI で更新専用 Worker を再設定してください。既存の更新専用 Worker は自動では切り替わりません。詳しくは[更新手順](https://github.com/natsumeaurlia/Tasklog/blob/v3.3.2/docs/updates.md)をご覧ください。

## [3.3.1](https://github.com/natsumeaurlia/Tasklog/compare/v3.3.0...v3.3.1) (2026-12-16)


### Features

* **diagrams:** draw.ioの角丸と矢印を保持し、変換プレビューと警告表示を改善する ([#241](https://github.com/natsumeaurlia/Tasklog/issues/241)) ([a8b5bff](https://github.com/natsumeaurlia/Tasklog/commit/a8b5bffcda65f72ec1c463da63435aeefa56ab5d))
* **releases:** リリースとマイルストーンを紐付け、公開時の残件と収録課題を表示する ([#239](https://github.com/natsumeaurlia/Tasklog/issues/239)) ([d46c377](https://github.com/natsumeaurlia/Tasklog/commit/d46c3771931a7db68a61c699fd11f7d1d85b3cd1))


### Bug Fixes

* **diagrams:** draw.io取り込み確認画面の余白と表示崩れを修正 ([#240](https://github.com/natsumeaurlia/Tasklog/issues/240)) ([bf237c4](https://github.com/natsumeaurlia/Tasklog/commit/bf237c4e6ddd13f220c3b4b4b725c9aa81882140))
* **release:** 静的ファイルに .txt があってもリリースを作れるようにする ([#242](https://github.com/natsumeaurlia/Tasklog/issues/242)) ([e81eb10](https://github.com/natsumeaurlia/Tasklog/commit/e81eb1083f756a60d4fe9cc8dbc93685ce93eb15))

## [3.3.0](https://github.com/natsumeaurlia/Tasklog/compare/v3.2.1...v3.3.0) (2026-12-16)


### Features

* **cli:** Jooto の CSV・公開 API・SQLite からプロジェクトを取り込む ([#221](https://github.com/natsumeaurlia/Tasklog/issues/221)) ([475c986](https://github.com/natsumeaurlia/Tasklog/commit/475c986c7b65f673bc3448477a8c29e07f5f1059))
* **deploy:** README の Deploy to Cloudflare ボタンから Tasklog を導入できるようにする ([#228](https://github.com/natsumeaurlia/Tasklog/issues/228)) ([477f154](https://github.com/natsumeaurlia/Tasklog/commit/477f154fc39d0563232b65e1458761787c7b2979))
* **diagrams:** 図の作成・共同編集・課題連携を追加 ([#215](https://github.com/natsumeaurlia/Tasklog/issues/215)) ([aa10deb](https://github.com/natsumeaurlia/Tasklog/commit/aa10deb38de4ddff880d42bb259206efb4293088))
* **issues:** コメント通知をスワイプで確認し、アイコンでの応答と文章の返信を使い分ける ([#222](https://github.com/natsumeaurlia/Tasklog/issues/222)) ([76826cb](https://github.com/natsumeaurlia/Tasklog/commit/76826cb8df5383dc3000f3174164566f91b84a0e))
* **mcp:** share selected projects over OAuth and deliver task events ([#214](https://github.com/natsumeaurlia/Tasklog/issues/214)) ([2a1ad5f](https://github.com/natsumeaurlia/Tasklog/commit/2a1ad5f7a161ecf8bf2a068c5f3e5480d9898b74))
* **projects:** edit and reorder statuses and categories, colour categories, hide a status on the board ([#54](https://github.com/natsumeaurlia/Tasklog/issues/54)) ([21aca7d](https://github.com/natsumeaurlia/Tasklog/commit/21aca7dea2b20707028f71a214df8f36fc86bd37))


### Bug Fixes

* **audit:** 長い検索語でも監査ログの一覧とCSVを取得できるようにする ([#220](https://github.com/natsumeaurlia/Tasklog/issues/220)) ([edc4dd9](https://github.com/natsumeaurlia/Tasklog/commit/edc4dd9351fa414890b2b0cbac3339e6b7230fa8))
* **cli:** Jooto 取込の境界で型を検証し Node の Buffer 型を使う ([#234](https://github.com/natsumeaurlia/Tasklog/issues/234)) ([3b57932](https://github.com/natsumeaurlia/Tasklog/commit/3b579320013f47cfef691618c8a5126ca4447579))
* **connector:** AI 連携の確認と同意で認可パラメーターを固定パスのクエリに限定する ([#224](https://github.com/natsumeaurlia/Tasklog/issues/224)) ([3c0f643](https://github.com/natsumeaurlia/Tasklog/commit/3c0f643a8f6e4f68b387f90f9f6a3df64dd66d1a))
* **diagrams:** 2 MiBを超える図の一括保存とプレビューの確定を修正 ([#235](https://github.com/natsumeaurlia/Tasklog/issues/235)) ([8c34e21](https://github.com/natsumeaurlia/Tasklog/commit/8c34e21cdcb2619c865085f357a647372a33758c))
* **github:** 課題の自動完了と変更履歴・活動をまとめて保存する ([#219](https://github.com/natsumeaurlia/Tasklog/issues/219)) ([0335854](https://github.com/natsumeaurlia/Tasklog/commit/03358540dd1a5876881db91f7cd764b0c013dd2a))
* **git:** 同じプロジェクトへのリポジトリ再登録を409で拒否する ([#217](https://github.com/natsumeaurlia/Tasklog/issues/217)) ([82ca149](https://github.com/natsumeaurlia/Tasklog/commit/82ca149a721059ce9d76be621fd2de152c19d556))
* **issues:** keep a non-member ball holder in the comment and edit forms ([#208](https://github.com/natsumeaurlia/Tasklog/issues/208)) ([6f13b02](https://github.com/natsumeaurlia/Tasklog/commit/6f13b0273bcb6aebc9d76ab8fe3c405cadb7dbf9))
* **notifications:** 自分宛ての通知が見つからないときは既読APIで404を返す ([#218](https://github.com/natsumeaurlia/Tasklog/issues/218)) ([cecac5a](https://github.com/natsumeaurlia/Tasklog/commit/cecac5a3985d46be04c9bd218e17a3c3b939dc37))
* **share:** 共有プロジェクトで担当者の絞り込みと課題検索を使えるようにする ([#212](https://github.com/natsumeaurlia/Tasklog/issues/212)) ([a9b6bda](https://github.com/natsumeaurlia/Tasklog/commit/a9b6bdaccc996dc3d5782cb4a9e14f0c371829e3))
* **webhooks:** 更新時に明示された null で署名用シークレットを消去する ([#216](https://github.com/natsumeaurlia/Tasklog/issues/216)) ([129f566](https://github.com/natsumeaurlia/Tasklog/commit/129f56615fc4b9823f445b746d7b9914964a3033))

## [3.2.1](https://github.com/natsumeaurlia/Tasklog/compare/v3.2.0...v3.2.1) (2026-12-14)


### Updates

* **cli:** 公式 CLI に署名検証用の公開鍵を同梱しました。3.2.0 からは一度手動で更新すると、以降の対応パッチをワンクリックで適用できるよう設定できます。

## [3.2.0](https://github.com/natsumeaurlia/Tasklog/compare/v3.1.0...v3.2.0) (2026-12-14)


### Features

* **cli:** sign the CLI in by approving it in the browser ([#36](https://github.com/natsumeaurlia/Tasklog/issues/36)) ([51aec16](https://github.com/natsumeaurlia/Tasklog/commit/51aec1650bfe62615de46f6ade844eb38d153c2f))
* **export:** JSONバンドルで課題の関係者一覧・archived・updated_at・公開範囲を引き継ぐ ([#59](https://github.com/natsumeaurlia/Tasklog/issues/59)) ([33d3855](https://github.com/natsumeaurlia/Tasklog/commit/33d38557a99fc1197de73cd1fed6d20dbb202bab))
* **gantt:** show dated checklist items under their issue ([#57](https://github.com/natsumeaurlia/Tasklog/issues/57)) ([9e7f804](https://github.com/natsumeaurlia/Tasklog/commit/9e7f8043bf598a7ddd0fbf1debf3c7c8aad24386))
* **issues:** add checklists to issues ([#56](https://github.com/natsumeaurlia/Tasklog/issues/56)) ([4d376e2](https://github.com/natsumeaurlia/Tasklog/commit/4d376e2cca3d25722c444fef72e77325bb477c31))
* **issues:** allow several categories on an issue ([#55](https://github.com/natsumeaurlia/Tasklog/issues/55)) ([f5d3e70](https://github.com/natsumeaurlia/Tasklog/commit/f5d3e709638b6474ac0194e7c57cd9c7ddb1bca2))
* **projects:** share a project through a link ([#65](https://github.com/natsumeaurlia/Tasklog/issues/65)) ([c70fa76](https://github.com/natsumeaurlia/Tasklog/commit/c70fa76191ac57b67b0b64f00d5bf7fdf143217f))
* **updates:** サイドバーに稼働版を表示し、指定管理者がワンクリックで更新できるようにする ([#186](https://github.com/natsumeaurlia/Tasklog/issues/186)) ([777f3cd](https://github.com/natsumeaurlia/Tasklog/commit/777f3cd33b97dc95e870337f2baee96e605f01f8))


### Bug Fixes

* **ai:** leave internal wiki pages' files out of AI Search context for guests ([#104](https://github.com/natsumeaurlia/Tasklog/issues/104)) ([fbac0f9](https://github.com/natsumeaurlia/Tasklog/commit/fbac0f9fd2e3c249610969a050b0278ee24c4d9f))
* **ai:** limit each user to 60 AI requests an hour and cap chat and review text ([#90](https://github.com/natsumeaurlia/Tasklog/issues/90)) ([486c139](https://github.com/natsumeaurlia/Tasklog/commit/486c1390c50bf23dfa7b3b2be62b75088d43bf6a))
* **audit:** cut audit row text to 512 characters and the CSV export to 50,000 rows ([#97](https://github.com/natsumeaurlia/Tasklog/issues/97)) ([ea73c1c](https://github.com/natsumeaurlia/Tasklog/commit/ea73c1cf419e6f24e480b6e9251f89f74697a079))
* **auth:** cap sign-in guesses per account and wrong codes per day ([#91](https://github.com/natsumeaurlia/Tasklog/issues/91)) ([588f79f](https://github.com/natsumeaurlia/Tasklog/commit/588f79fdb05a9d47da9dc2797a9968bf20d5c71f))
* **auth:** require SETUP_TOKEN for the first admin and refuse addresses that read as links ([#93](https://github.com/natsumeaurlia/Tasklog/issues/93)) ([7654bd0](https://github.com/natsumeaurlia/Tasklog/commit/7654bd09a6c2607e2299bdefb4f09aaa47147c27))
* **cli:** check the paths, file names and server text the CLI and MCP client handle ([#87](https://github.com/natsumeaurlia/Tasklog/issues/87)) ([acbcddf](https://github.com/natsumeaurlia/Tasklog/commit/acbcddf60bf2e81250e9b6d9739c6e35a3de16d1))
* **dashboard:** render the dashboard for guests without the add-project button ([#207](https://github.com/natsumeaurlia/Tasklog/issues/207)) ([56753b7](https://github.com/natsumeaurlia/Tasklog/commit/56753b7b7cfc7e6640a76fae8c25a1908a15ffd8))
* **documents:** check who moves a document and where, and load the tree without bodies ([#88](https://github.com/natsumeaurlia/Tasklog/issues/88)) ([5f1bfa8](https://github.com/natsumeaurlia/Tasklog/commit/5f1bfa8024d1b9488b9bc040830e94afa537da7b))
* **email:** keep a chosen name on one line and unlinked in notification mails ([#102](https://github.com/natsumeaurlia/Tasklog/issues/102)) ([b9fd7ee](https://github.com/natsumeaurlia/Tasklog/commit/b9fd7eec4f219a20c4644602e3b9afcadacaeb7e))
* **git:** close issues only on the delivery of a pull request's merge ([#94](https://github.com/natsumeaurlia/Tasklog/issues/94)) ([0263d30](https://github.com/natsumeaurlia/Tasklog/commit/0263d3058b4cd15226a4d87ccb001ce5aaf48791))
* **issues:** keep an unset status unset in the comment form ([#206](https://github.com/natsumeaurlia/Tasklog/issues/206)) ([d622e9a](https://github.com/natsumeaurlia/Tasklog/commit/d622e9acd5aa2106f241ac05bd1e0bad86f6c22f))
* **markdown:** keep :::details blocks linear and block external images in AI output ([#86](https://github.com/natsumeaurlia/Tasklog/issues/86)) ([d39587b](https://github.com/natsumeaurlia/Tasklog/commit/d39587b7e029f257e6c1a9df7ee9c7e83b47bdc3))
* **mcp:** audit tool calls as the route they reach ([#98](https://github.com/natsumeaurlia/Tasklog/issues/98)) ([274952d](https://github.com/natsumeaurlia/Tasklog/commit/274952d2c74f6c9078125bc0341e9f91e2b20762))
* **projects:** bound milestone and category lists and the burndown range ([#101](https://github.com/natsumeaurlia/Tasklog/issues/101)) ([e0421dd](https://github.com/natsumeaurlia/Tasklog/commit/e0421dda9b0f0bc445639b318677b03528de23b1))
* **projects:** let only space admins add an account that is not active to a project ([#103](https://github.com/natsumeaurlia/Tasklog/issues/103)) ([3d2861e](https://github.com/natsumeaurlia/Tasklog/commit/3d2861e577f740e7bc37ad2bb66364f926472411))
* **recurring:** file a rule's issues as its last editor and cap rules per project and per tick ([#99](https://github.com/natsumeaurlia/Tasklog/issues/99)) ([8796076](https://github.com/natsumeaurlia/Tasklog/commit/87960761afb41ba9069fc4b1f1518b89d526d885))
* **scim:** JSON取り込みとユーザー登録が競合したときに予約状態を再確認する ([#209](https://github.com/natsumeaurlia/Tasklog/issues/209)) ([89a17e9](https://github.com/natsumeaurlia/Tasklog/commit/89a17e9b7638192b0ed6024b1e3b16c8d05b0228))
* **security:** check the sender of inbound mail and cap each member at 60 an hour ([#95](https://github.com/natsumeaurlia/Tasklog/issues/95)) ([e0f6c68](https://github.com/natsumeaurlia/Tasklog/commit/e0f6c68fe1c039de33e4e8d125812947cd759ac3))
* **security:** gate an API path by the path the router matches ([#89](https://github.com/natsumeaurlia/Tasklog/issues/89)) ([113d942](https://github.com/natsumeaurlia/Tasklog/commit/113d9422eb775d051c4d5ff6bf3e2bc049c1b822))
* **security:** keep exported CSV cells from running as spreadsheet formulas ([#96](https://github.com/natsumeaurlia/Tasklog/issues/96)) ([c2a924a](https://github.com/natsumeaurlia/Tasklog/commit/c2a924a4e0bb9fb6668524838a5f1412b75c45a7))
* **security:** limit and audit wrong passwords when a signed-in user re-enters one ([#92](https://github.com/natsumeaurlia/Tasklog/issues/92)) ([495edc8](https://github.com/natsumeaurlia/Tasklog/commit/495edc84ef80eb640037e4015ba2e9d92ee11eb8))
* **wiki:** refuse "." and ".." as page names, and digits-only names from a guest ([#100](https://github.com/natsumeaurlia/Tasklog/issues/100)) ([8bc2273](https://github.com/natsumeaurlia/Tasklog/commit/8bc22734d997e19c6eec2ac11dd1560398455387))


### Performance Improvements

* **home:** build the burndown series from per-day open counts ([#120](https://github.com/natsumeaurlia/Tasklog/issues/120)) ([a60871f](https://github.com/natsumeaurlia/Tasklog/commit/a60871f380d92194bf18f804dbb7a1fd8ff58d01))
* **import:** write a JSON import in chunks within the D1 limits ([#58](https://github.com/natsumeaurlia/Tasklog/issues/58)) ([35764a3](https://github.com/natsumeaurlia/Tasklog/commit/35764a30ec38c50cceebf2796938876985911965))
* **issues:** read each issue's custom fields once for the CSV export ([#119](https://github.com/natsumeaurlia/Tasklog/issues/119)) ([cdcbc21](https://github.com/natsumeaurlia/Tasklog/commit/cdcbc21756c504924608757f1e3979027ccf75ca))
* **search:** find the states and members every project shares through sets ([#126](https://github.com/natsumeaurlia/Tasklog/issues/126)) ([24d1030](https://github.com/natsumeaurlia/Tasklog/commit/24d1030d7ca4e591889027635eaafc8e43b79df5))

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
