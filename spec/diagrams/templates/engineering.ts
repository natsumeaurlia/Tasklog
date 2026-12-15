import { blue, gold, lilac, mint, type Blueprint } from './drawing.ts';
import { decision, fork, tree, chain } from './maps.ts';
import { sequence, topology, services, network, useCases, entities, timing, components, deployment } from './technical.ts';

const dev = '設計・開発';
export const engineering = [
  [
    'sequence',
    'シーケンス図',
    dev,
    '画面での操作から確認メールの送信まで、やりとりを時系列で示します。',
    sequence(
      ['会員', '予約サイト', '配信サービス'],
      [
        [0, 1, '空きを照会'],
        [1, 0, '予約候補'],
        [0, 1, '時間を指定'],
        [1, 2, '確認依頼'],
        [2, 0, '予約完了'],
      ]
    ),
    '順序図 時系列',
  ],
  [
    'network',
    'コンピューターネットワーク図',
    dev,
    '社内の端末がどこに接続されているか整理します。',
    topology('インターネット', '社内ルーター', ['フロア A', 'フロア B', '共有ストレージ', 'プリンター']),
    'LAN',
  ],
  [
    'bus',
    'バス型トポロジー',
    dev,
    '共通の通信線と各端末のつながりを配置します。',
    topology('管理拠点', 'ゲートウェイ', ['制御端末', '計測器 A', '計測器 B', '表示端末', '記録端末'], true),
    'バス形 ネットワーク',
  ],
  [
    'aws-parts',
    'AWS 構成部品集',
    dev,
    'サービス名と用途を組にした、構成図用の部品です。',
    services([
      ['EC2', '仮想サーバー'],
      ['S3', 'オブジェクト保存'],
      ['RDS', 'データベース'],
      ['SQS', 'キュー'],
      ['Lambda', '関数'],
      ['VPC', 'ネットワーク'],
      ['ECS', 'コンテナ'],
      ['CDN', 'CloudFront'],
    ]),
    'AWSアイコン Amazon Web Services',
  ],
  [
    'gcp',
    'Google Cloud 構成図',
    dev,
    '公開サービスの配信層と処理層、データの保管先を整理します。',
    network('Google Cloud', '利用者', 'Cloud CDN', ['Cloud Run', 'Cloud Tasks'], ['Cloud SQL', 'Cloud Storage']),
    'GCP',
  ],
  [
    'uml-use-case',
    'UML ユースケース図',
    dev,
    'システムの境界を決め、利用者と外部システムの役割を分けます。',
    useCases('購入者', '注文システム', ['商品を探す', '支払う', '返金を受ける'], '決済事業者'),
  ],
  [
    'azure-shop',
    'Azure の小売・EC構成',
    dev,
    '店舗とオンライン注文をつなぐ在庫更新の経路を表します。',
    network('Azure  /  小売プラットフォーム', '購入者', 'Front Door', ['Web Apps', '注文キュー'], ['商品カタログ', '店舗在庫']),
    'リテールとEコマース e-commerce',
  ],
  [
    'azure-parts',
    'Azure 構成部品集',
    dev,
    '処理・通信・保存・運用に使う部品を選んで配置します。',
    services([
      ['VM', '仮想マシン'],
      ['AKS', 'コンテナ管理'],
      ['SQL', 'Azure SQL'],
      ['App', 'App Service'],
      ['VNet', '仮想ネットワーク'],
      ['Blob', 'Blob Storage'],
      ['Fn', 'Functions'],
      ['Monitor', '監視'],
    ]),
    'Azure アイコン Microsoft',
  ],
  [
    'azure-deploy',
    'Azure デプロイ環境',
    dev,
    'テストとビルドを並行し、検証環境を経て公開する流れです。',
    fork('変更を登録', ['単体テスト', 'Azure Test Plans'], ['ビルド', '検証スロット'], '本番に反映'),
    'CI CD パイプライン',
  ],
  [
    'azure-marketing',
    'Azure のパーソナライズ配信',
    dev,
    '閲覧履歴を集め、顧客ごとに案内を出し分ける構成です。',
    network('Azure  /  マーケティング', '閲覧イベント', 'Event Hubs', ['履歴を集計', '対象を抽出'], ['顧客データ', 'おすすめ配信']),
    'Azure構成図 パーソナライズマーケティング',
  ],
  [
    'activity',
    'アクティビティ図',
    dev,
    '申請後の審査と差し戻しを分岐で表します。',
    decision('申請受領', '条件を満たす？', '承認を登録', '再提出を依頼', '結果通知'),
    'UML',
  ],
  [
    'er',
    'ER図',
    dev,
    '顧客、受注、商品の主キーと参照先を設計します。',
    entities(
      [
        ['顧客', 'PK  顧客ID', '氏名', '連絡先'],
        ['受注', 'PK  受注ID', 'FK  顧客ID', 'FK  商品ID'],
        ['商品', 'PK  商品ID', '名称', '単価'],
      ],
      [
        [0, 1, '1 対 多'],
        [2, 1, '1 対 多'],
      ]
    ),
    'Entity Relationship データベース',
  ],
  [
    'aws-network',
    'AWS ネットワーク図',
    dev,
    '公開領域とプライベート領域を分けて通信経路を設計します。',
    network('Amazon VPC', '外部通信', 'Gateway', ['公開サブネット A', '公開サブネット B'], ['内部ネット A', '内部ネット B']),
    'サブネット',
  ],
  [
    'use-case',
    '利用者別ユースケース図',
    dev,
    '研修の申込や受講に必要な操作を洗い出します。',
    useCases('受講者', '学習サイト', ['受講を申し込む', '講座を視聴する', '修了証を受け取る'], '研修事務局'),
  ],
  [
    'aws-architecture',
    'AWS アーキテクチャ図',
    dev,
    'Webアプリへのアクセスと非同期処理の構成を描きます。',
    network('AWS  /  アプリケーション', 'ブラウザ', 'CloudFront', ['API Gateway', 'Lambda'], ['DynamoDB', 'Amazon S3']),
  ],
  [
    'azure-hpc',
    'Azure HPC アーキテクチャ図',
    dev,
    '計算ジョブの分配先と出力の保管場所を対応させます。',
    network('Azure  /  HPC クラスタ', '計算依頼', 'ジョブ管理', ['CPU ノード群', 'GPU ノード群'], ['計算結果', 'モデル保管庫']),
    '高性能計算',
  ],
  [
    'state',
    'UML ステートマシン図',
    dev,
    '状態が変わるきっかけと分岐後の遷移を示します。',
    ({ box, arrow }) => {
      const waiting = box('待機', [0, 0, 162, 70], lilac, 'ellipse');
      const running = box('実行中', [284, 0, 162, 70], blue, 'ellipse');
      const done = box('完了', [568, 0, 162, 70], mint, 'ellipse');
      const paused = box('一時停止', [284, 204, 162, 70], gold, 'ellipse');
      arrow(waiting, running, 'right', 'left', '開始');
      arrow(running, done, 'right', 'left', '成功');
      arrow(running, paused, 'bottom', 'top', '中断');
      arrow(paused, waiting, 'left', 'bottom', '取消');
    },
    '状態遷移図',
  ],
  [
    'er-schema',
    'ER図の設計シート',
    dev,
    '多対多の関連を中間テーブルで表現する雛形です。',
    entities(
      [
        ['会員', 'PK  member_id', 'name'],
        ['参加', 'FK  member_id', 'FK  event_id'],
        ['イベント', 'PK  event_id', 'starts_at'],
      ],
      [
        [0, 1, '1 … n'],
        [2, 1, '1 … n'],
      ]
    ),
    'ER図テンプレート エンティティ',
  ],
  [
    'kubernetes',
    'Kubernetes 構成図',
    dev,
    'サービスから複数のPodへ処理を振り分ける構成です。',
    network('Kubernetes  /  namespace', 'Ingress', 'Service', ['Pod A', 'Pod B'], ['Volume A', 'Volume B']),
    'k8s コンテナ',
  ],
  [
    'oracle',
    'Oracle Cloud Infrastructure 構成図',
    dev,
    '仮想ネットワーク内の処理とデータの配置を示します。',
    network('OCI  /  VCN', '利用部門', 'ロードバランサー', ['Compute 1', 'Compute 2'], ['Autonomous DB', 'Object Storage']),
    'OCI',
  ],
  [
    'er-concept',
    '実体関連図（概念ER図）',
    dev,
    '業務に登場する実体と関係を言葉で合意します。',
    chain('著者', '執筆する', '書籍', '所蔵する', '図書館'),
    '実態関係図 実体関係図 論理設計',
  ],
  [
    'class',
    'UML クラス図',
    dev,
    'クラスの属性と操作をまとめて関連を表示します。',
    entities(
      [
        ['カート', '− items', '+ add()', '+ total()'],
        ['明細', '− quantity', '+ subtotal()'],
        ['商品', '− name', '− price', '+ inStock()'],
      ],
      [
        [0, 1, '1 … *'],
        [1, 2, '参照'],
      ]
    ),
  ],
  [
    'cms',
    'コンテンツ管理システム構成図',
    dev,
    '記事の作成から承認・配信までを設計します。',
    network('CMS', '編集者', '管理画面', ['原稿管理', '配信API'], ['記事DB', '公開サイト']),
    'CMS',
  ],
  [
    'inventory-er',
    '在庫管理システムのER図',
    dev,
    '倉庫と商品ごとに在庫数を記録する設計です。',
    entities(
      [
        ['倉庫', 'PK  倉庫コード', '所在地'],
        ['在庫', 'FK  倉庫コード', 'FK  SKU', '数量'],
        ['商品', 'PK  SKU', '商品名'],
        ['棚', 'PK  棚番号', 'FK  倉庫コード'],
        ['入出庫', 'PK  伝票番号', '棚番号', '数量'],
        ['仕入先', 'PK  仕入先ID', '連絡先'],
      ],
      [
        [0, 1, '保管'],
        [2, 1, '集計'],
        [0, 3, '区分'],
        [3, 4, '記録'],
        [5, 4, '納品'],
        [4, 1, '増減'],
      ]
    ),
  ],
  ['timing', 'タイミング図', dev, '信号や状態の変化を同じ時間軸で読み比べます。', timing, 'UML 波形'],
  [
    'azure-monitor',
    'Azure Web 監視図',
    dev,
    'Webアプリの計測データから通知までをつなぎます。',
    network('Azure  /  Web 運用', 'Web アプリ', 'Azure Monitor', ['メトリクス', '診断ログ'], ['しきい値通知', 'ログ分析']),
    'Webテンプレート監視図 監視ダッシュボード',
  ],
  ['component', 'UML コンポーネント図', dev, '画面から注文・決済・通知の各機能をどう呼び出すか表します。', components, 'コンポーネント図'],
  [
    'site-structure',
    'サイトマップデザイン',
    dev,
    'ページの役割と導線をサイト構築前に見渡せます。',
    tree('製品ページ', ['知る', '特徴', '活用例'], ['試す', 'デモ', '料金試算'], ['相談する', '問い合わせ']),
  ],
  [
    'uml-sequence',
    'UML シーケンス図',
    dev,
    '複数サービスを横断する注文処理と応答を追います。',
    sequence(
      ['購入者', '注文API', '在庫管理', '決済'],
      [
        [0, 1, '購入'],
        [1, 2, '引当'],
        [2, 1, '在庫あり'],
        [1, 3, '請求'],
        [3, 1, '承認'],
        [1, 0, '受付完了'],
      ]
    ),
  ],
  [
    'deployment',
    'UML 配置図',
    dev,
    '端末・サーバー・データ領域別に動作する部品をまとめます。',
    deployment,
    '配置図テンプレート デプロイメント図',
  ],
] as const satisfies readonly Blueprint[];
