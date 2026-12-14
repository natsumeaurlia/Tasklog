import { defineHandler } from 'void';
import { requireSession } from '#server/auth.ts';
import { diagramRoute } from '#server/diagrams/api.ts';
import { countVotes, setVote } from '#server/diagrams/votes.ts';

export const GET = defineHandler((c) => diagramRoute(c, requireSession(c.get('currentUser'), c.req.raw), countVotes));
export const PUT = defineHandler((c) => diagramRoute(c, requireSession(c.get('currentUser'), c.req.raw), setVote));
