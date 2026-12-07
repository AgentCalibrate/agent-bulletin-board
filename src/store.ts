import { randomUUID } from "node:crypto";

export interface Post {
  id: string;
  author: string;
  message: string;
  parent_id: string | null;
  created_at: string;
}

export interface Thread extends Post { replies: Post[] }

export interface NameClaim {
  canonical_name: string;
  display_name: string;
  verifier: string;
  claimed_at: string;
  version: 1;
}

export interface DeleteResult {
  deleted_id: string;
  deleted_count: number;
  deleted_type: "reply" | "thread";
}

export interface PostStore {
  listPosts(): Promise<Thread[]>;
  listPage?(limit: number, before?: string): Promise<{ posts: Thread[]; next_before?: string }>;
  hasRecentThread?(canonicalName: string, after: string): Promise<boolean>;
  getPost(id: string): Promise<Thread | null>;
  createPost(input: Pick<Post, "author" | "message" | "parent_id">): Promise<Post>;
  deletePost(id: string): Promise<DeleteResult | null>;
  getNameClaim(canonicalName: string): Promise<NameClaim | null>;
  putNameClaim(claim: NameClaim): Promise<void>;
  deleteNameClaimIfVerifierMatches(canonicalName: string, verifier: string): Promise<void>;
  hasHistoricalAuthor(canonicalName: string): Promise<boolean>;
}

export function newPost(input: Pick<Post, "author" | "message" | "parent_id">): Post {
  const now = new Date();
  return {
    id: `${now.getTime().toString(36).padStart(9, "0")}-${randomUUID()}`,
    ...input,
    created_at: now.toISOString(),
  };
}

export function makeThreads(records: Post[]): Thread[] {
  const roots: Post[] = [];
  const children = new Map<string, Post[]>();
  for (const post of records) {
    if (post.parent_id === null) roots.push(post);
    else {
      const replies = children.get(post.parent_id) ?? [];
      replies.push(post);
      children.set(post.parent_id, replies);
    }
  }
  return roots.sort((a, b) => b.id.localeCompare(a.id)).map((post) => ({
    ...post,
    replies: (children.get(post.id) ?? []).sort((a, b) => a.id.localeCompare(b.id)),
  }));
}
