// The API and database store the Unicode sequence, including the heart's emoji variation selector.
export const EMOJI = {
  eyes: '\u{1F440}',
  thumbsUp: '\u{1F44D}',
  thanks: '\u{1F64F}',
  celebration: '\u{1F389}',
  heart: '\u2764\uFE0F',
} as const;

export const REACTIONS = {
  [EMOJI.eyes]: '見ました',
  [EMOJI.thumbsUp]: 'いいね',
  [EMOJI.thanks]: 'ありがとう',
  [EMOJI.celebration]: 'お祝い',
  [EMOJI.heart]: 'ハート',
} as const;

export type Reaction = keyof typeof REACTIONS;
export type CommentReaction = { emoji: Reaction; user_name: string; mine: number };

export const isReaction = (value: unknown): value is Reaction => typeof value === 'string' && Object.hasOwn(REACTIONS, value);
