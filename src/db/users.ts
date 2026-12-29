import { eq, sql } from 'drizzle-orm';
import { db } from './index.ts';
import { users } from './schema.ts';

export async function getOrCreateUser(uid: string, email: string) {
  try {
    const normalizedEmail = String(email ?? '').trim().toLowerCase();

    // 1. Check by UID first
    const byUid = await db
      .select()
      .from(users)
      .where(eq(users.uid, uid))
      .limit(1);
    if (byUid[0]) {
      if (normalizedEmail && byUid[0].email.toLowerCase() !== normalizedEmail) {
        const [updated] = await db
          .update(users)
          .set({ email: normalizedEmail })
          .where(eq(users.id, byUid[0].id))
          .returning();
        return updated ?? byUid[0];
      }
      return byUid[0];
    }

    // 2. Preserve existing account & owned sites when migrating email from Firebase to Supabase
    if (normalizedEmail) {
      const byEmail = await db
        .select()
        .from(users)
        .where(sql`LOWER(${users.email}) = ${normalizedEmail}`)
        .limit(1);
      if (byEmail[0]) {
        const [linked] = await db
          .update(users)
          .set({ uid, email: normalizedEmail })
          .where(eq(users.id, byEmail[0].id))
          .returning();
        return linked ?? byEmail[0];
      }
    }

    // 3. Create new user row
    const result = await db
      .insert(users)
      .values({
        uid,
        email: normalizedEmail || email,
        role: 'user',
      })
      .onConflictDoUpdate({
        target: users.uid,
        set: {
          email: normalizedEmail || email,
        },
      })
      .returning();

    return result[0];
  } catch (error) {
    console.error('Database user upsert failed:', error);
    throw new Error('Failed to synchronize user account.', { cause: error });
  }
}
