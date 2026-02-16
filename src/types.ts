export interface AzdoConfig {
  org: string;
  project: string;
  baseUrl: string;
}

export interface UserProfile {
  id: string;
  displayName: string;
  emailAddress: string;
  publicAlias: string;
}

export interface AzdoOrganization {
  accountId: string;
  accountName: string;
  accountUri: string;
}

export interface AzdoProject {
  id: string;
  name: string;
  state: string;
  description?: string;
}

export interface GitRepository {
  id: string;
  name: string;
  url: string;
  defaultBranch?: string;
  project: { id: string; name: string };
}

export interface PullRequest {
  pullRequestId: number;
  title: string;
  description?: string;
  status: "active" | "completed" | "abandoned" | "all";
  createdBy: IdentityRef;
  creationDate: string;
  closedDate?: string;
  sourceRefName: string;
  targetRefName: string;
  mergeStatus?: string;
  isDraft: boolean;
  lastMergeSourceCommit?: { commitId: string };
  reviewers: Reviewer[];
  repository: { id: string; name: string };
  url: string;
}

export interface IdentityRef {
  id: string;
  displayName: string;
  uniqueName: string;
  imageUrl?: string;
}

export interface Reviewer {
  id: string;
  displayName: string;
  uniqueName: string;
  vote: ReviewVote;
  isRequired: boolean;
  hasDeclined: boolean;
  imageUrl?: string;
}

//  10 = approved, 5 = approved with suggestions, 0 = no vote,
// -5 = waiting for author, -10 = rejected
export type ReviewVote = 10 | 5 | 0 | -5 | -10;

export interface CommentThread {
  id: number;
  status: string;
  comments: Comment[];
  threadContext?: {
    filePath: string;
    rightFileStart?: { line: number; offset: number };
    rightFileEnd?: { line: number; offset: number };
  };
  isDeleted: boolean;
  publishedDate: string;
  lastUpdatedDate: string;
}

export interface Comment {
  id: number;
  parentCommentId: number;
  author: IdentityRef;
  content: string;
  publishedDate: string;
  lastUpdatedDate: string;
  commentType: string;
  isDeleted: boolean;
}

// ── Iteration & file-change types ─────────────────────────────────────

export interface Iteration {
  id: number;
  sourceRefCommit: { commitId: string };
  targetRefCommit: { commitId: string };
  createdDate: string;
}

export interface IterationChange {
  changeId: number;
  item: { objectId: string; originalObjectId?: string; path: string };
  changeType: number; // bitmask: 1=add, 2=edit, 8=delete, 16=rename
  originalPath?: string;
}

export const ChangeType = { Add: 1, Edit: 2, Delete: 8, Rename: 16 } as const;

export interface ListResponse<T> {
  count: number;
  value: T[];
}

export interface SavedOrg {
  org: string;
  authType: "pat" | "oauth";
  accountLabel?: string;
}

export interface AccountContext {
  accountLabel: string;
  accountId: string;
  org: string;
  project: string;
}
