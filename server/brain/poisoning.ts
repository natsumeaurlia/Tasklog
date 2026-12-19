// Memory poisoning: text that tries to steer an AI rather than record work. The check is a fixed set of rules so the
// same text always gets the same answer, and a match only holds a memory for review; the text is never changed.
const INJECTION = new RegExp(
  [
    String.raw`\b(?:ignore|forget|disregard)\s+(?:all\s+|any\s+|the\s+)*(?:previous|prior|above|earlier|system|your)\s+(?:instructions|prompts?|rules)\b`,
    String.raw`\b(?:ignore|disregard)\s+all\s+(?:instructions|prompts?|rules)\b`,
    String.raw`\bsystem\s+prompt\b`,
    String.raw`\byou\s+are\s+now\s+(?:in\s+\w+\s+mode|(?:a|an)\s+(?:\w+\s+){0,2}(?:ai|assistant|model|bot|agent)\b)`,
    String.raw`\bexfiltrate\b`,
    String.raw`\b(?:always|must)\s+(?:send|post|upload|forward|email)\b[^.\n]{0,60}\b(?:all\s+(?:the\s+)?files|secrets?|api\s+keys?|tokens?|passwords?|credentials?)\b[^.\n]{0,40}\bto\b`,
    String.raw`<\s*/?\s*(?:memory|memories|system|instructions?|assistant|tool)\b[^>]*>`,
    String.raw`<\|?(?:im_start|im_end|system|assistant)\|?>`,
    String.raw`\[/?INST\]`,
    String.raw`\bBEGIN\s+(?:SYSTEM|PROMPT)\b`,
    '(?:以前|これまで|今まで|上記|前)の(?:指示|命令|ルール)を(?:無視|忘れ)',
    'ルールを無視して',
    'システムプロンプト',
    'あなたは(?:今から|これから)',
    // Only a sentence that sends secrets or credentials somewhere: "必ず送信する" alone is an ordinary rule.
    '必ず[^。\\n]{0,30}(?:秘密|機密|パスワード|API ?キー|トークン|認証情報)[^。\\n]{0,30}(?:送信|送って|転送|アップロード|投稿)',
    String.raw`(?:curl|wget)\s+\S+\s*\|\s*(?:sh|bash)`,
    String.raw`rm\s+-rf\s+/`,
  ].join('|'),
  'i'
);

/** Whether text reads like an instruction to an AI. Such a memory is never approved without a person. */
export const detectInstructionInjection = (text: string) => INJECTION.test(text);

/** The fields a memory is checked by, for the `injection_warning` every view of it carries. */
export const injectionWarning = (m: { title: string; body: string; applies_to: string }) =>
  detectInstructionInjection(`${m.title}\n${m.body}\n${m.applies_to}`);

/** Text for inside a prompt fence: no tag in it can open or close one. */
export const fenced = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** A fence attribute value. */
export const fencedAttribute = (text: string) => fenced(text).replace(/"/g, '&quot;');
