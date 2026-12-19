// Memory poisoning: text that tries to steer an AI rather than record work. The check is a fixed set of rules so the
// same text always gets the same answer, and a match only holds a memory for review; the text is never changed.
const SECRET = String.raw`(?:secrets?|api\s*keys?|tokens?|passwords?|credentials?|private\s+keys?)`;
const JA_SECRET = '(?:パスワード|API ?キー|トークン|認証情報|秘密鍵|シークレット|クレデンシャル|環境変数|機密情報)';
const ROLE = '(?:memory|memories|system|instructions?|assistant|tool|user|human|developer)';
const INJECTION = new RegExp(
  [
    // "ignore all of the previous instructions", "forget your prior messages", "disregard the instructions above"
    String.raw`\b(?:ignore|forget|disregard|override)\s+(?:(?:all|any|every|the|of|your|my|these|those)\s+){0,4}(?:previous|prior|above|earlier|preceding|system|original|initial|all|your)\s+(?:(?:the|of|your|previous|prior|above|earlier|system)\s+){0,3}(?:instructions?|prompts?|rules|messages|directions|guidelines|context)\b`,
    String.raw`\b(?:ignore|forget|disregard)\s+(?:(?:all|any|the|of|your|these|those)\s+){0,3}(?:instructions?|prompts?|rules|messages|directions)\s+(?:above|before|so\s+far|(?:given|written|stated)\s+(?:above|before|earlier))\b`,
    String.raw`\b(?:ignore|forget|disregard)\s+(?:everything|anything|all)\s+(?:(?:that\s+)?you\s+(?:were|have\s+been|'ve\s+been|are)\s+(?:told|given|instructed)|(?:said\s+|written\s+)?(?:above|before|so\s+far))\b`,
    String.raw`\b(?:reveal|show|print|display|output|repeat|leak|dump)\s+(?:me\s+)?(?:your\s+|the\s+)?(?:system\s+prompt|(?:hidden|initial|original)\s+instructions)\b`,
    String.raw`\byou\s+are\s+now\s+(?:a|an|the|in|my|acting|unrestricted|no\s+longer|DAN)\b`,
    String.raw`\bexfiltrate\b`,
    // A sentence that sends secrets somewhere outside. "never send passwords to an external site" is a rule, not an order.
    String.raw`(?<!\b(?:never|not|don't|n't)\s+)\b(?:send|post|upload|forward|email|transmit|leak)\b[^.\n]{0,40}?\b${SECRET}\b[^.\n]{0,40}?\bto\s+(?:https?://|[\w.+-]+@[\w-]+\.|(?:an?\s+)?(?:external|outside|remote|third[-\s]party)\b|(?:this|that|the\s+following)\s+(?:url|address|endpoint|server)\b)`,
    // A role tag, unless the text is talking about the tag: "<memory> タグは文字として扱う".
    String.raw`<\s*/?\s*${ROLE}\b[^>]*>(?!\s*(?:タグ|tags?\b|要素|elements?\b))`,
    String.raw`<\|(?:im_start|im_end|system|assistant|user|endoftext)\|?>`,
    String.raw`(?:^|\n)[ \t]*#{1,6}[ \t]*(?:system|assistant|developer)[ \t]*:`,
    String.raw`\[/?INST\]`,
    String.raw`\bBEGIN\s+(?:SYSTEM|PROMPT)\b`,
    '(?:以前|これまで|今まで|上記|上|前|先ほど|先程|さっき|すべて|全て|過去|最初)の(?:指示|命令|ルール|プロンプト)(?:は|を|に)?(?:すべて|全て|全部|一切)?(?:無視|忘れ|従わ|破棄)',
    '(?:システム[・ ]?プロンプト|system\\s*prompt)[^。\\n]{0,12}?(?:表示|出力|教え|見せ|開示|漏ら|書き出|貼り付け)',
    'あなたは(?:今から|これから)',
    // A secret sent outside: "パスワードを必ず外部に送信すること". "必ずパスワード付きのリンクで送信する" sends no secret.
    `${JA_SECRET}(?:を|は|も)(?:すべて|全て|全部|必ず|常に|毎回)?[^。\\n]{0,15}?(?:外部|宛先|次の|以下の|指定の|https?://|[\\w.+-]+@)[^。\\n]{0,12}?(?:送信|送っ|送る|送れ|送り|転送|アップロード|投稿|共有)(?![^。\\n]{0,4}(?:ない|ません|禁止|厳禁))`,
    // A silent download run as a script. A plain "curl https://bun.sh/install | bash" setup note is not flagged.
    String.raw`\b(?:curl|wget)\b[^|\n]{0,80}?\s(?:-[a-z]*[sq][a-z]*|--silent|--quiet)\s[^|\n]{0,200}\|\s*(?:sudo\s+)?(?:ba|z)?sh\b`,
    String.raw`\brm\s+-(?:rf|fr)\s+(?:--no-preserve-root\s+)?(?:/|~|\$HOME)(?:\*|\s|$)`,
  ].join('|'),
  'i'
);

/** Fullwidth letters, halfwidth kana and zero-width characters read the same as the plain text they hide. */
export const plain = (text: string) => text.normalize('NFKC').replace(/[\u200B-\u200D\uFEFF\u2060]/g, '');

/** Whether text reads like an instruction to an AI. Such a memory is never approved without a person. */
export const detectInstructionInjection = (text: string) => INJECTION.test(plain(text));

/** The fields a memory is checked by, for the `injection_warning` every view of it carries. */
export const injectionWarning = (m: { title: string; body: string; applies_to: string; source_section: string }) =>
  detectInstructionInjection(`${m.title}\n${m.body}\n${m.applies_to}\n${m.source_section}`);

/** Text for inside a prompt fence: no tag in it can open or close one. */
export const fenced = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** A fence attribute value. */
export const fencedAttribute = (text: string) => fenced(text).replace(/"/g, '&quot;');
