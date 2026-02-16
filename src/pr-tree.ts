import * as vscode from "vscode";
import { AzdoPrClient } from "./azdo-pr-client";
import { AzdoConfig, PullRequest, CommentThread, Reviewer, GitRepository, IterationChange, ChangeType } from "./types";

// ── tree element types ───────────────────────────────────────────────

type TreeElement =
  | { kind: "section"; label: string; sectionType: "assigned" | "created" | "all" }
  | { kind: "pr"; pr: PullRequest; repoName: string }
  | { kind: "info-group"; pr: PullRequest; repoName: string; groupType: "files" | "reviewers" | "comments" }
  | { kind: "reviewer"; reviewer: Reviewer; pr: PullRequest }
  | { kind: "thread"; thread: CommentThread; pr: PullRequest; repoName: string }
  | { kind: "folder"; folderPath: string; pr: PullRequest; repoName: string; files: TreeElement[] }
  | { kind: "file"; pr: PullRequest; repoName: string; filePath: string; changeType: number; sourceCommit: string; targetCommit: string };

// ── age filter ──────────────────────────────────────────────────────

export type AgeFilter = "all" | "1d" | "2d" | "3d" | "1w" | "2w";

export const AGE_FILTER_LABELS: Record<AgeFilter, string> = {
  all: "All PRs",
  "1d": "> 1 day",
  "2d": "> 2 days",
  "3d": "> 3 days",
  "1w": "> 1 week",
  "2w": "> 2 weeks",
};

const AGE_FILTER_HOURS: Record<AgeFilter, number> = {
  all: 0, "1d": 24, "2d": 48, "3d": 72, "1w": 168, "2w": 336,
};

// ── helpers ──────────────────────────────────────────────────────────

function prAgeDays(dateStr: string): number {
  const then = new Date(dateStr).getTime();
  return isNaN(then) ? 0 : (Date.now() - then) / 86_400_000;
}

function prAge(dateStr: string): string {
  const now = Date.now();
  const then = new Date(dateStr).getTime();
  if (isNaN(then)) { return ""; }
  const hours = Math.floor((now - then) / 3_600_000);
  if (hours < 24) { return "today"; }
  const days = Math.floor(hours / 24);
  if (days === 1) { return "1 day"; }
  if (days < 7) { return `${days} days`; }
  const weeks = Math.floor(days / 7);
  if (weeks < 5) { return weeks === 1 ? "1 week" : `${weeks} weeks`; }
  const months = Math.floor(days / 30);
  return months === 1 ? "1 month" : `${months} months`;
}

function voteLabel(vote: number): string {
  switch (vote) {
    case 10:  return "Approved";
    case 5:   return "Approved with suggestions";
    case 0:   return "No vote";
    case -5:  return "Waiting for author";
    case -10: return "Rejected";
    default:  return `Vote: ${vote}`;
  }
}

function voteIcon(vote: number): vscode.ThemeIcon {
  switch (vote) {
    case 10:  return new vscode.ThemeIcon("pass", new vscode.ThemeColor("testing.iconPassed"));
    case 5:   return new vscode.ThemeIcon("pass-filled", new vscode.ThemeColor("editorWarning.foreground"));
    case 0:   return new vscode.ThemeIcon("circle-large-outline");
    case -5:  return new vscode.ThemeIcon("watch", new vscode.ThemeColor("editorWarning.foreground"));
    case -10: return new vscode.ThemeIcon("error", new vscode.ThemeColor("testing.iconFailed"));
    default:  return new vscode.ThemeIcon("circle-large-outline");
  }
}

function voteCompact(vote: number): string {
  switch (vote) {
    case 10:  return "\u2713";  // ✓
    case 5:   return "~";
    case 0:   return "\u00B7";  // ·
    case -5:  return "\u23F3";  // ⏳
    case -10: return "\u2717";  // ✗
    default:  return "\u00B7";
  }
}

/** PR icon colored by vote status, merge conflicts, and age */
function prIcon(pr: PullRequest): vscode.ThemeIcon {
  if (pr.isDraft) {
    return new vscode.ThemeIcon("git-pull-request-draft", new vscode.ThemeColor("disabledForeground"));
  }
  if (pr.reviewers.some(r => r.vote === -10)) {
    return new vscode.ThemeIcon("git-pull-request", new vscode.ThemeColor("testing.iconFailed"));
  }
  if (pr.reviewers.some(r => r.vote === -5)) {
    return new vscode.ThemeIcon("git-pull-request", new vscode.ThemeColor("editorWarning.foreground"));
  }
  if (pr.reviewers.length > 0 && pr.reviewers.every(r => r.vote === 10 || r.vote === 5)) {
    return new vscode.ThemeIcon("git-pull-request", new vscode.ThemeColor("testing.iconPassed"));
  }
  if (pr.mergeStatus === "conflicts") {
    return new vscode.ThemeIcon("git-pull-request", new vscode.ThemeColor("testing.iconFailed"));
  }
  const days = prAgeDays(pr.creationDate);
  if (days > 7) {
    return new vscode.ThemeIcon("git-pull-request", new vscode.ThemeColor("testing.iconFailed"));
  }
  if (days > 3) {
    return new vscode.ThemeIcon("git-pull-request", new vscode.ThemeColor("editorWarning.foreground"));
  }
  return new vscode.ThemeIcon("git-pull-request", new vscode.ThemeColor("icon.foreground"));
}

function truncate(str: string, max: number): string {
  const clean = str.replace(/\n/g, " ").trim();
  return clean.length > max ? clean.substring(0, max) + "..." : clean;
}

function timeAgo(dateStr: string): string {
  const now = Date.now();
  const then = new Date(dateStr).getTime();
  if (isNaN(then)) { return ""; }
  const mins = Math.floor((now - then) / 60000);
  if (mins < 1) { return "just now"; }
  if (mins < 60) { return `${mins}m ago`; }
  const hours = Math.floor(mins / 60);
  if (hours < 24) { return `${hours}h ago`; }
  const days = Math.floor(hours / 24);
  if (days < 30) { return `${days}d ago`; }
  return new Date(dateStr).toLocaleDateString();
}

// ── tree data provider ───────────────────────────────────────────────

export class PrTreeDataProvider implements vscode.TreeDataProvider<TreeElement> {
  private _onDidChangeTreeData = new vscode.EventEmitter<TreeElement | undefined>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private authHeader: string | null = null;
  private org = "";
  private project = "";
  private client: AzdoPrClient | null = null;
  private userId: string | null = null;

  // Filters
  private _ageFilter: AgeFilter = "all";
  private _repoFilter: string | null = null;

  // Badge callback
  private _badgeCallback?: (count: number) => void;
  onBadgeUpdate(cb: (count: number) => void) { this._badgeCallback = cb; }

  // Caches
  private repoCache: GitRepository[] | null = null;
  private prCache = new Map<string, PullRequest[]>();
  private threadCache = new Map<number, CommentThread[]>();
  private iterationCache = new Map<number, { sourceCommit: string; targetCommit: string; changes: IterationChange[] }>();

  // Auto-refresh
  private refreshTimer: ReturnType<typeof setInterval> | undefined;
  private static readonly POLL_INTERVAL = 60_000;

  dispose() { this.stopAutoRefresh(); }

  // ── Filter control ─────────────────────────────────────────────────

  get ageFilter(): AgeFilter { return this._ageFilter; }
  set ageFilter(value: AgeFilter) { this._ageFilter = value; this._onDidChangeTreeData.fire(undefined); }
  get ageFilterLabel(): string { return AGE_FILTER_LABELS[this._ageFilter]; }

  get repoFilter(): string | null { return this._repoFilter; }
  set repoFilter(value: string | null) { this._repoFilter = value; this._onDidChangeTreeData.fire(undefined); }

  getRepoNames(): string[] {
    if (!this.repoCache) { return []; }
    return this.repoCache.map(r => r.name).sort();
  }

  private applyFilters(prs: PullRequest[]): PullRequest[] {
    let result = prs;
    if (this._repoFilter) {
      result = result.filter(pr => pr.repository.name === this._repoFilter);
    }
    const minHours = AGE_FILTER_HOURS[this._ageFilter];
    if (minHours > 0) {
      const now = Date.now();
      result = result.filter(pr => (now - new Date(pr.creationDate).getTime()) / 3_600_000 >= minHours);
    }
    return result;
  }

  setContext(authHeader: string | null, org: string, project: string, userId: string | null) {
    this.authHeader = authHeader;
    this.org = org;
    this.project = project;
    this.userId = userId;
    this.clearCaches();
    if (authHeader && org && project) {
      const config: AzdoConfig = { org, project, baseUrl: `https://dev.azure.com/${org}` };
      this.client = new AzdoPrClient(config, authHeader);
      this.startAutoRefresh();
    } else {
      this.client = null;
      this.stopAutoRefresh();
    }
    this._onDidChangeTreeData.fire(undefined);
  }

  refresh() {
    this.clearCaches();
    this._onDidChangeTreeData.fire(undefined);
  }

  private clearCaches() {
    this.repoCache = null;
    this.prCache.clear();
    this.threadCache.clear();
    this.iterationCache.clear();
  }

  private startAutoRefresh() {
    this.stopAutoRefresh();
    this.refreshTimer = setInterval(() => {
      if (!vscode.window.state.focused) { return; }
      this.clearCaches();
      this._onDidChangeTreeData.fire(undefined);
    }, PrTreeDataProvider.POLL_INTERVAL);
  }

  private stopAutoRefresh() {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = undefined;
    }
  }

  // ── TreeDataProvider interface ─────────────────────────────────────

  getTreeItem(element: TreeElement): vscode.TreeItem {
    switch (element.kind) {
      case "section":    return this.sectionTreeItem(element);
      case "pr":         return this.prTreeItem(element);
      case "info-group": return this.infoGroupTreeItem(element);
      case "reviewer":   return this.reviewerTreeItem(element);
      case "thread":     return this.threadTreeItem(element);
      case "folder":     return this.folderTreeItem(element);
      case "file":       return this.fileTreeItem(element);
    }
  }

  async getChildren(element?: TreeElement): Promise<TreeElement[]> {
    if (!this.client) { return []; }

    if (!element) {
      return [
        { kind: "section", label: "Assigned to Me", sectionType: "assigned" },
        { kind: "section", label: "Created by Me", sectionType: "created" },
        { kind: "section", label: "All Active", sectionType: "all" },
      ];
    }

    if (element.kind === "section") { return this.getSectionPrs(element.sectionType); }
    if (element.kind === "pr") { return this.getPrChildren(element); }
    if (element.kind === "info-group") {
      switch (element.groupType) {
        case "files": return this.getFiles(element.pr, element.repoName);
        case "reviewers": return this.getReviewers(element.pr);
        case "comments": return this.getThreads(element.pr, element.repoName);
      }
    }
    if (element.kind === "folder") { return element.files; }
    return [];
  }

  // ── data fetching ─────────────────────────────────────────────────

  private async getRepos(): Promise<GitRepository[]> {
    if (this.repoCache) { return this.repoCache; }
    if (!this.client) { return []; }
    try {
      this.repoCache = await this.client.listRepositories();
      return this.repoCache;
    } catch (err) {
      vscode.window.showErrorMessage(`Failed to list repositories: ${err instanceof Error ? err.message : err}`);
      return [];
    }
  }

  private async getSectionPrs(sectionType: "assigned" | "created" | "all"): Promise<TreeElement[]> {
    // Return cached if available (apply filters)
    const cached = this.prCache.get(sectionType);
    if (cached) {
      return this.applyFilters(cached).map(pr => ({
        kind: "pr" as const,
        pr,
        repoName: pr.repository.name,
      }));
    }

    if (!this.client) { return []; }

    const repos = await this.getRepos();
    if (repos.length === 0) { return []; }

    // Build filter options based on section type
    const opts: { status?: string; reviewerId?: string; creatorId?: string; top?: number } = {
      status: "active",
      top: 50,
    };

    if (sectionType === "assigned" && this.userId) {
      opts.reviewerId = this.userId;
    } else if (sectionType === "created" && this.userId) {
      opts.creatorId = this.userId;
    }

    // If no userId, "assigned" and "created" can't be filtered — return empty
    if ((sectionType === "assigned" || sectionType === "created") && !this.userId) {
      this.prCache.set(sectionType, []);
      return [];
    }

    // Fetch PRs from all repos in parallel
    const allPrs: PullRequest[] = [];
    const batchSize = 5;
    for (let i = 0; i < repos.length; i += batchSize) {
      const batch = repos.slice(i, i + batchSize);
      const results = await Promise.all(
        batch.map(repo =>
          this.client!.listPullRequests(repo.id, opts).catch(() => [] as PullRequest[])
        )
      );
      for (const prs of results) {
        allPrs.push(...prs);
      }
    }

    // Deduplicate (same PR might appear via different repo queries — unlikely but safe)
    const seen = new Set<number>();
    const unique = allPrs.filter(pr => {
      if (seen.has(pr.pullRequestId)) { return false; }
      seen.add(pr.pullRequestId);
      return true;
    });

    // Sort by creation date descending (newest first)
    unique.sort((a, b) => new Date(b.creationDate).getTime() - new Date(a.creationDate).getTime());

    this.prCache.set(sectionType, unique);

    // Update badge (total assigned PRs)
    if (this._badgeCallback && sectionType === "assigned") {
      this._badgeCallback(unique.length);
    }

    return this.applyFilters(unique).map(pr => ({
      kind: "pr" as const,
      pr,
      repoName: pr.repository.name,
    }));
  }

  private getPrChildren(el: TreeElement & { kind: "pr" }): TreeElement[] {
    return [
      { kind: "info-group" as const, pr: el.pr, repoName: el.repoName, groupType: "files" as const },
      { kind: "info-group" as const, pr: el.pr, repoName: el.repoName, groupType: "reviewers" as const },
      { kind: "info-group" as const, pr: el.pr, repoName: el.repoName, groupType: "comments" as const },
    ];
  }

  private async getFiles(pr: PullRequest, repoName: string): Promise<TreeElement[]> {
    let changes: IterationChange[];
    let sourceCommit: string;
    let targetCommit: string;

    const cached = this.iterationCache.get(pr.pullRequestId);
    if (cached) {
      changes = cached.changes;
      sourceCommit = cached.sourceCommit;
      targetCommit = cached.targetCommit;
    } else {
      if (!this.client) { return []; }
      try {
        const iterations = await this.client.getIterations(pr.repository.id, pr.pullRequestId);
        if (iterations.length === 0) { return []; }

        const lastIteration = iterations[iterations.length - 1];
        sourceCommit = lastIteration.sourceRefCommit.commitId;
        targetCommit = lastIteration.targetRefCommit.commitId;

        changes = await this.client.getIterationChanges(
          pr.repository.id, pr.pullRequestId, lastIteration.id
        );

        this.iterationCache.set(pr.pullRequestId, { sourceCommit, targetCommit, changes });
      } catch (err) {
        vscode.window.showErrorMessage(`Failed to load file changes: ${err instanceof Error ? err.message : err}`);
        return [];
      }
    }

    // Build flat file elements
    const fileElements: (TreeElement & { kind: "file" })[] = changes
      .filter(c => c.item?.path)
      .map(c => ({
        kind: "file" as const, pr, repoName,
        filePath: c.item.path,
        changeType: c.changeType,
        sourceCommit,
        targetCommit,
      }));

    return this.buildFileTree(fileElements, pr, repoName);
  }

  /** Build a folder-grouped tree from flat file list (like Azure DevOps) */
  private buildFileTree(
    files: (TreeElement & { kind: "file" })[],
    pr: PullRequest,
    repoName: string
  ): TreeElement[] {
    if (files.length === 0) { return []; }

    // Group files by their directory
    const folderMap = new Map<string, (TreeElement & { kind: "file" })[]>();
    for (const f of files) {
      const parts = f.filePath.replace(/^\//, "").split("/");
      const dir = parts.length > 1 ? parts.slice(0, -1).join("/") : "";
      const existing = folderMap.get(dir);
      if (existing) { existing.push(f); }
      else { folderMap.set(dir, [f]); }
    }

    // If all files are in the same folder (or root), show flat
    if (folderMap.size <= 1) {
      return files;
    }

    // Build nested folder tree
    // Sort folder paths to build parent→child relationships
    const sortedDirs = [...folderMap.keys()].sort();
    const result: TreeElement[] = [];
    const folderNodes = new Map<string, TreeElement & { kind: "folder" }>();

    for (const dir of sortedDirs) {
      const dirFiles = folderMap.get(dir)!;

      if (dir === "") {
        // Root-level files
        result.push(...dirFiles);
        continue;
      }

      // Find the deepest existing parent folder to nest under
      let placed = false;
      const dirParts = dir.split("/");
      for (let i = dirParts.length - 1; i >= 1; i--) {
        const parentDir = dirParts.slice(0, i).join("/");
        const parentNode = folderNodes.get(parentDir);
        if (parentNode) {
          const folderNode: TreeElement & { kind: "folder" } = {
            kind: "folder", folderPath: dir, pr, repoName, files: dirFiles,
          };
          folderNodes.set(dir, folderNode);
          parentNode.files.push(folderNode);
          placed = true;
          break;
        }
      }

      if (!placed) {
        const folderNode: TreeElement & { kind: "folder" } = {
          kind: "folder", folderPath: dir, pr, repoName, files: dirFiles,
        };
        folderNodes.set(dir, folderNode);
        result.push(folderNode);
      }
    }

    return result;
  }

  private getReviewers(pr: PullRequest): TreeElement[] {
    return pr.reviewers.map(r => ({ kind: "reviewer" as const, reviewer: r, pr }));
  }

  private async getThreads(pr: PullRequest, repoName: string): Promise<TreeElement[]> {
    // Check cache
    const cached = this.threadCache.get(pr.pullRequestId);
    if (cached) {
      return this.filterThreads(cached).map(t => ({
        kind: "thread" as const, thread: t, pr, repoName,
      }));
    }

    if (!this.client) { return []; }

    try {
      const threads = await this.client.getThreads(pr.repository.id, pr.pullRequestId);
      this.threadCache.set(pr.pullRequestId, threads);
      return this.filterThreads(threads).map(t => ({
        kind: "thread" as const, thread: t, pr, repoName,
      }));
    } catch (err) {
      vscode.window.showErrorMessage(`Failed to load comments: ${err instanceof Error ? err.message : err}`);
      return [];
    }
  }

  /** Filter out system-only and deleted threads */
  private filterThreads(threads: CommentThread[]): CommentThread[] {
    return threads.filter(t => {
      if (t.isDeleted) { return false; }
      // Keep threads that have at least one non-system, non-deleted comment
      return t.comments.some(c => !c.isDeleted && c.commentType !== "system");
    });
  }

  // ── tree item builders ─────────────────────────────────────────────

  private sectionTreeItem(el: TreeElement & { kind: "section" }): vscode.TreeItem {
    const item = new vscode.TreeItem(el.label, vscode.TreeItemCollapsibleState.Expanded);
    item.contextValue = "section";

    const cached = this.prCache.get(el.sectionType);
    const filtered = cached ? this.applyFilters(cached) : null;
    if (filtered) { item.description = `${filtered.length}`; }

    switch (el.sectionType) {
      case "assigned":
        item.iconPath = new vscode.ThemeIcon("bell-dot", new vscode.ThemeColor("notificationsInfoIcon.foreground"));
        break;
      case "created":
        item.iconPath = new vscode.ThemeIcon("git-pull-request-create", new vscode.ThemeColor("charts.green"));
        break;
      case "all":
        item.iconPath = new vscode.ThemeIcon("list-flat", new vscode.ThemeColor("icon.foreground"));
        break;
    }

    // Show active filter hint
    if (this._ageFilter !== "all" || this._repoFilter) {
      const parts: string[] = [];
      if (filtered) { parts.push(`${filtered.length}`); }
      if (this._ageFilter !== "all") { parts.push(AGE_FILTER_LABELS[this._ageFilter]); }
      if (this._repoFilter) { parts.push(this._repoFilter); }
      item.description = parts.join(" \u00B7 ");
    }
    return item;
  }

  private prTreeItem(el: TreeElement & { kind: "pr" }): vscode.TreeItem {
    const pr = el.pr;
    const item = new PrTreeItem(pr, el.repoName);
    item.iconPath = prIcon(pr);
    item.contextValue = "pr";

    const source = pr.sourceRefName.replace("refs/heads/", "");
    const target = pr.targetRefName.replace("refs/heads/", "");
    const age = prAge(pr.creationDate);

    // Compact vote summary: [✓✓·✗]
    const voteSummary = pr.reviewers.length > 0
      ? `[${pr.reviewers.map(r => voteCompact(r.vote)).join("")}]`
      : "";

    // Build description
    const parts = [el.repoName, `${source} \u2192 ${target}`, age];
    if (voteSummary) { parts.push(voteSummary); }
    const cachedIter = this.iterationCache.get(pr.pullRequestId);
    const cachedThreads = this.threadCache.get(pr.pullRequestId);
    if (cachedIter) { parts.push(`${cachedIter.changes.length} files`); }
    if (cachedThreads) {
      const commentCount = this.filterThreads(cachedThreads).length;
      if (commentCount > 0) { parts.push(`${commentCount} comments`); }
    }
    item.description = parts.filter(Boolean).join(" \u00B7 ");
    if (pr.mergeStatus === "conflicts") { item.description += " \u26A0 conflicts"; }

    // Rich tooltip
    const md = new vscode.MarkdownString();
    md.appendMarkdown(`### #${pr.pullRequestId}: ${pr.title}\n\n`);
    md.appendMarkdown(`| | |\n|---|---|\n`);
    md.appendMarkdown(`| **Author** | ${pr.createdBy.displayName} |\n`);
    md.appendMarkdown(`| **Branch** | \`${source}\` \u2192 \`${target}\` |\n`);
    md.appendMarkdown(`| **Repo** | ${el.repoName} |\n`);
    md.appendMarkdown(`| **Created** | ${age} ago |\n`);
    if (pr.isDraft) { md.appendMarkdown(`| **Draft** | Yes |\n`); }
    if (pr.mergeStatus) { md.appendMarkdown(`| **Merge** | ${pr.mergeStatus} |\n`); }
    if (pr.reviewers.length > 0) {
      md.appendMarkdown(`\n**Reviewers:**\n\n`);
      for (const r of pr.reviewers) {
        const req = r.isRequired ? " *(required)*" : "";
        md.appendMarkdown(`- **${r.displayName}** \u2014 ${voteLabel(r.vote)}${req}\n`);
      }
    }
    if (pr.description) {
      md.appendMarkdown(`\n---\n\n${truncate(pr.description, 400)}\n`);
    }
    item.tooltip = md;
    return item;
  }

  private infoGroupTreeItem(el: TreeElement & { kind: "info-group" }): vscode.TreeItem {
    if (el.groupType === "files") {
      const cached = this.iterationCache.get(el.pr.pullRequestId);
      const count = cached ? cached.changes.length : "...";
      const label = `Files Changed (${count})`;
      const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.Collapsed);
      item.iconPath = new vscode.ThemeIcon("diff", new vscode.ThemeColor("gitDecoration.modifiedResourceForeground"));
      item.contextValue = "info-group-files";
      return item;
    }

    if (el.groupType === "reviewers") {
      const count = el.pr.reviewers.length;
      const approved = el.pr.reviewers.filter(r => r.vote === 10 || r.vote === 5).length;
      const rejected = el.pr.reviewers.filter(r => r.vote === -10).length;
      const label = `Reviewers (${approved}/${count})`;
      const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.Collapsed);
      if (rejected > 0) {
        item.iconPath = new vscode.ThemeIcon("organization", new vscode.ThemeColor("testing.iconFailed"));
      } else if (approved === count && count > 0) {
        item.iconPath = new vscode.ThemeIcon("organization", new vscode.ThemeColor("testing.iconPassed"));
      } else {
        item.iconPath = new vscode.ThemeIcon("organization", new vscode.ThemeColor("editorWarning.foreground"));
      }
      item.contextValue = "info-group";
      return item;
    }

    // Comments — show count + active count
    const cached = this.threadCache.get(el.pr.pullRequestId);
    const threads = cached ? this.filterThreads(cached) : [];
    const countVal = cached ? threads.length : "\u2026";
    const active = threads.filter(t => t.status === "active" || t.status === "1").length;
    let label = `Comments (${countVal})`;
    if (active > 0) { label += ` \u00B7 ${active} active`; }
    const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.Collapsed);
    item.iconPath = active > 0
      ? new vscode.ThemeIcon("comment-discussion", new vscode.ThemeColor("editorWarning.foreground"))
      : new vscode.ThemeIcon("comment-discussion", new vscode.ThemeColor("icon.foreground"));
    item.contextValue = "info-group";
    return item;
  }

  private folderTreeItem(el: TreeElement & { kind: "folder" }): vscode.TreeItem {
    const folderName = el.folderPath.split("/").pop() ?? el.folderPath;
    const parentPath = el.folderPath.substring(0, el.folderPath.length - folderName.length - 1);
    const fileCount = this.countFilesInFolder(el);
    const item = new vscode.TreeItem(folderName, vscode.TreeItemCollapsibleState.Expanded);
    item.description = parentPath ? `${parentPath}  (${fileCount})` : `${fileCount}`;
    item.iconPath = new vscode.ThemeIcon("folder", new vscode.ThemeColor("icon.foreground"));
    item.contextValue = "folder";
    return item;
  }

  private countFilesInFolder(el: TreeElement & { kind: "folder" }): number {
    let count = 0;
    for (const child of el.files) {
      if (child.kind === "file") { count++; }
      else if (child.kind === "folder") { count += this.countFilesInFolder(child); }
    }
    return count;
  }

  private reviewerTreeItem(el: TreeElement & { kind: "reviewer" }): vscode.TreeItem {
    const r = el.reviewer;
    const item = new vscode.TreeItem(r.displayName, vscode.TreeItemCollapsibleState.None);
    item.description = voteLabel(r.vote);
    item.iconPath = voteIcon(r.vote);
    item.contextValue = "reviewer";
    if (r.isRequired) {
      item.description += " (required)";
    }
    return item;
  }

  private threadTreeItem(el: TreeElement & { kind: "thread" }): vscode.TreeItem {
    const t = el.thread;
    const firstComment = t.comments.find(c => !c.isDeleted && c.commentType !== "system");
    const preview = firstComment
      ? truncate(firstComment.content, 80)
      : "(empty)";

    const replyCount = t.comments.filter(c => !c.isDeleted && c.commentType !== "system").length;
    const item = new vscode.TreeItem(preview, vscode.TreeItemCollapsibleState.None);

    // Description: filename + reply count
    const filePart = t.threadContext?.filePath
      ? t.threadContext.filePath.replace(/^\//, "").split("/").pop() ?? "file"
      : "General";
    const replyPart = replyCount > 1 ? ` \u00B7 ${replyCount} replies` : "";
    item.description = filePart + replyPart;

    // Icon by status
    const isActive = t.status === "active" || t.status === "1";
    item.iconPath = isActive
      ? new vscode.ThemeIcon("comment-unresolved", new vscode.ThemeColor("editorWarning.foreground"))
      : new vscode.ThemeIcon("comment", new vscode.ThemeColor("testing.iconPassed"));
    item.contextValue = "thread";

    // Rich tooltip
    const md = new vscode.MarkdownString();
    md.appendMarkdown(isActive ? "**Active**\n\n" : "**Resolved**\n\n");
    if (t.threadContext?.filePath) {
      const line = t.threadContext.rightFileStart?.line;
      md.appendMarkdown(`**File:** \`${t.threadContext.filePath}\`${line ? ` (line ${line})` : ""}\n\n`);
    }
    for (const c of t.comments.filter(c => !c.isDeleted && c.commentType !== "system")) {
      md.appendMarkdown(`**${c.author.displayName}** — ${timeAgo(c.publishedDate)}\n\n`);
      md.appendMarkdown(`${c.content}\n\n---\n\n`);
    }
    item.tooltip = md;

    // Click to open diff at the comment's line
    if (t.threadContext?.filePath) {
      item.command = {
        command: "azdo-pr.openCommentInDiff",
        title: "Open Comment in Diff",
        arguments: [el],
      };
    }

    return item;
  }

  // Get cached iteration data (used by extension.ts for comment navigation)
  getIterationData(prId: number): { sourceCommit: string; targetCommit: string; changes: IterationChange[] } | undefined {
    return this.iterationCache.get(prId);
  }

  private fileTreeItem(el: TreeElement & { kind: "file" }): vscode.TreeItem {
    const fileName = el.filePath.split("/").pop() ?? el.filePath;
    const dirPath = el.filePath.substring(0, el.filePath.length - fileName.length - 1).replace(/^\//, "");

    const item = new vscode.TreeItem(fileName, vscode.TreeItemCollapsibleState.None);
    item.description = dirPath;
    item.contextValue = "file";

    const ct = el.changeType;
    if (ct & ChangeType.Add) {
      item.iconPath = new vscode.ThemeIcon("diff-added", new vscode.ThemeColor("gitDecoration.addedResourceForeground"));
    } else if (ct & ChangeType.Delete) {
      item.iconPath = new vscode.ThemeIcon("diff-removed", new vscode.ThemeColor("gitDecoration.deletedResourceForeground"));
    } else if (ct & ChangeType.Rename) {
      item.iconPath = new vscode.ThemeIcon("diff-renamed", new vscode.ThemeColor("gitDecoration.renamedResourceForeground"));
    } else {
      item.iconPath = new vscode.ThemeIcon("diff-modified", new vscode.ThemeColor("gitDecoration.modifiedResourceForeground"));
    }

    item.command = {
      command: "azdo-pr.openFileDiff",
      title: "View Diff",
      arguments: [el],
    };

    return item;
  }

  // ── public accessors for extension.ts ────────────────────────────────

  getClient(): AzdoPrClient | null { return this.client; }
  getOrg(): string { return this.org; }
  getProject(): string { return this.project; }
}

// ── custom tree item ─────────────────────────────────────────────────

class PrTreeItem extends vscode.TreeItem {
  constructor(public readonly pr: PullRequest, public readonly repoName: string) {
    super(`#${pr.pullRequestId}: ${pr.title}`, vscode.TreeItemCollapsibleState.Collapsed);
  }
}
