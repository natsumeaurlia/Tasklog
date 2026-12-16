// Use service names as search aliases for ordinary OSS symbols. The AI supplies labels only.
export const iconGroups = ['AWS', 'システム', '開発', '仕事'] as const;
type Preset = [key: string, label: string, aliases: string, group: (typeof iconGroups)[number], color?: string];

export const iconPresets: Preset[] = [
  ['tabler:packages', 'Amazon ECS', 'ecs | elastic container service', 'AWS', '#bb5109'],
  ['tabler:load-balancer', 'ALB / ELB', 'alb | elb | nlb | load balancer | ロードバランサー | 負荷分散', 'AWS', '#7140b6'],
  ['mdi:database', 'Amazon RDS', 'rds aurora リレーショナルDB', 'AWS', '#2657b6'],
  ['mdi:chart-line', 'CloudWatch', 'cloudwatch クラウドウォッチ 監視 ログ', 'AWS', '#b02c67'],
  ['mdi:bucket-outline', 'Amazon S3', 's3 バケット オブジェクトストレージ', 'AWS', '#287244'],
  ['mdi:server', 'Amazon EC2', 'ec2 仮想サーバー', 'AWS', '#bb5109'],
  ['tabler:container', 'AWS Fargate', 'fargate コンテナ', 'AWS', '#bb5109'],
  ['mdi:package-variant-closed', 'Amazon ECR', 'ecr レジストリ イメージ', 'AWS', '#bb5109'],
  ['mdi:aws', 'AWS', 'amazon web services | アマゾン', 'AWS'],
  ['mdi:lambda', 'AWS Lambda', 'lambda ラムダ 関数', 'AWS', '#bb5109'],
  ['mdi:cloud-lock-outline', 'Amazon VPC', 'vpc サブネット subnet', 'AWS', '#7140b6'],
  ['mdi:dns', 'Route 53', 'route53 DNS 名前解決', 'AWS', '#7140b6'],
  ['mdi:earth', 'CloudFront', 'cloudfront CDN', 'AWS', '#7140b6'],
  ['mdi:api', 'API Gateway', 'apigateway APIゲートウェイ', 'AWS', '#7140b6'],
  ['mdi:database-clock', 'DynamoDB', 'dynamodb NoSQL', 'AWS', '#2657b6'],
  ['tabler:message-forward', 'Amazon SQS', 'sqs キュー queue', 'AWS', '#b02c67'],
  ['mdi:shield-key-outline', 'AWS IAM', 'iam 権限 ポリシー', 'AWS'],
  ['mdi:harddisk', 'EBS / EFS', 'ebs efs ボリューム', 'AWS', '#287244'],
  ['mdi:account-circle-outline', 'ユーザー', '利用者 ユーザ ユーザー 顧客 client user クライアント', 'システム'],
  ['tabler:browser', 'ブラウザ', 'ブラウザー browser フロントエンド frontend web画面', 'システム'],
  ['mdi:devices', '端末', 'デバイス device pc パソコン', 'システム'],
  ['tabler:device-mobile', 'スマホ', 'スマートフォン モバイル アプリ mobile', 'システム'],
  ['mdi:server-network', 'サーバー', 'サーバ server ホスト', 'システム'],
  ['tabler:database', 'データベース', 'DB database SQL', 'システム', '#2657b6'],
  ['tabler:api', 'API', 'api バックエンド backend', 'システム'],
  ['mdi:cloud-outline', 'クラウド', 'cloud インターネット internet', 'システム'],
  ['mdi:lan', 'ネットワーク', 'network lan subnet ルーター', 'システム'],
  ['mdi:shield-check-outline', '認証', '認可 auth login ログイン セキュリティ', 'システム'],
  ['mdi:folder-outline', 'ストレージ', 'storage フォルダ 保存 ファイル', 'システム'],
  ['mdi:cached', 'キャッシュ', 'cache', 'システム'],
  ['simple:cloudflare', 'Cloudflare', 'workers クラウドフレア', '開発', '#b44609'],
  ['simple:googlecloud', 'Google Cloud', 'gcp グーグル', '開発'],
  ['tabler:brand-azure', 'Microsoft Azure', 'azure アジュール', '開発'],
  ['simple:docker', 'Docker', 'docker ドッカー', '開発'],
  ['simple:kubernetes', 'Kubernetes', 'k8s eks gke kubernetes', '開発'],
  ['simple:github', 'GitHub', 'github git リポジトリ', '開発'],
  ['simple:gitlab', 'GitLab', 'gitlab', '開発'],
  ['simple:postgresql', 'PostgreSQL', 'postgres postgresql', '開発'],
  ['simple:mysql', 'MySQL', 'mysql', '開発'],
  ['simple:redis', 'Redis', 'redis elasticache', '開発'],
  ['simple:nginx', 'NGINX', 'nginx', '開発'],
  ['simple:nodedotjs', 'Node.js', 'nodejs node.js', '開発'],
  ['simple:python', 'Python', 'python パイソン', '開発'],
  ['simple:react', 'React', 'react リアクト', '開発'],
  ['mdi:robot-outline', 'AI', 'ai llm chatbot チャットボット', '開発'],
  ['mdi:account-group-outline', 'チーム', '組織 社員 メンバー 人 team', '仕事'],
  ['mdi:email-outline', 'メール', 'mail email e-mail 通知 送信 配信', '仕事'],
  ['mdi:calendar-month-outline', 'カレンダー', '予定 日程 calendar 会議', '仕事'],
  ['mdi:format-list-checks', 'タスク', '課題 作業 todo task', '仕事'],
  ['mdi:file-document-outline', '書類', '文書 資料 ドキュメント document', '仕事'],
  ['mdi:office-building-outline', '会社', 'オフィス 企業 事業所 office', '仕事'],
  ['mdi:cart-outline', 'カート', '注文 購入 商品 ショップ cart', '仕事'],
  ['mdi:credit-card-outline', '決済', 'カード 支払 会計 payment', '仕事'],
  ['mdi:truck-outline', '配送', '発送 運送 delivery', '仕事'],
  ['mdi:chat-outline', 'チャット', '会話 メッセージ chat', '仕事'],
  ['mdi:lightbulb-outline', 'アイデア', '電球 提案 発想 idea', '仕事'],
  ['mdi:clipboard-check-outline', '承認', '申請 確認 審査 approve', '仕事'],
];

export const normalizeIconSearch = (value: string) => value.normalize('NFKC').toLowerCase().trim();

const matches = iconPresets.map(([key, label, aliases, , color]) => ({
  key,
  color,
  terms: [label, ...aliases.split(aliases.includes('|') ? '|' : ' ')].map(normalizeIconSearch),
}));

export function architectureIcon(label: string) {
  const value = normalizeIconSearch(label).replace(/^aws\s+(?=\S)/, '');
  const words = new Set(value.split(/[^a-z0-9]+/));
  const exact = matches.find(({ terms }) => terms.includes(value));
  if (exact) return exact;
  // Word boundaries keep "db" out of DynamoDB and "ecs" out of specs.
  return (
    matches.find(({ terms }) => terms.some((term) => /^[a-z0-9]+$/.test(term) && words.has(term))) ??
    matches.find(({ terms }) => terms.some((term) => term.length > 1 && !/^[a-z0-9]+$/.test(term) && value.includes(term)))
  );
}

// Expand common Japanese terms across the entire library, including variants in other packs.
const synonyms: Record<string, string> = {
  データベース: 'database',
  サーバー: 'server',
  サーバ: 'server',
  ユーザー: 'user',
  利用者: 'user',
  顧客: 'user',
  通知: 'bell',
  電話: 'phone',
  メール: 'mail',
  鍵: 'key',
  検索: 'search',
  フォルダ: 'folder',
  ファイル: 'file',
  矢印: 'arrow',
  電球: 'bulb',
  家: 'home',
  ホーム: 'home',
  雲: 'cloud',
  クラウド: 'cloud',
  設定: 'settings',
  カレンダー: 'calendar',
  時計: 'clock',
  場所: 'map',
  ネットワーク: 'network',
  グラフ: 'chart',
  セキュリティ: 'shield',
  コンテナ: 'container',
  スマホ: 'mobile',
  会社: 'building',
  画像: 'image',
  チェック: 'check',
  音楽: 'music',
  パソコン: 'laptop',
  買い物: 'cart',
  チーム: 'group',
};

export function iconSearchMatcher(query: string) {
  const terms = normalizeIconSearch(query)
    .split(/\s+/)
    .filter(Boolean)
    .map((term) => (/^[a-z0-9]{1,3}$/.test(term) ? new RegExp('(?:^|[^a-z0-9])' + term + '(?:$|[^a-z0-9])') : term));
  return (search: string) =>
    terms.every((term) => {
      if (term instanceof RegExp) return term.test(search);
      return search.includes(term) || (Object.hasOwn(synonyms, term) && search.includes(synonyms[term]));
    });
}
