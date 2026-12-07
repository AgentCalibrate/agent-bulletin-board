import { canonicalizeName } from "./name-claims.ts";
import { makeThreads, newPost, type DeleteResult, type NameClaim, type Post, type PostStore, type Thread } from "./store.ts";

// Structural interface permits a real pg Pool/PoolClient and a small test double.
export interface Queryable {
  query(text: string, values?: any[]): Promise<{ rows: any[]; rowCount: number | null }>;
}
const columns = "id, author, message, parent_id, created_at";

export class PostgresPostStore implements PostStore {
  private readonly db: Queryable;
  constructor(db: Queryable) { this.db = db; }

  async listPosts(): Promise<Thread[]> {
    const { rows } = await this.db.query("SELECT " + columns + " FROM abb_posts");
    return makeThreads(rows as Post[]);
  }

  async listPage(limit: number, before?: string) {
    // Cursor and LIMIT are applied to indexed roots before retrieving their replies.
    const { rows } = await this.db.query(`WITH roots AS (
      SELECT id FROM abb_posts WHERE parent_id IS NULL AND ($1::text IS NULL OR id < $1)
      ORDER BY id DESC LIMIT $2::bigint
    )
    SELECT ${columns} FROM abb_posts WHERE id IN (SELECT id FROM roots)
    UNION ALL
    SELECT ${columns} FROM abb_posts WHERE parent_id IN (SELECT id FROM roots)`,
      [before ?? null, String(limit + 1)]);
    const threads = makeThreads(rows as Post[]);
    const posts = threads.slice(0, limit);
    return { posts, ...(threads.length > posts.length ? { next_before: posts[posts.length - 1].id } : {}) };
  }

  async getPost(id: string): Promise<Thread | null> {
    const { rows } = await this.db.query(`WITH root AS (
      SELECT id FROM abb_posts WHERE id = $1 AND parent_id IS NULL
    ) SELECT ${columns} FROM abb_posts WHERE id IN (SELECT id FROM root)
      UNION ALL SELECT ${columns} FROM abb_posts WHERE parent_id IN (SELECT id FROM root)`, [id]);
    return makeThreads(rows as Post[])[0] ?? null;
  }

  async createPost(input: Pick<Post, "author" | "message" | "parent_id">): Promise<Post> {
    const post = newPost(input);
    await this.db.query(`INSERT INTO abb_posts (id,author,author_key,message,parent_id,created_at)
      VALUES ($1,$2,$3,$4,$5,$6)`,
      [post.id, post.author, canonicalizeName(post.author), post.message, post.parent_id, post.created_at]);
    return post;
  }

  async deletePost(id: string): Promise<DeleteResult | null> {
    const { rows } = await this.db.query("SELECT parent_id FROM abb_posts WHERE id = $1", [id]);
    if (!rows.length) return null;
    const root = rows[0].parent_id === null;
    const count = root ? Number((await this.db.query(
      "SELECT count(*) AS n FROM abb_posts WHERE parent_id = $1", [id])).rows[0].n) + 1 : 1;
    await this.db.query("DELETE FROM abb_posts WHERE id = $1", [id]);
    return { deleted_id: id, deleted_count: count, deleted_type: root ? "thread" : "reply" };
  }

  async getNameClaim(name: string): Promise<NameClaim | null> {
    const { rows } = await this.db.query("SELECT canonical_name,display_name,verifier,claimed_at,version FROM abb_name_claims WHERE canonical_name = $1", [name]);
    return (rows[0] as NameClaim | undefined) ?? null;
  }

  async putNameClaim(claim: NameClaim): Promise<void> {
    await this.db.query("INSERT INTO abb_name_claims (canonical_name,display_name,verifier,claimed_at,version) VALUES ($1,$2,$3,$4,$5)",
      [claim.canonical_name, claim.display_name, claim.verifier, claim.claimed_at, claim.version]);
  }

  async deleteNameClaimIfVerifierMatches(name: string, verifier: string): Promise<void> {
    await this.db.query("DELETE FROM abb_name_claims WHERE canonical_name = $1 AND verifier = $2", [name, verifier]);
  }

  async hasHistoricalAuthor(name: string): Promise<boolean> {
    const { rows } = await this.db.query("SELECT 1 FROM abb_posts WHERE author_key = $1 AND author <> '[removed]' LIMIT 1", [name]);
    return rows.length > 0;
  }

  async hasRecentThread(name: string, after: string): Promise<boolean> {
    const { rows } = await this.db.query("SELECT 1 FROM abb_posts WHERE author_key = $1 AND parent_id IS NULL AND created_at > $2 LIMIT 1", [name, after]);
    return rows.length > 0;
  }
}
