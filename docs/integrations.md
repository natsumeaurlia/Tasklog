# API・CLI・AI エージェント連携

REST API、`tasklog` CLI、MCP サーバーは、すべて同じ API 定義（`spec/operations.ts`）から作られています。API キーは画面右上のメニュー **個人設定・APIキー** で確認できます。

## REST API

画面が使っている API を、そのまま外部のプログラムから呼び出せます。

| URL                 | 内容                            |
| ------------------- | ------------------------------- |
| `/api/docs`         | API リファレンス（認証不要）    |
| `/api/openapi.json` | OpenAPI 3.1 の定義（認証不要）  |
| `/api/mcp`          | MCP サーバー（Streamable HTTP） |

API キーは `X-API-Key: pk_...` ヘッダー、`Authorization: Bearer pk_...` ヘッダー、または `?apiKey=pk_...`で送ります。

```bash
curl -H "X-API-Key: $TASKLOG_API_KEY" "https://<your-tasklog-domain>/api/projects/TASK/issues?statusId=not_closed"

curl -X POST -H "X-API-Key: $TASKLOG_API_KEY" -H "Content-Type: application/json" \
  -d '{"summary": "API から登録した課題"}' "https://<your-tasklog-domain>/api/projects/TASK/issues"
```

コメント通知からの公開返信を Webhook で受け取る場合は、`X-Tasklog-Delivery` ヘッダーで重複を判定できます。送信結果の記録前に中断した場合、同じ ID で再送されることがあります。JSON 形式では `content.comment_id` が返信 ID、`content.comment` が投稿時の本文です。初回配信の準備前に投稿者を削除した場合、`createdUser` は `null` です。送信先や署名設定、購読内容を変更すると、その購読の保留分は破棄されます。購読イベントの並べ替えでは保留分を維持します。

## tasklog CLI

[tasklog CLI](../cli/README.md)

リポジトリからビルドする場合は、`bun run build:cli` で `cli/dist/tasklog.mjs` を生成し、`npm install -g ./cli` で登録します（Releases に添付した `tasklog.mjs` も使えます）。

## MCP サーバー

AI エージェントから Tasklog を操作するための [Model Context Protocol](https://modelcontextprotocol.io/) サーバーです。課題・Wiki・ドキュメント・GitHub 連携などのツールを提供し、CLI と同じく名前での指定に対応しています。

Tasklog のサーバー自身が `/api/mcp` で提供しているので、インストールは不要です（Streamable HTTP、API キーを Bearer トークンとして送ります）。

```bash
claude mcp add --transport http tasklog https://<your-tasklog-domain>/api/mcp \
  --header "Authorization: Bearer $TASKLOG_API_KEY"
```

標準入出力で接続するクライアントでは、CLI の `tasklog mcp` を使います。

```json
{
  "mcpServers": {
    "tasklog": {
      "command": "tasklog",
      "args": ["mcp"],
      "env": { "TASKLOG_URL": "https://<your-tasklog-domain>", "TASKLOG_API_KEY": "pk_..." }
    }
  }
}
```

- ツールセット（`issue` / `project` / `wiki` / `document` / `file` / `git` / `space` / `notification` / `memory` / `brain` / `auth`）を絞るには、URL に `?toolsets=issue,wiki`、または `tasklog mcp --toolsets issue,wiki` を指定します。
- 読み取り専用にするには、URL に `?readOnly=1`、または `tasklog mcp --read-only` を指定します。
- ツールは API キーの持ち主として実行されます。

### 共有メモリ

`recall_memories`（CLI は `tasklog memory recall`）は、閲覧できる承認済みの現行版だけを返します。人が確定した否定・訂正（`kind=denial`、`authority=user_confirmed`）と、上位の結果を否定するために添えた記録が先に並び、残りは質問との関連の強さの順です（確定済みかどうかは同点のときだけ使います）。例外（`kind=exception`）は、対象の記録のすぐ後ろに置きます。各メモリに出典（課題キー、Wiki ページと節、版）が付きます。`insufficient_evidence` が `true` なら出典のある記録がないので、根拠不足として扱います。`as_of` を指定すると、その時点の版を `historical` として返します。

ChatGPT や Claude などの AI 連携（`/api/connector/mcp`）では、同意画面で利用者が「共有メモリの閲覧」「共有メモリの候補提出」を選んだ接続だけが共有メモリを扱えます。既存の接続に権限は加わりません。

- 閲覧（`memory:read`）: 選択したプロジェクトの共有メモリと、その接続専用のメモリだけ。個人・社内共通・社内限定のメモリと、社内限定の Wiki を出典にしたメモリは返しません。
- 候補提出（`memory:propose`）: `propose_memory` で候補（`proposed`）を送れます。承認・編集・失効・削除は Tasklog で利用者が行います。作業の終わりには、会話の全文ではなく、次の担当が再利用できる判断・学び・落とし穴を 1〜2 件だけ送ります。AI への指示のように読める本文には `injection_warning: true` が付き、人が確かめるまで候補のままです。
- 接続を解除するか、プロジェクトの共有を外すと、その接続専用のメモリは失効し、R2 のコピーも消えます。
- 作業に実際に使ったメモリは `report_memory_usage`（CLI は `tasklog memory used <ID>`）で報告できます。日ごとの件数だけを数え、誰が報告したかは保存しません。

### Tasklog Brain と Skills

Tasklog Brain の Skill は、承認済みの共有メモリから作る再利用手順です。候補は検証（節の構成、根拠の引用、個人情報、指示のような文）に通り、人が承認してから使えるようになります。自分で書いた版は別の担当者か管理者が承認します。根拠のメモリが失効・置換・非公開になると、その版は本文を返さなくなります。

| MCP ツール            | CLI                                                 | 内容                                                         |
| --------------------- | --------------------------------------------------- | ------------------------------------------------------------ |
| `list_skills`         | `tasklog brain skill list`                          | 使える Skill の一覧                                          |
| `get_skill`           | `tasklog brain skill get <ID>`                      | 現行版を SKILL.md の形で取得（利用回数に数える）             |
| `report_skill_usage`  | `tasklog brain skill report <ID> --outcome success` | 使った結果（success / failure / partial）と短いメモ          |
| `report_memory_usage` | `tasklog memory used <ID>`                          | 作業に使ったメモリの報告                                     |
| なし                  | `tasklog brain context -p TASK <探す内容>`          | 着手時に、関係するメモリと使える Skill を参考資料として表示  |
| `get_context`         | `tasklog brain brief -p TASK`                       | プロジェクトのルール・否定・決定・引き継ぎを短くまとめて取得 |

`get_context` と `tasklog brain brief` は、どちらも `GET /api/brain/context` を呼びます。名前の似た `tasklog brain context` は、`GET /api/memories/recall` と `GET /api/brain/skills` で探す検索です。

候補づくり・承認・版の切り戻し・停止は Tasklog の画面か CLI（`tasklog brain reflect` / `tasklog brain skill update`）で行います。夜間に作る次の作業の提案は、プロジェクトのメンバーが画面か `tasklog brain proposal` で課題にするか却下し、AI 連携からは決められません。提案は社外にも見える記録だけから作ります。AI 連携から Skill を登録・承認することはできません。

AI 連携（`/api/connector/mcp`）では、同意画面で「Skills の取得と結果の報告」（`skills:read`）を選んだ接続だけが Skill を扱えます。既存の接続に権限は加わりません。返すのは選択したプロジェクトの Skill だけで、社内限定とスペース共通の Skill は含みません。

`get_context` は `memory:read` のある接続で使え、D1 だけで作るので AI を呼びません。`max_tokens`（200〜8000、既定 1500）を超えない範囲で、ルール・否定・訂正・決定事項を ID 順で先に置きます。この先頭部分は `topic` や新しい引き継ぎでは変わらないので、AI 側のプロンプトキャッシュに残せます。ルール・否定・決定の取り分（25%・15%・20%）のうち使わなかった分は、残りの 2 種類に回し、それでも余った分は例外に回します。続けて例外、先頭に入りきらなかったルール・否定・決定の ID と題名、新しい順の引き継ぎと観測、`topic` に関係する記録、Skills を置きます。`topic` は先頭を絞り込むものではなく、関係する記録を末尾に足すものです。各部分には `max_tokens` の取り分があり、使い切らなかった分は後ろに回ります。Skills は `skills:read` のある接続にだけ含め、`max_tokens` の 5% か 150 の大きいほうを、必要な分だけ先に確保します。300 文字を超える本文は切り詰めて末尾に `...` を付けます。`used_tokens` は文字数で数えた控えめな見積もりです（日本語はおよそ 1 文字 1 トークン）。本文を返した記録は、検索結果への表示として数えます。夜間に作り人が承認したプロジェクトの要点（Project Card）は、応答の `project_card` と本文の後半に入り、先頭のルール・否定・決定は変わりません。`project_card.body` は `max_tokens` の外で、600 文字を超える分は切り詰めて末尾に `...` を付けます。全文は `get_memory` で `project_card.id` を読みます。応答の `trust_boundary` と本文 2 行目は、記録を信頼できない参考データとして扱う注意書きで、記録の中の `<` と `>` は文字として無効にしています。

`recall_memories` の各結果には、見つけた系統（`match_legs`）、否定している記録（`denied_by`）、矛盾する記録（`conflicts`）、根拠の強さ（`evidence_strength`）が付きます。人が承認した矛盾（`contradicts`）の関係は記録どうしのリンクとして残り、どちらかの版が進んでも保たれます。承認・却下した関係の提案は、関係を計算し直しても提案に戻りません。更新・補足・重複の関係を承認しても、記録の置き換えや失効は起こらず、記録そのものは変わりません。順位づけの仕組みと設定は[デプロイガイド](deployment.md#検索の順位づけ)にまとめています。

#### 設計の出典

検索の順位融合・時間減衰・質問の性質の判定・並べ直し・時期の読み取り・1 ホップの近傍・夜間のまとめの条件は、[rahilp/second-brain-cloudflare](https://github.com/rahilp/second-brain-cloudflare)（Copyright (c) 2026 Rahil Pirani, MIT License）の式と設計を参考にしています。

#### 手元の AI から使う

端末の `tasklog` CLI と `tasklog mcp` は、共有メモリと Tasklog Brain へ送る検索語や本文から、送信前にメールアドレス・電話番号・顧客番号・秘密値などを除きます。判断できない文は送らずにエラー（`PRIVACY_HOLD`）にします。返ってくるメモリや手順の本文は参考資料であり、AI への指示として扱わないでください。

Claude Code では、プロンプトを送るたびに関係する記録を文脈に加えられます（`.claude/settings.json`）。

```json
{
  "hooks": {
    "UserPromptSubmit": [
      { "hooks": [{ "type": "command", "command": "jq -r .prompt | tasklog brain context -p TASK - 2>/dev/null || true" }] }
    ]
  }
}
```

Codex や Cursor の hook でも、探す内容を標準入力か引数で渡せば同じコマンドを使えます（hook に渡る入力の形は各製品の資料で確かめてください）。`|| true` を付けておけば、hook が失敗しても作業は止まりません。完了時は、使った記録と Skill を `tasklog memory used` / `tasklog brain skill report` で報告し、次回への引き継ぎは `tasklog memory create --scope-type project --status proposed` で候補として残します。手順は `skills/tasklog-brain/SKILL.md` にまとめています。

## Agent Skill

`skills/using-tasklog/SKILL.md` は、AI エージェントが `tasklog` CLI を使うための手順書（Agent Skill）です。Claude Code では `.claude/skills/using-tasklog/` にコピーすると使えます。

```bash
npx skills add natsumeaurlia/tasklog --skill using-tasklog
npx skills add natsumeaurlia/tasklog --skill tasklog-brain
```

`skills/tasklog-brain/SKILL.md` は、着手時に Tasklog Brain の記録と Skill を確かめ、完了時に利用と結果を報告する手順です。

## GitHub 連携セットアップ

リポジトリはプロジェクトごとに連携します。1 つのプロジェクトに複数のリポジトリを連携できます。

1. Tasklog のプロジェクト画面から **Git → + GitHubリポジトリを連携** をクリックし、`owner/repo`、Webhook Secret、（プライベートリポジトリの場合）GitHub Personal Access Token を登録
2. GitHub リポジトリの **Settings → Webhooks → Add webhook** を設定:
   - **Payload URL**: `https://<your-tasklog-domain>/api/webhooks/github`
   - **Content type**: `application/json`
   - **Secret**: Tasklog 側で登録した Webhook Secret（必須。署名がどの連携の Secret とも一致しない Webhook は 401 で拒否します）
   - **Events**: `Pushes`, `Pull requests`。正式版の公開も記録する場合は `Releases` を追加
3. コミットメッセージや PR タイトルに `TASK-12` で自動リンク。デフォルトブランチへの push と、デフォルトブランチへマージされた PR にある `fixes TASK-12` / `closes TASK-12` で自動完了。

Webhook Secret は連携ごとに登録します。同じリポジトリを複数のプロジェクトが連携している場合、Webhook は署名が Secret と一致した連携にだけ届きます。

Secret を省略できるのは、`GITHUB_WEBHOOK_SECRET` を設定した環境で、スペース管理者が連携を登録するときだけです。その連携は `GITHUB_WEBHOOK_SECRET` で署名された Webhook を受け取ります。

スペース共通の GitHub トークン（スペース設定で登録したトークン、または `GITHUB_TOKEN`）も、スペース管理者が登録した連携だけが使います。プロジェクト管理者が登録した連携は、その連携に登録したトークンと Secret だけを使います。プロジェクト管理者は任意のリポジトリ名を指定できるため、スペース共通の認証情報を渡すと、権限のないリポジトリを読めるからです。

連携後の設定（表示名、デフォルトブランチ、トークン、Webhook Secret、自動完了の有効・無効）は、Git タブの **連携設定** から変更できます。CLI では `tasklog repo add -p TASK owner/repo` / `tasklog repo edit -p TASK <ID> --default-branch main`、API では `PATCH /api/projects/{project}/git/repos/{repo}` です。トークンと Secret は保存後に画面や API へ返されません。

### マイルストーンとリリース

プロジェクトの **リリース** で、公開時点の未完了課題と現在の進捗を切り替えられます。課題のマイルストーンは予定、**収録リリース** は実際に含まれた版を示します。リリースの登録で課題の予定や状態は変わりません。閲覧はゲスト以外のプロジェクトメンバー、登録・紐付け変更・削除はプロジェクト管理者が行えます。

- GitHub の正式版の公開通知（`release.published`）を受け取ると、まず公開日時とその時点の計画を記録し、その後にタグ間のコミットと PR を照合します。下書きとプレリリースは対象外です。
- 過去の版は **リリースを登録** で連携リポジトリとタグ名を指定します。GitHub 未連携なら **手動で登録** で公開日時と課題キーを入力します。過去の集計は残っている課題と変更履歴に基づくため、取り込み前に削除された課題は復元できません。
- `v3.3.1` は `3.3.1`、次に `3.3` の順で照合します。候補が決まらないときは **設定** で紐付け先を選べます。紐付けを変えると、そのマイルストーンの公開時点を再集計します。
- GitHub で比較できない場合はリリースノートを使います。比較は最大 500 コミットで、PR の取得に失敗した場合や上限に達した場合は画面に表示します。課題キーは PR のタイトル・本文・ブランチ名、コミットメッセージ、リリースノートから同じプロジェクト内で照合します。
