import { and, count, eq, notExists, sql } from 'drizzle-orm';
import { orm } from './orm.ts';
import { documents } from './schema.ts';

// Deleting a document deletes everything below it (ON DELETE CASCADE). The check is part of the DELETE, so nothing
// can move under the document in between. False when something below is someone else's.
export async function deleteAsGuest(d1: D1Database, docId: number, userId: number): Promise<boolean> {
  const db = orm(d1);
  const seed = db.select({ id: documents.id, created_by: documents.created_by }).from(documents).where(eq(documents.parent_id, docId));
  // Drizzle has no WITH RECURSIVE, but SQLite runs a WITH that reads its own name as recursive: `self` is that name.
  const self = db.$with('below').as(seed);
  const below = db
    .$with('below')
    .as(
      seed.union(
        db.select({ id: documents.id, created_by: documents.created_by }).from(documents).innerJoin(self, eq(documents.parent_id, self.id))
      )
    );
  const { meta } = await db
    .delete(documents)
    .where(
      and(
        eq(documents.id, docId),
        notExists(
          db
            .with(below)
            .select({ one: sql`1` })
            .from(below)
            .where(sql`${below.created_by} IS NOT ${userId}`)
        )
      )
    )
    .run();
  return meta.changes > 0;
}

// A parent must be in the project, and not the document or one below it, which would cut the branch off the tree.
export async function parentProblem(d1: D1Database, projectId: number, parentId: number, docId = 0): Promise<string | null> {
  const db = orm(d1);
  const seed = db
    .select({ id: documents.id, parent_id: documents.parent_id })
    .from(documents)
    .where(and(eq(documents.id, parentId), eq(documents.project_id, projectId)));
  // Recursive in the same way as `below` in deleteAsGuest.
  const self = db.$with('above').as(seed);
  const above = db
    .$with('above')
    .as(
      seed.union(
        db.select({ id: documents.id, parent_id: documents.parent_id }).from(documents).innerJoin(self, eq(documents.id, self.parent_id))
      )
    );
  const row = await db
    .with(above)
    .select({ found: count(), loop: sql<number | null>`sum(${above.id} = ${docId})` })
    .from(above)
    .get();
  if (!row?.found) return '親ドキュメントが見つかりません';
  if (row.loop) return 'ドキュメントを自分自身やその配下の下には移動できません';
  return null;
}
