export const EMOJI = {
  thumbsUp: '\u{1F44D}',
  checking: '\u{23F3}',
  revise: '\u{1F504}',
  done: '\u{2705}',
  thanks: '\u{1F64F}',
} as const;

export const REACTIONS = {
  [EMOJI.thumbsUp]: '了解',
  [EMOJI.checking]: '確認中',
  [EMOJI.revise]: '要修正',
  [EMOJI.done]: '対応済み',
  [EMOJI.thanks]: 'ありがとう',
} as const;

export type Reaction = keyof typeof REACTIONS;
export type CommentReaction = { emoji: Reaction; user_name: string; mine: number };
export const isReaction = (value: unknown): value is Reaction => typeof value === 'string' && Object.hasOwn(REACTIONS, value);
