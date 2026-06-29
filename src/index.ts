export interface Env {
  FIGMA_PAT: string;
  NOTION_TOKEN: string;
  FIGMA_FILE_KEY: string;
  FIGMA_PAGE_ID: string;
  NOTION_DATABASE_ID: string;
}

// ─── Figma types ─────────────────────────────────────────────────────────────

interface FigmaComment {
  id: string;
  message: string;
  file_key: string;
  parent_id: string;
  user: { handle: string };
  created_at: string;
  resolved_at: string | null;
  client_meta?: { node_id?: string };
  order_id: string;
}

interface FigmaCommentsResponse {
  comments: FigmaComment[];
}

interface FigmaNode {
  id: string;
  children?: FigmaNode[];
}

interface FigmaNodesResponse {
  nodes: Record<string, { document: FigmaNode } | null>;
}

// ─── Notion types ─────────────────────────────────────────────────────────────

interface NotionPage {
  id: string;
  properties: Record<string, NotionProperty>;
}

type NotionProperty =
  | { type: "title"; title: Array<{ plain_text: string }> }
  | { type: "rich_text"; rich_text: Array<{ plain_text: string }> }
  | { type: "select"; select: { name: string } | null }
  | { type: "date"; date: { start: string } | null }
  | { type: "url"; url: string | null };

type CommentStatus = "Open" | "Resolved";

interface NotionQueryResponse {
  results: NotionPage[];
  has_more: boolean;
  next_cursor: string | null;
}

// ─── API helpers ──────────────────────────────────────────────────────────────

async function figmaGet<T>(path: string, pat: string): Promise<T> {
  const res = await fetch(`https://api.figma.com/v1${path}`, {
    headers: { "X-Figma-Token": pat },
  });
  if (!res.ok) throw new Error(`Figma ${path} → ${res.status}: ${await res.text()}`);
  return res.json() as Promise<T>;
}

async function figmaPost<T>(path: string, pat: string, body: unknown): Promise<T> {
  const res = await fetch(`https://api.figma.com/v1${path}`, {
    method: "POST",
    headers: { "X-Figma-Token": pat, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Figma POST ${path} → ${res.status}: ${await res.text()}`);
  return res.json() as Promise<T>;
}

async function figmaDelete(path: string, pat: string): Promise<void> {
  const res = await fetch(`https://api.figma.com/v1${path}`, {
    method: "DELETE",
    headers: { "X-Figma-Token": pat },
  });
  if (!res.ok) throw new Error(`Figma DELETE ${path} → ${res.status}: ${await res.text()}`);
}

async function notionPost<T>(path: string, token: string, body: unknown): Promise<T> {
  const res = await fetch(`https://api.notion.com/v1${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "Notion-Version": "2022-06-28",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Notion POST ${path} → ${res.status}: ${await res.text()}`);
  return res.json() as Promise<T>;
}

async function notionPatch<T>(path: string, token: string, body: unknown): Promise<T> {
  const res = await fetch(`https://api.notion.com/v1${path}`, {
    method: "PATCH",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "Notion-Version": "2022-06-28",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Notion PATCH ${path} → ${res.status}: ${await res.text()}`);
  return res.json() as Promise<T>;
}

// ─── Notion property readers ──────────────────────────────────────────────────

function getText(page: NotionPage, name: string): string {
  const prop = page.properties[name];
  if (!prop) return "";
  if (prop.type === "title") return prop.title[0]?.plain_text ?? "";
  if (prop.type === "rich_text") return prop.rich_text[0]?.plain_text ?? "";
  if (prop.type === "url") return prop.url ?? "";
  return "";
}

function getSelect(page: NotionPage, name: string): string {
  const prop = page.properties[name];
  return prop?.type === "select" ? (prop.select?.name ?? "") : "";
}

/** Recursively collects every node ID in a Figma subtree. */
function collectNodeIds(node: FigmaNode, out: Set<string>): void {
  out.add(node.id);
  for (const child of node.children ?? []) {
    collectNodeIds(child, out);
  }
}

/** Fetches all node IDs belonging to a Figma page. */
async function fetchPageNodeIds(fileKey: string, pageId: string, pat: string): Promise<Set<string>> {
  const data = await figmaGet<FigmaNodesResponse>(
    `/files/${fileKey}/nodes?ids=${encodeURIComponent(pageId)}`,
    pat
  );
  const pageNode = data.nodes[pageId];
  if (!pageNode) throw new Error(`Page ${pageId} not found in file ${fileKey}`);
  const ids = new Set<string>();
  collectNodeIds(pageNode.document, ids);
  return ids;
}

/** Extracts ?node-id= from a Figma URL, or returns the raw value if it's already a plain node ID. */
function parseNodeId(value: string): string {
  try {
    const url = new URL(value);
    return url.searchParams.get("node-id") ?? "";
  } catch {
    return value; // not a URL — treat as raw node ID
  }
}

function figmaNodeUrl(fileKey: string, nodeId: string, commentId?: string): string {
  const url = new URL(`https://www.figma.com/file/${fileKey}`);
  if (nodeId) url.searchParams.set("node-id", nodeId);
  if (commentId) url.searchParams.set("comment", commentId);
  return url.toString();
}

// ─── Notion database query (handles pagination) ───────────────────────────────

async function queryAllNotionPages(
  databaseId: string,
  token: string
): Promise<NotionPage[]> {
  const pages: NotionPage[] = [];
  let cursor: string | null = null;

  do {
    const body: Record<string, unknown> = { page_size: 100 };
    if (cursor) body.start_cursor = cursor;

    const res = await notionPost<NotionQueryResponse>(
      `/databases/${databaseId}/query`,
      token,
      body
    );
    pages.push(...res.results);
    cursor = res.has_more ? res.next_cursor : null;
  } while (cursor);

  return pages;
}

// ─── Notion page builder ──────────────────────────────────────────────────────

function buildNotionProperties(comment: FigmaComment, fileKey: string): Record<string, unknown> {
  const nodeId = comment.client_meta?.node_id ?? "";
  const nodeUrl = nodeId ? figmaNodeUrl(fileKey, nodeId, comment.id) : null;
  const status: CommentStatus = comment.resolved_at !== null ? "Resolved" : "Open";

  return {
    "Comment ID": { rich_text: [{ text: { content: comment.id } }] },
    Content: { title: [{ text: { content: comment.message } }] },
    "Node ID": { url: nodeUrl },
    Author: { rich_text: [{ text: { content: comment.user.handle } }] },
    "Created At": { date: { start: comment.created_at } },
    Status: { select: { name: status } },
  };
}

// ─── Main sync logic ──────────────────────────────────────────────────────────

async function sync(env: Env): Promise<void> {
  const { FIGMA_PAT, NOTION_TOKEN, FIGMA_FILE_KEY, FIGMA_PAGE_ID, NOTION_DATABASE_ID } = env;

  // 1. Fetch all Figma comments and the set of node IDs on the target page
  const [{ comments }, pageNodeIds] = await Promise.all([
    figmaGet<FigmaCommentsResponse>(`/files/${FIGMA_FILE_KEY}/comments`, FIGMA_PAT),
    fetchPageNodeIds(FIGMA_FILE_KEY, FIGMA_PAGE_ID, FIGMA_PAT),
  ]);

  // Top-level comments anchored to a node on the target page
  const topLevel = comments.filter(
    (c) =>
      (!c.parent_id || c.parent_id === c.id || c.parent_id === "") &&
      c.client_meta?.node_id &&
      pageNodeIds.has(c.client_meta.node_id)
  );

  // 2. Fetch all Notion rows
  const notionPages = await queryAllNotionPages(NOTION_DATABASE_ID, NOTION_TOKEN);

  // Index Notion pages by Figma comment ID
  const notionByCommentId = new Map<string, NotionPage>();
  for (const page of notionPages) {
    const cid = getText(page, "Comment ID");
    if (cid) notionByCommentId.set(cid, page);
  }

  // 3. Figma → Notion: upsert all Figma comments
  // Figma is source of truth for content and resolved state — always overwrite.
  for (const comment of topLevel) {
    const existing = notionByCommentId.get(comment.id);
    const props = buildNotionProperties(comment, FIGMA_FILE_KEY);

    if (existing) {
      await notionPatch(`/pages/${existing.id}`, NOTION_TOKEN, { properties: props });
    } else {
      await notionPost(`/pages`, NOTION_TOKEN, {
        parent: { database_id: NOTION_DATABASE_ID },
        properties: props,
      });
    }
  }

  const figmaCommentMap = new Map(topLevel.map((c) => [c.id, c]));

  // 4. Notion → Figma
  for (const page of notionPages) {
    const commentId = getText(page, "Comment ID");
    const nodeIdField = getText(page, "Node ID"); // stored as a Figma URL
    const nodeId = parseNodeId(nodeIdField);
    const status = getSelect(page, "Status") as CommentStatus | "";

    // Row has a Node ID URL but no Comment ID → POST new comment to Figma
    if (!commentId && nodeId) {
      const content = getText(page, "Content");
      if (!content) continue;

      const newComment = await figmaPost<{ comment: FigmaComment }>(
        `/files/${FIGMA_FILE_KEY}/comments`,
        FIGMA_PAT,
        { message: content, client_meta: { node_id: nodeId } }
      );

      // Write the Figma comment ID back; update Node ID URL to include the comment anchor
      const updatedNodeUrl = figmaNodeUrl(FIGMA_FILE_KEY, nodeId, newComment.comment.id);

      await notionPatch(`/pages/${page.id}`, NOTION_TOKEN, {
        properties: {
          "Comment ID": { rich_text: [{ text: { content: newComment.comment.id } }] },
          "Node ID": { url: updatedNodeUrl },
        },
      });

      continue;
    }

    // Row marked Resolved and Figma comment is still open → resolve it in Figma
    if (commentId && status === "Resolved") {
      const figmaComment = figmaCommentMap.get(commentId);
      if (figmaComment && figmaComment.resolved_at === null) {
        // Figma resolves a comment via DELETE — it becomes resolved, not permanently deleted.
        await figmaDelete(`/files/${FIGMA_FILE_KEY}/comments/${commentId}`, FIGMA_PAT);
      }
    }
  }

  console.log(
    `Sync complete. Figma comments: ${topLevel.length}, Notion rows: ${notionPages.length}`
  );
}

// ─── Worker entry point ───────────────────────────────────────────────────────

export default {
  async scheduled(_event: ScheduledEvent, env: Env, _ctx: ExecutionContext): Promise<void> {
    await sync(env);
  },

  // Allow manual trigger via HTTP for testing
  async fetch(request: Request, env: Env): Promise<Response> {
    if (new URL(request.url).pathname === "/sync") {
      try {
        await sync(env);
        return new Response("Sync complete", { status: 200 });
      } catch (err) {
        return new Response(String(err), { status: 500 });
      }
    }
    return new Response("figma-notion-comments worker", { status: 200 });
  },
} satisfies ExportedHandler<Env>;
