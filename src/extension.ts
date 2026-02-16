import * as vscode from "vscode";
import { AzdoPrClient } from "./azdo-pr-client";
import { PrTreeDataProvider, AgeFilter, AGE_FILTER_LABELS } from "./pr-tree";
import { AzdoConfig, SavedOrg } from "./types";
import { AzdoPrContentProvider, AZDO_PR_SCHEME, buildFileUri, parseFileUri } from "./content-provider";

const AZDO_SCOPE = "499b84ac-1321-427f-aa17-267ca6975798/.default";

// ── config helpers ───────────────────────────────────────────────────

function getConfig(): AzdoConfig {
  const cfg = vscode.workspace.getConfiguration("azdo-pr");
  const org = cfg.get<string>("organization", "");
  const project = cfg.get<string>("project", "");
  const baseUrl = cfg.get<string>("baseUrl", "") || `https://dev.azure.com/${org}`;
  return { org, project, baseUrl };
}

function updateContextKeys() {
  const cfg = getConfig();
  vscode.commands.executeCommand("setContext", "azdo-pr.hasOrg", !!cfg.org);
  vscode.commands.executeCommand("setContext", "azdo-pr.hasProject", !!cfg.project);
  vscode.commands.executeCommand("setContext", "azdo-pr.isReady", !!cfg.org && !!cfg.project);
}

// ── auth helpers ─────────────────────────────────────────────────────

let _extContext: vscode.ExtensionContext;

const PAT_SECRET_KEY = "azdo-pr.pat";

function orgPatKey(org: string): string { return `azdo-pr.pat:${org}`; }
function orgAccountKey(org: string): string { return `azdo-pr.oauthAccount:${org}`; }

async function getStoredPat(org?: string): Promise<string | undefined> {
  if (org) {
    return _extContext?.secrets.get(orgPatKey(org));
  }
  return _extContext?.secrets.get(PAT_SECRET_KEY);
}

function getOrgAccountId(org?: string): string | undefined {
  if (org) {
    const perOrg = _extContext?.globalState.get<string>(orgAccountKey(org));
    if (perOrg) { return perOrg; }
  }
  return _extContext?.globalState.get<string>("azdo-pr.activeAccountId");
}

async function getAzdoSession(
  silent: boolean,
  org?: string
): Promise<vscode.AuthenticationSession | undefined> {
  const storedAccountId = getOrgAccountId(org);
  try {
    const options: vscode.AuthenticationGetSessionOptions = {
      createIfNone: !silent,
      silent,
    };
    if (storedAccountId) {
      (options as any).account = { id: storedAccountId };
    }
    return await vscode.authentication.getSession("microsoft", [AZDO_SCOPE], options);
  } catch {
    return undefined;
  }
}

function setSignedIn(signedIn: boolean) {
  vscode.commands.executeCommand("setContext", "azdo-pr.isSignedIn", signedIn);
}

// ── status bar + saved orgs ──────────────────────────────────────────

let accountStatusBar: vscode.StatusBarItem;
let contextStatusBar: vscode.StatusBarItem;
let _treeView: vscode.TreeView<any>;
let _currentAuthHeader: string | undefined;
let _activeCommentThreads: vscode.CommentThread[] = [];
let _activePrId: number | undefined;
let _activeRepoId: string | undefined;

const SAVED_ORGS_KEY = "azdo-pr.savedOrgs";

function getSavedOrgs(): SavedOrg[] {
  return _extContext?.globalState.get<SavedOrg[]>(SAVED_ORGS_KEY, []) ?? [];
}

function addSavedOrg(org: string, authType: "pat" | "oauth", accountLabel?: string) {
  const orgs = getSavedOrgs().filter(o => o.org !== org);
  orgs.unshift({ org, authType, accountLabel: accountLabel || (authType === "pat" ? "PAT" : undefined) });
  if (orgs.length > 20) { orgs.length = 20; }
  _extContext.globalState.update(SAVED_ORGS_KEY, orgs);
}

function removeSavedOrg(org: string) {
  const orgs = getSavedOrgs().filter(o => o.org !== org);
  _extContext.globalState.update(SAVED_ORGS_KEY, orgs);
}

function updateStatusBar(session?: vscode.AuthenticationSession, patLabel?: string) {
  const cfg = getConfig();

  if (patLabel) {
    accountStatusBar.text = `$(key) ${patLabel}`;
    accountStatusBar.tooltip = `Azure DevOps PR: authenticated via PAT\nClick to change`;
    accountStatusBar.show();
  } else if (session) {
    accountStatusBar.text = `$(account) ${session.account.label}`;
    accountStatusBar.tooltip = `Azure DevOps PR: ${session.account.label}\nClick to switch account`;
    accountStatusBar.show();
  } else {
    accountStatusBar.hide();
  }

  if (cfg.org) {
    const label = cfg.project ? `${cfg.org} / ${cfg.project}` : cfg.org;
    contextStatusBar.text = `$(git-pull-request) ${label}`;
    contextStatusBar.tooltip = `Azure DevOps PR: ${label}\nClick to switch context`;
    contextStatusBar.show();
  } else {
    contextStatusBar.hide();
  }
}

// ── activation ───────────────────────────────────────────────────────

export function activate(context: vscode.ExtensionContext) {
  _extContext = context;

  // Status bar items
  accountStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 98);
  accountStatusBar.command = "azdo-pr.switchAccount";
  context.subscriptions.push(accountStatusBar);

  contextStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 97);
  contextStatusBar.command = "azdo-pr.switchContext";
  context.subscriptions.push(contextStatusBar);

  const treeProvider = new PrTreeDataProvider();

  _treeView = vscode.window.createTreeView("azdoPullRequests", {
    treeDataProvider: treeProvider,
    showCollapseAll: true,
  });

  // ── Badge: show assigned PR count on activity bar icon ────────────
  treeProvider.onBadgeUpdate((count) => {
    _treeView.badge = count > 0 ? { value: count, tooltip: `${count} PRs assigned to you` } : undefined;
  });

  // ── Virtual file content provider ─────────────────────────────────
  const contentProvider = new AzdoPrContentProvider(() => _currentAuthHeader);
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(AZDO_PR_SCHEME, contentProvider)
  );

  // ── Comment Controller ────────────────────────────────────────────
  const commentController = vscode.comments.createCommentController(
    "azdo-pr-comments",
    "Azure DevOps PR Comments"
  );
  commentController.commentingRangeProvider = {
    provideCommentingRanges(document: vscode.TextDocument) {
      if (document.uri.scheme !== AZDO_PR_SCHEME) { return []; }
      const lastLine = Math.max(0, document.lineCount - 1);
      return [new vscode.Range(0, 0, lastLine, 0)];
    },
  };
  commentController.options = {
    placeHolder: "Add a comment (select multiple lines for a range comment)...",
    prompt: "Press Ctrl+Enter to submit",
  };
  context.subscriptions.push(commentController);

  updateContextKeys();
  initClient(treeProvider, true);

  // React to setting changes
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("azdo-pr")) {
        updateContextKeys();
        initClient(treeProvider, true);
      }
    })
  );

  // React to account changes
  context.subscriptions.push(
    vscode.authentication.onDidChangeSessions((e) => {
      if (e.provider.id === "microsoft") {
        initClient(treeProvider, true);
      }
    })
  );

  // ── Commands ───────────────────────────────────────────────────────

  // Login
  context.subscriptions.push(
    vscode.commands.registerCommand("azdo-pr.login", async () => {
      const session = await getAzdoSession(false);
      if (session) {
        setSignedIn(true);
        vscode.window.showInformationMessage(`Connected as ${session.account.label}`);
        await initClient(treeProvider, false);
      }
    })
  );

  // Set Organization
  context.subscriptions.push(
    vscode.commands.registerCommand("azdo-pr.setOrganization", async () => {
      const auth = await ensureAuth();
      if (!auth) { return; }

      let orgName: string | undefined;
      const pat = await getStoredPat();

      if (pat) {
        orgName = await vscode.window.showInputBox({
          title: "Set Organization",
          prompt: "Enter your Azure DevOps organization name",
          placeHolder: "e.g. my-company",
          value: getConfig().org || undefined,
          ignoreFocusOut: true,
        });
      } else {
        const orgs = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: "Loading organizations..." },
          () => AzdoPrClient.listOrganizations(auth)
        ).then(undefined, (err) => {
          vscode.window.showErrorMessage(`Failed to list organizations: ${err instanceof Error ? err.message : err}`);
          return undefined;
        });
        if (!orgs) { return; }

        if (orgs.length === 0) {
          vscode.window.showWarningMessage("No Azure DevOps organizations found for this account.");
          return;
        }

        const picked = await vscode.window.showQuickPick(
          orgs.map((o) => ({ label: o.accountName, description: o.accountUri, orgData: o })),
          { title: "Select Organization", placeHolder: "Type to filter...", matchOnDescription: true }
        );
        orgName = picked?.label;
      }

      if (!orgName) { return; }

      await vscode.workspace
        .getConfiguration("azdo-pr")
        .update("organization", orgName, vscode.ConfigurationTarget.Global);

      await vscode.workspace
        .getConfiguration("azdo-pr")
        .update("project", "", vscode.ConfigurationTarget.Global);

      if (pat) {
        addSavedOrg(orgName, "pat");
      } else {
        const session = await getAzdoSession(true, orgName);
        addSavedOrg(orgName, "oauth", session?.account.label);
        if (session) {
          _extContext.globalState.update(orgAccountKey(orgName), session.account.id);
        }
      }

      vscode.window.showInformationMessage(`Organization set to: ${orgName}`);
    })
  );

  // Set Project
  context.subscriptions.push(
    vscode.commands.registerCommand("azdo-pr.setProject", async () => {
      const auth = await ensureAuth();
      if (!auth) { return; }

      const org = getConfig().org;
      if (!org) {
        vscode.window.showWarningMessage("Set an organization first.");
        vscode.commands.executeCommand("azdo-pr.setOrganization");
        return;
      }

      const projects = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Loading projects from ${org}...` },
        () => AzdoPrClient.listProjects(auth, org)
      ).then(undefined, (err) => {
        vscode.window.showErrorMessage(`Failed to list projects: ${err instanceof Error ? err.message : err}`);
        return undefined;
      });
      if (!projects) { return; }

      if (projects.length === 0) {
        vscode.window.showWarningMessage(`No projects found in organization "${org}".`);
        return;
      }

      const picked = await vscode.window.showQuickPick(
        projects
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((p) => ({
            label: p.name,
            description: p.state,
            detail: p.description || undefined,
          })),
        { title: `Select Project (${org})`, placeHolder: "Type to filter...", matchOnDetail: true }
      );
      if (!picked) { return; }

      await vscode.workspace
        .getConfiguration("azdo-pr")
        .update("project", picked.label, vscode.ConfigurationTarget.Global);

      vscode.window.showInformationMessage(`Project set to: ${picked.label}`);
    })
  );

  // Switch Context
  context.subscriptions.push(
    vscode.commands.registerCommand("azdo-pr.switchContext", async () => {
      const cfg = getConfig();
      const savedOrgs = getSavedOrgs();

      type ContextItem = vscode.QuickPickItem & { savedOrg?: SavedOrg; action?: string };
      const items: ContextItem[] = [];

      for (const so of savedOrgs) {
        const isCurrent = so.org === cfg.org;
        const authDesc = so.authType === "pat" ? "PAT" : (so.accountLabel || "OAuth");
        items.push({
          label: `${isCurrent ? "$(check) " : "$(organization) "}${so.org}`,
          description: authDesc,
          savedOrg: so,
        });
      }

      if (items.length > 0) {
        items.push({ label: "", kind: vscode.QuickPickItemKind.Separator });
      }
      items.push({ label: "$(key) Add organization with PAT...", action: "addPat" });
      items.push({ label: "$(person-add) Add organization with Microsoft login...", action: "addOAuth" });

      const picked = await vscode.window.showQuickPick(items, {
        title: "Switch Azure DevOps Organization",
        placeHolder: "Select an organization or add a new one",
      });
      if (!picked) { return; }

      if (picked.action === "addPat") {
        vscode.commands.executeCommand("azdo-pr.setPat");
        return;
      }
      if (picked.action === "addOAuth") {
        vscode.commands.executeCommand("azdo-pr.setOrganization");
        return;
      }

      if (picked.savedOrg) {
        const so = picked.savedOrg;
        const cfgObj = vscode.workspace.getConfiguration("azdo-pr");
        await cfgObj.update("organization", so.org, vscode.ConfigurationTarget.Global);
        addSavedOrg(so.org, so.authType, so.accountLabel);
        vscode.window.showInformationMessage(`Switched to: ${so.org}`);
      }
    })
  );

  // Switch Account
  context.subscriptions.push(
    vscode.commands.registerCommand("azdo-pr.switchAccount", async () => {
      try {
        const session = await vscode.authentication.getSession("microsoft", [AZDO_SCOPE], {
          createIfNone: true,
          clearSessionPreference: true,
        });
        if (session) {
          await _extContext.globalState.update("azdo-pr.activeAccountId", session.account.id);
          setSignedIn(true);
          updateStatusBar(session);
          vscode.window.showInformationMessage(`Signed in as ${session.account.label}`);
          vscode.commands.executeCommand("azdo-pr.setOrganization");
        }
      } catch {
        vscode.window.showErrorMessage("Failed to switch account.");
      }
    })
  );

  // Refresh
  context.subscriptions.push(
    vscode.commands.registerCommand("azdo-pr.refresh", () => {
      treeProvider.refresh();
    })
  );

  // Open in Browser
  context.subscriptions.push(
    vscode.commands.registerCommand("azdo-pr.openInBrowser",
      (element?: { pr?: { pullRequestId: number; repository: { id: string; name: string } } }) => {
        const cfg = getConfig();
        if (!cfg.org || !cfg.project || !element?.pr) { return; }
        const pr = element.pr;
        const url = `https://dev.azure.com/${cfg.org}/${encodeURIComponent(cfg.project)}/_git/${encodeURIComponent(pr.repository.name)}/pullrequest/${pr.pullRequestId}`;
        vscode.env.openExternal(vscode.Uri.parse(url));
      }
    )
  );

  // Add Comment
  context.subscriptions.push(
    vscode.commands.registerCommand("azdo-pr.addComment",
      async (element?: { pr?: { pullRequestId: number; repository: { id: string; name: string } }; repoName?: string }) => {
        if (!element?.pr) { return; }

        const content = await vscode.window.showInputBox({
          title: `Comment on PR #${element.pr.pullRequestId}`,
          prompt: "Enter your comment",
          placeHolder: "Type your comment here...",
          ignoreFocusOut: true,
        });
        if (!content) { return; }

        const auth = await ensureAuth();
        if (!auth) { return; }
        const client = makeClient(auth);

        try {
          await client.createThread(element.pr.repository.id, element.pr.pullRequestId, content);
          vscode.window.showInformationMessage(`Comment added to PR #${element.pr.pullRequestId}`);
          treeProvider.refresh();
        } catch (err) {
          vscode.window.showErrorMessage(`Failed to add comment: ${err instanceof Error ? err.message : err}`);
        }
      }
    )
  );

  // Open File Diff
  context.subscriptions.push(
    vscode.commands.registerCommand("azdo-pr.openFileDiff", async (element: any) => {
      if (!element || element.kind !== "file") { return; }

      const { pr, filePath, sourceCommit, targetCommit, changeType } = element;
      const cfg = getConfig();
      const repoId = pr.repository.id;

      const isAdd = (changeType & 1) !== 0;
      const isDelete = (changeType & 8) !== 0;

      const prId = pr.pullRequestId;

      const leftUri = isAdd
        ? vscode.Uri.from({ scheme: AZDO_PR_SCHEME, path: "/dev/null" })
        : buildFileUri(cfg.org, cfg.project, repoId, targetCommit, filePath, prId);

      const rightUri = isDelete
        ? vscode.Uri.from({ scheme: AZDO_PR_SCHEME, path: "/dev/null" })
        : buildFileUri(cfg.org, cfg.project, repoId, sourceCommit, filePath, prId);

      const fileName = filePath.split("/").pop() ?? filePath;
      const title = `${fileName} (PR #${pr.pullRequestId})`;

      _activePrId = pr.pullRequestId;
      _activeRepoId = repoId;

      await vscode.commands.executeCommand("vscode.diff", leftUri, rightUri, title);

      // Load inline comments for this file
      loadCommentsForDiff(commentController, pr, repoId, rightUri);
    })
  );

  // Open comment in diff (click comment in tree → opens file diff at comment line)
  context.subscriptions.push(
    vscode.commands.registerCommand("azdo-pr.openCommentInDiff", async (element: any) => {
      if (!element || element.kind !== "thread") { return; }
      const thread = element.thread;
      const pr = element.pr;
      if (!thread.threadContext?.filePath) { return; }

      const filePath = thread.threadContext.filePath;
      const line = thread.threadContext.rightFileStart?.line ?? 1;
      const cfg = getConfig();
      const repoId = pr.repository.id;
      const prId = pr.pullRequestId;

      // Get iteration data for source/target commits
      let sourceCommit: string;
      let targetCommit: string;

      const cached = treeProvider.getIterationData(prId);
      if (cached) {
        sourceCommit = cached.sourceCommit;
        targetCommit = cached.targetCommit;
      } else {
        // Fetch iterations
        const auth = await ensureAuth();
        if (!auth) { return; }
        const client = makeClient(auth);
        try {
          const iterations = await client.getIterations(repoId, prId);
          if (iterations.length === 0) { return; }
          const last = iterations[iterations.length - 1];
          sourceCommit = last.sourceRefCommit.commitId;
          targetCommit = last.targetRefCommit.commitId;
        } catch (err) {
          vscode.window.showErrorMessage(`Failed to load iterations: ${err instanceof Error ? err.message : err}`);
          return;
        }
      }

      const leftUri = buildFileUri(cfg.org, cfg.project, repoId, targetCommit, filePath, prId);
      const rightUri = buildFileUri(cfg.org, cfg.project, repoId, sourceCommit, filePath, prId);

      const fileName = filePath.split("/").pop() ?? filePath;
      const title = `${fileName} (PR #${prId})`;

      _activePrId = prId;
      _activeRepoId = repoId;

      await vscode.commands.executeCommand("vscode.diff", leftUri, rightUri, title);

      // Load inline comments, auto-expand the clicked thread
      await loadCommentsForDiff(commentController, pr, repoId, rightUri, thread.id);

      // Scroll to the comment's line after comments are loaded
      const editor = vscode.window.activeTextEditor;
      if (editor && line > 0) {
        const range = new vscode.Range(line - 1, 0, line - 1, 0);
        editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
        editor.selection = new vscode.Selection(range.start, range.start);
      }
    })
  );

  // Create inline comment (new thread on a line)
  context.subscriptions.push(
    vscode.commands.registerCommand("azdo-pr.createInlineComment", async (reply: vscode.CommentReply) => {
      const thread = reply.thread;
      const uri = thread.uri;
      if (uri.scheme !== AZDO_PR_SCHEME || uri.path === "/dev/null") { return; }

      const parsed = parseFileUri(uri);
      const filePath = parsed.filePath;
      const startLine = (thread.range?.start.line ?? 0) + 1;
      const endLine = (thread.range?.end.line ?? thread.range?.start.line ?? 0) + 1;

      const prId = parsed.prId ?? (thread as any)._azdoPrId ?? _activePrId;
      const repoId = parsed.repoId || (thread as any)._azdoRepoId || _activeRepoId;
      if (!prId || !repoId) {
        vscode.window.showErrorMessage("Cannot determine PR context for this comment.");
        return;
      }

      const auth = await ensureAuth();
      if (!auth) { return; }
      const client = makeClient(auth);

      try {
        const created = await client.createInlineThread(repoId, prId, filePath, startLine, endLine, reply.text);
        const newComment: any = {
          body: new vscode.MarkdownString(reply.text),
          mode: vscode.CommentMode.Preview,
          author: { name: "You" },
          contextValue: "azdoComment",
        };
        // Attach metadata so edit/delete/like work on the new comment
        if (created.comments?.[0]) {
          newComment._azdoCommentId = created.comments[0].id;
        }
        newComment._azdoThreadId = created.id;
        newComment._azdoPrId = prId;
        newComment._azdoRepoId = repoId;
        thread.comments = [...thread.comments, newComment];
        (thread as any)._azdoThreadId = created.id;
        (thread as any)._azdoPrId = prId;
        (thread as any)._azdoRepoId = repoId;
        _activeCommentThreads.push(thread);
      } catch (err) {
        vscode.window.showErrorMessage(`Failed to create comment: ${err instanceof Error ? err.message : err}`);
      }
    })
  );

  // Reply to existing inline comment thread
  context.subscriptions.push(
    vscode.commands.registerCommand("azdo-pr.replyToComment", async (reply: vscode.CommentReply) => {
      const thread = reply.thread;
      const threadId = (thread as any)._azdoThreadId;
      const parsedReply = thread.uri.scheme === AZDO_PR_SCHEME && thread.uri.path !== "/dev/null"
        ? parseFileUri(thread.uri) : undefined;
      const prId = parsedReply?.prId ?? (thread as any)._azdoPrId ?? _activePrId;
      const repoId = parsedReply?.repoId || (thread as any)._azdoRepoId || _activeRepoId;

      if (!threadId || !prId || !repoId) {
        vscode.commands.executeCommand("azdo-pr.createInlineComment", reply);
        return;
      }

      const auth = await ensureAuth();
      if (!auth) { return; }
      const client = makeClient(auth);

      try {
        const result = await client.replyToThread(repoId, prId, threadId, reply.text);
        const newComment: any = {
          body: new vscode.MarkdownString(reply.text),
          mode: vscode.CommentMode.Preview,
          author: { name: "You" },
          contextValue: "azdoComment",
        };
        newComment._azdoThreadId = threadId;
        newComment._azdoPrId = prId;
        newComment._azdoRepoId = repoId;
        if (result?.id) { newComment._azdoCommentId = result.id; }
        thread.comments = [...thread.comments, newComment];
      } catch (err) {
        vscode.window.showErrorMessage(`Failed to reply: ${err instanceof Error ? err.message : err}`);
      }
    })
  );

  // ── Comment actions: edit, delete, like, resolve ────────────────────

  // Helper to extract metadata from a comment or its parent thread
  function getCommentMeta(commentOrThread: any): { threadId?: number; commentId?: number; prId?: number; repoId?: string } {
    // commentOrThread may be a Comment (from comment/title menu) or a thread
    const thread = commentOrThread.thread ?? commentOrThread;
    const threadId = (thread as any)?._azdoThreadId ?? commentOrThread?._azdoThreadId;
    const commentId = commentOrThread?._azdoCommentId;
    const uri = thread?.uri;
    const parsed = uri?.scheme === AZDO_PR_SCHEME && uri?.path !== "/dev/null" ? parseFileUri(uri) : undefined;
    const prId = parsed?.prId ?? (thread as any)?._azdoPrId ?? _activePrId;
    const repoId = parsed?.repoId || (thread as any)?._azdoRepoId || _activeRepoId;
    return { threadId, commentId, prId, repoId };
  }

  // Edit comment
  context.subscriptions.push(
    vscode.commands.registerCommand("azdo-pr.editComment", async (comment: any) => {
      const meta = getCommentMeta(comment);
      if (!meta.threadId || !meta.commentId || !meta.prId || !meta.repoId) {
        vscode.window.showErrorMessage("Cannot determine comment context.");
        return;
      }

      const currentBody = typeof comment.body === "string" ? comment.body : comment.body?.value ?? "";
      const newContent = await vscode.window.showInputBox({
        title: "Edit Comment",
        value: currentBody,
        prompt: "Update your comment",
        ignoreFocusOut: true,
      });
      if (newContent === undefined || newContent === currentBody) { return; }

      const auth = await ensureAuth();
      if (!auth) { return; }
      const client = makeClient(auth);

      try {
        await client.editComment(meta.repoId!, meta.prId!, meta.threadId!, meta.commentId!, newContent);
        comment.body = new vscode.MarkdownString(newContent);
      } catch (err) {
        vscode.window.showErrorMessage(`Failed to edit comment: ${err instanceof Error ? err.message : err}`);
      }
    })
  );

  // Delete comment
  context.subscriptions.push(
    vscode.commands.registerCommand("azdo-pr.deleteComment", async (comment: any) => {
      const meta = getCommentMeta(comment);
      if (!meta.threadId || !meta.commentId || !meta.prId || !meta.repoId) {
        vscode.window.showErrorMessage("Cannot determine comment context.");
        return;
      }

      const confirm = await vscode.window.showWarningMessage(
        "Delete this comment?", { modal: true }, "Delete"
      );
      if (confirm !== "Delete") { return; }

      const auth = await ensureAuth();
      if (!auth) { return; }
      const client = makeClient(auth);

      try {
        await client.deleteComment(meta.repoId!, meta.prId!, meta.threadId!, meta.commentId!);
        // Remove the comment from the thread's comment list
        const thread = comment.thread ?? comment;
        if (thread?.comments) {
          thread.comments = thread.comments.filter((c: any) => c !== comment);
        }
        vscode.window.showInformationMessage("Comment deleted.");
      } catch (err) {
        vscode.window.showErrorMessage(`Failed to delete comment: ${err instanceof Error ? err.message : err}`);
      }
    })
  );

  // Like / unlike comment (toggle)
  context.subscriptions.push(
    vscode.commands.registerCommand("azdo-pr.likeComment", async (comment: any) => {
      const meta = getCommentMeta(comment);
      if (!meta.threadId || !meta.commentId || !meta.prId || !meta.repoId) {
        vscode.window.showErrorMessage("Cannot determine comment context.");
        return;
      }

      const auth = await ensureAuth();
      if (!auth) { return; }
      const client = makeClient(auth);

      try {
        const isLiked = !!(comment as any)._azdoLiked;
        if (isLiked) {
          await client.unlikeComment(meta.repoId!, meta.prId!, meta.threadId!, meta.commentId!);
          (comment as any)._azdoLiked = false;
          vscode.window.showInformationMessage("Like removed.");
        } else {
          await client.likeComment(meta.repoId!, meta.prId!, meta.threadId!, meta.commentId!);
          (comment as any)._azdoLiked = true;
          vscode.window.showInformationMessage("Comment liked.");
        }
      } catch (err) {
        vscode.window.showErrorMessage(`Failed to like/unlike: ${err instanceof Error ? err.message : err}`);
      }
    })
  );

  // Resolve / Reactivate thread
  context.subscriptions.push(
    vscode.commands.registerCommand("azdo-pr.resolveThread", async (commentOrThread: any) => {
      const thread = commentOrThread.thread ?? commentOrThread;
      const meta = getCommentMeta(commentOrThread);
      if (!meta.threadId || !meta.prId || !meta.repoId) {
        vscode.window.showErrorMessage("Cannot determine thread context.");
        return;
      }

      const auth = await ensureAuth();
      if (!auth) { return; }
      const client = makeClient(auth);

      // Toggle: if currently active → resolve (2), if resolved → reactivate (1)
      const currentLabel = thread.label;
      const isActive = !currentLabel || currentLabel === "Active";
      const newStatus = isActive ? 2 : 1;

      try {
        await client.updateThreadStatus(meta.repoId!, meta.prId!, meta.threadId!, newStatus);
        thread.label = isActive ? "Resolved" : "Active";
        vscode.window.showInformationMessage(isActive ? "Thread resolved." : "Thread reactivated.");
      } catch (err) {
        vscode.window.showErrorMessage(`Failed to update thread status: ${err instanceof Error ? err.message : err}`);
      }
    })
  );

  // ── PR actions: vote, complete, abandon, checkout, copy link ─────────

  // Vote on PR (approve, reject, wait, reset)
  context.subscriptions.push(
    vscode.commands.registerCommand("azdo-pr.votePr", async (element?: any) => {
      const pr = element?.pr;
      if (!pr) { return; }

      const picks = [
        { label: "$(pass) Approve", vote: 10 },
        { label: "$(pass-filled) Approve with suggestions", vote: 5 },
        { label: "$(watch) Wait for author", vote: -5 },
        { label: "$(error) Reject", vote: -10 },
        { label: "$(circle-large-outline) Reset vote", vote: 0 },
      ];
      const picked = await vscode.window.showQuickPick(picks, { title: `Vote on PR #${pr.pullRequestId}` });
      if (!picked) { return; }

      const auth = await ensureAuth();
      if (!auth) { return; }

      // Get current user ID for the vote
      let userId: string | undefined;
      try {
        const profile = await AzdoPrClient.getProfile(auth);
        userId = profile.id;
      } catch {
        vscode.window.showErrorMessage("Failed to get your user profile for voting.");
        return;
      }

      const client = makeClient(auth);
      try {
        await client.votePullRequest(pr.repository.id, pr.pullRequestId, userId, picked.vote);
        vscode.window.showInformationMessage(`Voted "${picked.label.replace(/\$\([^)]+\)\s*/, "")}" on PR #${pr.pullRequestId}`);
        treeProvider.refresh();
      } catch (err) {
        vscode.window.showErrorMessage(`Failed to vote: ${err instanceof Error ? err.message : err}`);
      }
    })
  );

  // Complete (merge) PR
  context.subscriptions.push(
    vscode.commands.registerCommand("azdo-pr.completePr", async (element?: any) => {
      const pr = element?.pr;
      if (!pr) { return; }

      const deleteSource = await vscode.window.showQuickPick(
        [
          { label: "$(git-merge) Complete & delete source branch", delete: true },
          { label: "$(git-merge) Complete & keep source branch", delete: false },
        ],
        { title: `Complete PR #${pr.pullRequestId}: ${pr.title}` }
      );
      if (!deleteSource) { return; }

      const confirm = await vscode.window.showWarningMessage(
        `Complete PR #${pr.pullRequestId}?`, { modal: true }, "Complete"
      );
      if (confirm !== "Complete") { return; }

      const auth = await ensureAuth();
      if (!auth) { return; }
      const client = makeClient(auth);

      try {
        const commitId = pr.lastMergeSourceCommit?.commitId ?? "";
        await client.completePullRequest(pr.repository.id, pr.pullRequestId, commitId, deleteSource.delete);
        vscode.window.showInformationMessage(`PR #${pr.pullRequestId} completed!`);
        treeProvider.refresh();
      } catch (err) {
        vscode.window.showErrorMessage(`Failed to complete PR: ${err instanceof Error ? err.message : err}`);
      }
    })
  );

  // Abandon PR
  context.subscriptions.push(
    vscode.commands.registerCommand("azdo-pr.abandonPr", async (element?: any) => {
      const pr = element?.pr;
      if (!pr) { return; }

      const confirm = await vscode.window.showWarningMessage(
        `Abandon PR #${pr.pullRequestId}: "${pr.title}"?`, { modal: true }, "Abandon"
      );
      if (confirm !== "Abandon") { return; }

      const auth = await ensureAuth();
      if (!auth) { return; }
      const client = makeClient(auth);

      try {
        await client.abandonPullRequest(pr.repository.id, pr.pullRequestId);
        vscode.window.showInformationMessage(`PR #${pr.pullRequestId} abandoned.`);
        treeProvider.refresh();
      } catch (err) {
        vscode.window.showErrorMessage(`Failed to abandon PR: ${err instanceof Error ? err.message : err}`);
      }
    })
  );

  // Checkout PR source branch
  context.subscriptions.push(
    vscode.commands.registerCommand("azdo-pr.checkoutBranch", async (element?: any) => {
      const pr = element?.pr;
      if (!pr) { return; }

      const branch = pr.sourceRefName.replace("refs/heads/", "");
      const terminal = vscode.window.createTerminal("PR Checkout");
      terminal.show();
      terminal.sendText(`git fetch origin ${branch} && git checkout ${branch}`);
    })
  );

  // Copy PR link to clipboard
  context.subscriptions.push(
    vscode.commands.registerCommand("azdo-pr.copyLink", async (element?: any) => {
      const pr = element?.pr;
      if (!pr) { return; }
      const cfg = getConfig();
      const url = `https://dev.azure.com/${cfg.org}/${encodeURIComponent(cfg.project)}/_git/${encodeURIComponent(pr.repository.name)}/pullrequest/${pr.pullRequestId}`;
      await vscode.env.clipboard.writeText(url);
      vscode.window.showInformationMessage(`PR #${pr.pullRequestId} link copied!`);
    })
  );

  // ── Filters: age and repo ────────────────────────────────────────

  // Filter by PR age
  context.subscriptions.push(
    vscode.commands.registerCommand("azdo-pr.filterByAge", async () => {
      const keys = Object.keys(AGE_FILTER_LABELS) as AgeFilter[];
      const items = keys.map(k => ({
        label: `${k === treeProvider.ageFilter ? "$(check) " : ""}${AGE_FILTER_LABELS[k]}`,
        key: k,
      }));
      const picked = await vscode.window.showQuickPick(items, {
        title: "Filter PRs by age",
        placeHolder: `Current: ${treeProvider.ageFilterLabel}`,
      });
      if (picked) { treeProvider.ageFilter = picked.key; }
    })
  );

  // Filter by repo
  context.subscriptions.push(
    vscode.commands.registerCommand("azdo-pr.filterByRepo", async () => {
      const repos = treeProvider.getRepoNames();
      const items = [
        { label: `${treeProvider.repoFilter === null ? "$(check) " : ""}All Repositories`, key: null as string | null },
        ...repos.map(r => ({
          label: `${treeProvider.repoFilter === r ? "$(check) " : ""}${r}`,
          key: r as string | null,
        })),
      ];
      const picked = await vscode.window.showQuickPick(items, {
        title: "Filter PRs by repository",
        placeHolder: treeProvider.repoFilter ?? "All repositories",
      });
      if (picked) { treeProvider.repoFilter = picked.key; }
    })
  );

  // Sign in with PAT
  context.subscriptions.push(
    vscode.commands.registerCommand("azdo-pr.setPat", async () => {
      const raw = await vscode.window.showInputBox({
        title: "Sign in with Personal Access Token",
        prompt: "Enter your Azure DevOps PAT (needs Code Read & Write scopes)",
        password: true,
        ignoreFocusOut: true,
        placeHolder: "Paste your PAT here",
      });
      if (!raw) { return; }

      const pat = raw.trim();

      const orgName = await vscode.window.showInputBox({
        title: "Organization",
        prompt: "Enter your Azure DevOps organization name",
        placeHolder: "e.g. my-company",
        value: getConfig().org || undefined,
        ignoreFocusOut: true,
      });
      if (!orgName) { return; }

      const valid = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "Validating PAT..." },
        async () => {
          try {
            await AzdoPrClient.listProjects(AzdoPrClient.patAuth(pat), orgName.trim());
            return true;
          } catch {
            return false;
          }
        }
      );
      if (!valid) {
        vscode.window.showErrorMessage(
          "PAT validation failed. Check that the token is correct, not expired, and has access to this organization."
        );
        return;
      }

      const org = orgName.trim();
      await _extContext.secrets.store(orgPatKey(org), pat);
      await _extContext.secrets.delete(PAT_SECRET_KEY);
      await vscode.workspace
        .getConfiguration("azdo-pr")
        .update("organization", org, vscode.ConfigurationTarget.Global);

      addSavedOrg(org, "pat");

      setSignedIn(true);
      updateStatusBar(undefined, `PAT (${org})`);
      vscode.window.showInformationMessage(`PAT saved for ${org}.`);
    })
  );

  // Clear PAT
  context.subscriptions.push(
    vscode.commands.registerCommand("azdo-pr.clearPat", async () => {
      const org = getConfig().org;
      if (org) {
        await _extContext.secrets.delete(orgPatKey(org));
        removeSavedOrg(org);
      }
      await _extContext.secrets.delete(PAT_SECRET_KEY);
      vscode.window.showInformationMessage("PAT removed. You can sign in with Microsoft or enter a new PAT.");
      await initClient(treeProvider, true);
    })
  );

  context.subscriptions.push(_treeView);
}

// ── internals ────────────────────────────────────────────────────────

async function initClient(
  treeProvider: PrTreeDataProvider,
  silent: boolean
) {
  const config = getConfig();
  const org = config.org;
  const project = config.project;

  if (_treeView) {
    _treeView.description = org && project ? `${org} / ${project}` : org || undefined;
  }

  if (!org) {
    treeProvider.setContext(null, "", "", null);
    return;
  }

  let authHeader: string | undefined;
  let session: vscode.AuthenticationSession | undefined;

  // PAT takes priority
  const pat = await getStoredPat(org);
  if (pat) {
    authHeader = AzdoPrClient.patAuth(pat);
    setSignedIn(true);
    updateStatusBar(undefined, `PAT (${org})`);
  } else {
    // OAuth fallback
    session = await getAzdoSession(silent, org);
    setSignedIn(!!session);
    updateStatusBar(session ?? undefined);

    if (session) {
      _extContext.globalState.update(orgAccountKey(org), session.account.id);
      _extContext.globalState.update("azdo-pr.activeAccountId", session.account.id);
      authHeader = AzdoPrClient.bearerAuth(session.accessToken);
    }
  }

  _currentAuthHeader = authHeader;

  if (!authHeader) {
    treeProvider.setContext(null, "", "", null);
    return;
  }

  // Fetch user profile for PR filtering (userId)
  let userId: string | null = null;
  try {
    const profile = await AzdoPrClient.getProfile(authHeader);
    userId = profile.id;
  } catch {
    // Non-fatal: "Assigned to Me" and "Created by Me" will be empty
  }

  treeProvider.setContext(authHeader, org, project, userId);
}

async function ensureAuth(): Promise<string | undefined> {
  const org = getConfig().org;
  const pat = await getStoredPat(org);
  if (pat) {
    setSignedIn(true);
    return AzdoPrClient.patAuth(pat);
  }

  const session = await getAzdoSession(false, org);
  setSignedIn(!!session);
  if (!session) { return undefined; }
  return AzdoPrClient.bearerAuth(session.accessToken);
}

function makeClient(authHeader: string): AzdoPrClient {
  const cfg = getConfig();
  return new AzdoPrClient(
    { org: cfg.org, project: cfg.project, baseUrl: `https://dev.azure.com/${cfg.org}` },
    authHeader
  );
}

async function loadCommentsForDiff(
  commentController: vscode.CommentController,
  pr: { pullRequestId: number; repository: { id: string; name: string } },
  repoId: string,
  rightUri: vscode.Uri,
  expandThreadId?: number
) {
  const auth = _currentAuthHeader;
  if (!auth) { return; }
  const client = makeClient(auth);

  // Dispose old threads when switching PR
  if (_activePrId !== pr.pullRequestId) {
    for (const t of _activeCommentThreads) { t.dispose(); }
    _activeCommentThreads = [];
    _activePrId = pr.pullRequestId;
  }

  try {
    const threads = await client.getThreads(repoId, pr.pullRequestId);
    const currentFile = rightUri.path === "/dev/null" ? "" : parseFileUri(rightUri).filePath;

    for (const thread of threads) {
      if (thread.isDeleted) { continue; }
      if (!thread.threadContext?.filePath) { continue; }
      if (thread.threadContext.filePath !== currentFile) { continue; }

      // Skip if already showing this thread
      if (_activeCommentThreads.some(t => (t as any)._azdoThreadId === thread.id)) { continue; }

      const line = thread.threadContext.rightFileStart?.line ?? 1;
      const range = new vscode.Range(line - 1, 0, line - 1, 0);

      const filteredComments = thread.comments.filter(c => !c.isDeleted && c.commentType !== "system");
      if (filteredComments.length === 0) { continue; }

      const vsComments: vscode.Comment[] = filteredComments.map(c => {
        const vc: any = {
          body: new vscode.MarkdownString(c.content),
          mode: vscode.CommentMode.Preview,
          author: { name: c.author.displayName },
          contextValue: "azdoComment",
        };
        vc._azdoCommentId = c.id;
        vc._azdoThreadId = thread.id;
        vc._azdoPrId = pr.pullRequestId;
        vc._azdoRepoId = repoId;
        return vc as vscode.Comment;
      });

      const vsThread = commentController.createCommentThread(rightUri, range, vsComments);
      vsThread.canReply = true;
      vsThread.contextValue = "azdoThread";
      vsThread.label = thread.status === "active" || thread.status === "1" ? "Active" : "Resolved";
      vsThread.collapsibleState = expandThreadId === thread.id
        ? vscode.CommentThreadCollapsibleState.Expanded
        : vscode.CommentThreadCollapsibleState.Collapsed;
      (vsThread as any)._azdoThreadId = thread.id;
      (vsThread as any)._azdoPrId = pr.pullRequestId;
      (vsThread as any)._azdoRepoId = repoId;

      _activeCommentThreads.push(vsThread);
    }
  } catch (err) {
    // Silently fail — comments are non-critical for diff viewing
  }
}

export function deactivate() {}
