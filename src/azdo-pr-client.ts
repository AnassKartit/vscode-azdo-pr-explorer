import * as https from "https";
import {
  AzdoConfig, AzdoOrganization, AzdoProject, UserProfile,
  GitRepository, PullRequest, CommentThread, Comment, ListResponse,
  Iteration, IterationChange,
} from "./types";

const API_VERSION = "api-version=7.1";

export class AzdoPrClient {
  private config: AzdoConfig;
  private authHeader: string;

  static bearerAuth(token: string): string { return `Bearer ${token}`; }
  static patAuth(pat: string): string { return `Basic ${Buffer.from(":" + pat).toString("base64")}`; }

  constructor(config: AzdoConfig, authHeader: string) {
    this.config = config;
    this.authHeader = authHeader;
  }

  private buildUrl(path: string): string {
    const base = this.config.baseUrl.replace(/\/$/, "");
    const project = encodeURIComponent(this.config.project);
    return `${base}/${project}/_apis/${path}`;
  }

  private request(url: string, accept = "application/json"): Promise<string> {
    return new Promise((resolve, reject) => {
      const req = https.get(
        url,
        {
          headers: {
            Authorization: this.authHeader,
            Accept: accept,
          },
        },
        (res) => {
          if (res.statusCode === 401 || res.statusCode === 403) {
            reject(new Error(`Authentication failed (${res.statusCode}). Try signing out and back in.`));
            return;
          }
          if (res.statusCode === 404) {
            reject(new Error(`Resource not found (404). Check org/project settings.`));
            return;
          }
          if (res.statusCode && res.statusCode >= 300) {
            reject(new Error(`HTTP error ${res.statusCode}: ${res.statusMessage}`));
            return;
          }

          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
          res.on("error", reject);
        }
      );

      req.on("error", (err) => reject(new Error(`Network error: ${err.message}`)));
      req.end();
    });
  }

  private postRequest(url: string, body: string, method = "POST"): Promise<string> {
    return new Promise((resolve, reject) => {
      const parsed = new URL(url);
      const req = https.request(
        {
          hostname: parsed.hostname,
          path: parsed.pathname + parsed.search,
          method,
          headers: {
            Authorization: this.authHeader,
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(body),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf-8");
            if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
              resolve(text);
            } else {
              reject(new Error(`HTTP ${res.statusCode}: ${text}`));
            }
          });
          res.on("error", reject);
        }
      );
      req.on("error", (err) => reject(new Error(`Network error: ${err.message}`)));
      req.write(body);
      req.end();
    });
  }

  // ── PR-specific API methods ─────────────────────────────────────────

  async listRepositories(): Promise<GitRepository[]> {
    const url = this.buildUrl(`git/repositories?${API_VERSION}`);
    const body = await this.request(url);
    const data: ListResponse<GitRepository> = JSON.parse(body);
    return data.value;
  }

  async listPullRequests(
    repoId: string,
    opts: {
      status?: string;
      reviewerId?: string;
      creatorId?: string;
      top?: number;
    } = {}
  ): Promise<PullRequest[]> {
    const params = [API_VERSION];
    if (opts.status) { params.push(`searchCriteria.status=${opts.status}`); }
    if (opts.reviewerId) { params.push(`searchCriteria.reviewerId=${opts.reviewerId}`); }
    if (opts.creatorId) { params.push(`searchCriteria.creatorId=${opts.creatorId}`); }
    params.push(`$top=${opts.top ?? 50}`);
    const url = this.buildUrl(`git/repositories/${repoId}/pullrequests?${params.join("&")}`);
    const body = await this.request(url);
    const data: ListResponse<PullRequest> = JSON.parse(body);
    return data.value;
  }

  async getThreads(repoId: string, prId: number): Promise<CommentThread[]> {
    const url = this.buildUrl(`git/repositories/${repoId}/pullRequests/${prId}/threads?${API_VERSION}`);
    const body = await this.request(url);
    const data: ListResponse<CommentThread> = JSON.parse(body);
    return data.value;
  }

  async createThread(repoId: string, prId: number, content: string): Promise<CommentThread> {
    const url = this.buildUrl(`git/repositories/${repoId}/pullRequests/${prId}/threads?${API_VERSION}`);
    const payload = JSON.stringify({
      comments: [{ parentCommentId: 0, content, commentType: 1 }],
      status: 1,
    });
    const body = await this.postRequest(url, payload);
    return JSON.parse(body);
  }

  // ── Iteration & file-change methods ──────────────────────────────────

  async getIterations(repoId: string, prId: number): Promise<Iteration[]> {
    const url = this.buildUrl(
      `git/repositories/${repoId}/pullRequests/${prId}/iterations?${API_VERSION}`
    );
    const body = await this.request(url);
    const data: ListResponse<Iteration> = JSON.parse(body);
    return data.value;
  }

  async getIterationChanges(repoId: string, prId: number, iterationId: number): Promise<IterationChange[]> {
    const allChanges: IterationChange[] = [];
    let skip = 0;
    const top = 200;

    // Paginate: Azure DevOps defaults to 100 items per page
    while (true) {
      const url = this.buildUrl(
        `git/repositories/${repoId}/pullRequests/${prId}/iterations/${iterationId}/changes`
        + `?$compareTo=0&$top=${top}&$skip=${skip}&${API_VERSION}`
      );
      const body = await this.request(url);
      const data = JSON.parse(body);
      const entries: IterationChange[] = data.changeEntries ?? [];
      if (entries.length === 0) { break; }
      allChanges.push(...entries);
      if (entries.length < top) { break; }
      skip += top;
    }
    return allChanges;
  }

  async getFileContent(repoId: string, filePath: string, commitId: string): Promise<string> {
    const encodedPath = encodeURIComponent(filePath);
    const url = this.buildUrl(
      `git/repositories/${repoId}/items?path=${encodedPath}`
      + `&versionDescriptor.version=${commitId}`
      + `&versionDescriptor.versionType=commit`
      + `&${API_VERSION}`
    );
    return this.request(url, "text/plain");
  }

  async replyToThread(repoId: string, prId: number, threadId: number, content: string): Promise<Comment> {
    const url = this.buildUrl(
      `git/repositories/${repoId}/pullRequests/${prId}/threads/${threadId}/comments?${API_VERSION}`
    );
    const payload = JSON.stringify({
      parentCommentId: 1,
      content,
      commentType: 1,
    });
    const body = await this.postRequest(url, payload);
    return JSON.parse(body);
  }

  async createInlineThread(repoId: string, prId: number, filePath: string, startLine: number, endLine: number, content: string): Promise<CommentThread> {
    const url = this.buildUrl(
      `git/repositories/${repoId}/pullRequests/${prId}/threads?${API_VERSION}`
    );
    const payload = JSON.stringify({
      comments: [{ parentCommentId: 0, content, commentType: 1 }],
      status: 1,
      threadContext: {
        filePath,
        rightFileStart: { line: startLine, offset: 1 },
        rightFileEnd: { line: endLine, offset: 1 },
      },
    });
    const body = await this.postRequest(url, payload);
    return JSON.parse(body);
  }

  // ── Comment actions (like, edit, delete) ─────────────────────────────

  async likeComment(repoId: string, prId: number, threadId: number, commentId: number): Promise<void> {
    const url = this.buildUrl(
      `git/repositories/${repoId}/pullRequests/${prId}/threads/${threadId}/comments/${commentId}/likes?${API_VERSION}`
    );
    await this.postRequest(url, "", "POST");
  }

  async unlikeComment(repoId: string, prId: number, threadId: number, commentId: number): Promise<void> {
    const url = this.buildUrl(
      `git/repositories/${repoId}/pullRequests/${prId}/threads/${threadId}/comments/${commentId}/likes?${API_VERSION}`
    );
    await this.postRequest(url, "", "DELETE");
  }

  async editComment(repoId: string, prId: number, threadId: number, commentId: number, content: string): Promise<Comment> {
    const url = this.buildUrl(
      `git/repositories/${repoId}/pullRequests/${prId}/threads/${threadId}/comments/${commentId}?${API_VERSION}`
    );
    const payload = JSON.stringify({ content });
    const body = await this.postRequest(url, payload, "PATCH");
    return JSON.parse(body);
  }

  async deleteComment(repoId: string, prId: number, threadId: number, commentId: number): Promise<void> {
    const url = this.buildUrl(
      `git/repositories/${repoId}/pullRequests/${prId}/threads/${threadId}/comments/${commentId}?${API_VERSION}`
    );
    await this.postRequest(url, "", "DELETE");
  }

  async updateThreadStatus(repoId: string, prId: number, threadId: number, status: number): Promise<void> {
    const url = this.buildUrl(
      `git/repositories/${repoId}/pullRequests/${prId}/threads/${threadId}?${API_VERSION}`
    );
    const payload = JSON.stringify({ status });
    await this.postRequest(url, payload, "PATCH");
  }

  // ── PR actions (vote, complete, abandon) ─────────────────────────────

  /** Vote on a PR: 10=approve, 5=approve-with-suggestions, 0=reset, -5=wait-for-author, -10=reject */
  async votePullRequest(repoId: string, prId: number, reviewerId: string, vote: number): Promise<void> {
    const url = this.buildUrl(
      `git/repositories/${repoId}/pullRequests/${prId}/reviewers/${reviewerId}?${API_VERSION}`
    );
    const payload = JSON.stringify({ vote });
    await this.postRequest(url, payload, "PUT");
  }

  /** Complete (merge) a PR. lastMergeSourceCommit comes from the PR object. */
  async completePullRequest(repoId: string, prId: number, lastMergeSourceCommit: string, deleteSourceBranch = false): Promise<void> {
    const url = this.buildUrl(
      `git/repositories/${repoId}/pullRequests/${prId}?${API_VERSION}`
    );
    const payload = JSON.stringify({
      status: "completed",
      lastMergeSourceCommit: { commitId: lastMergeSourceCommit },
      completionOptions: {
        deleteSourceBranch,
        mergeStrategy: "squash",
      },
    });
    await this.postRequest(url, payload, "PATCH");
  }

  /** Abandon a PR */
  async abandonPullRequest(repoId: string, prId: number): Promise<void> {
    const url = this.buildUrl(
      `git/repositories/${repoId}/pullRequests/${prId}?${API_VERSION}`
    );
    const payload = JSON.stringify({ status: "abandoned" });
    await this.postRequest(url, payload, "PATCH");
  }

  // ── static helpers (org-level, work before project is chosen) ───────

  static async validatePat(authHeader: string): Promise<void> {
    await AzdoPrClient.staticRequest(
      "https://app.vssps.visualstudio.com/_apis/profile/profiles/me?api-version=7.1-preview.3",
      authHeader
    );
  }

  static async getProfile(authHeader: string): Promise<UserProfile> {
    const body = await AzdoPrClient.staticRequest(
      "https://app.vssps.visualstudio.com/_apis/profile/profiles/me?api-version=7.1-preview.3",
      authHeader
    );
    return JSON.parse(body);
  }

  static async listOrganizations(authHeader: string): Promise<AzdoOrganization[]> {
    const profileBody = await AzdoPrClient.staticRequest(
      "https://app.vssps.visualstudio.com/_apis/profile/profiles/me?api-version=7.1-preview.3",
      authHeader
    );
    const profile = JSON.parse(profileBody);
    const memberId: string = profile.publicAlias || profile.id;

    const accountsBody = await AzdoPrClient.staticRequest(
      `https://app.vssps.visualstudio.com/_apis/accounts?memberId=${memberId}&api-version=7.1-preview.1`,
      authHeader
    );
    const data = JSON.parse(accountsBody);
    return (data.value ?? data) as AzdoOrganization[];
  }

  static async listProjects(authHeader: string, org: string): Promise<AzdoProject[]> {
    const body = await AzdoPrClient.staticRequest(
      `https://dev.azure.com/${encodeURIComponent(org)}/_apis/projects?api-version=7.1&$top=200`,
      authHeader
    );
    const data = JSON.parse(body);
    return (data.value ?? []) as AzdoProject[];
  }

  private static staticRequest(url: string, authHeader: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const req = https.get(
        url,
        {
          headers: {
            Authorization: authHeader,
            Accept: "application/json",
          },
        },
        (res) => {
          if (res.statusCode === 401 || res.statusCode === 403) {
            reject(new Error(`Authentication failed (${res.statusCode}). Try signing out and back in.`));
            return;
          }
          if (res.statusCode && res.statusCode >= 300) {
            reject(new Error(`HTTP ${res.statusCode}: ${res.statusMessage}`));
            return;
          }
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
          res.on("error", reject);
        }
      );
      req.on("error", (err) => reject(new Error(`Network error: ${err.message}`)));
      req.end();
    });
  }
}
