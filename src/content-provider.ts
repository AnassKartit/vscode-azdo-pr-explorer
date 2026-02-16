import * as vscode from "vscode";
import { AzdoPrClient } from "./azdo-pr-client";

export const AZDO_PR_SCHEME = "azdo-pr";

export function buildFileUri(
  org: string,
  project: string,
  repoId: string,
  commitId: string,
  filePath: string,
  prId?: number
): vscode.Uri {
  let q = `org=${encodeURIComponent(org)}&project=${encodeURIComponent(project)}&repo=${encodeURIComponent(repoId)}&commit=${encodeURIComponent(commitId)}`;
  if (prId !== undefined) { q += `&prId=${prId}`; }
  return vscode.Uri.from({
    scheme: AZDO_PR_SCHEME,
    path: filePath,
    query: q,
  });
}

export function parseFileUri(uri: vscode.Uri): {
  org: string;
  project: string;
  repoId: string;
  commitId: string;
  filePath: string;
  prId: number | undefined;
} {
  const params = new URLSearchParams(uri.query);
  const rawPrId = params.get("prId");
  return {
    org: decodeURIComponent(params.get("org") ?? ""),
    project: decodeURIComponent(params.get("project") ?? ""),
    repoId: decodeURIComponent(params.get("repo") ?? ""),
    commitId: decodeURIComponent(params.get("commit") ?? ""),
    filePath: uri.path,
    prId: rawPrId ? Number(rawPrId) : undefined,
  };
}

export class AzdoPrContentProvider implements vscode.TextDocumentContentProvider {
  private _onDidChange = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this._onDidChange.event;

  private cache = new Map<string, string>();
  private authFactory: () => string | undefined;

  constructor(authFactory: () => string | undefined) {
    this.authFactory = authFactory;
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    // Empty file placeholder (for new/deleted files)
    if (uri.path === "/dev/null") { return ""; }

    const cacheKey = uri.toString();
    const cached = this.cache.get(cacheKey);
    if (cached !== undefined) { return cached; }

    const { org, project, repoId, commitId, filePath } = parseFileUri(uri);
    const authHeader = this.authFactory();
    if (!authHeader) {
      throw new Error("Not authenticated. Please sign in first.");
    }

    const client = new AzdoPrClient(
      { org, project, baseUrl: `https://dev.azure.com/${org}` },
      authHeader
    );

    try {
      const content = await client.getFileContent(repoId, filePath, commitId);
      this.cache.set(cacheKey, content);
      return content;
    } catch (err) {
      if (err instanceof Error && err.message.includes("404")) {
        this.cache.set(cacheKey, "");
        return "";
      }
      throw err;
    }
  }

  clearCache() {
    this.cache.clear();
  }
}
