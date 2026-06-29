# figma-notion-comments

Bi-directional Figma ↔ Notion comment sync, running as a Cloudflare Worker on a cron schedule. Scoped to a single Figma page.

## How it works

**Figma → Notion:** Every run fetches all top-level comments from the Figma file, filters to those anchored to a node on the target page, and upserts them into the Notion database keyed by Figma comment ID. Figma is the source of truth for comment text — Notion rows are always overwritten.

**Notion → Figma:** Rows that have a Node ID URL but no Comment ID are posted as new comments to Figma, anchored to that node. The Comment ID is written back to Notion afterward. Rows with Status set to **Resolved** will resolve the corresponding Figma comment.

**Deletion safety:** Deleting a Notion row has no effect on Figma. Only setting Status to Resolved resolves a comment.

## Notion database schema

Create a database with exactly these property names and types:

| Property   | Type   | Notes                                                            |
|------------|--------|------------------------------------------------------------------|
| Content    | Title  | Comment text (Figma is authoritative)                            |
| Comment ID | Text   | Figma comment ID — do not edit                                   |
| Node ID    | URL    | Figma deep link (`?node-id=…`); also used to anchor new comments |
| Author     | Text   | Figma username                                                   |
| Created At | Date   | ISO 8601                                                         |
| Status     | Select | `Open` or `Resolved` — set to Resolved to resolve in Figma      |

## Setup

### 1. Install dependencies

```bash
npm install
```

### 2. Create a Figma personal access token

Go to Figma → Account settings → Personal access tokens → Create new token. Enable these scopes:

- `file_comments:read` — read comments
- `file_comments:write` — post and resolve comments
- `file_content:read` — read the page node tree to filter comments by page

### 3. Create a Notion integration

Go to https://www.notion.so/my-integrations → New integration.
Grant **Read content**, **Update content**, and **Insert content** capabilities.
Copy the **Internal Integration Secret** (starts with `secret_...`) — this is your `NOTION_TOKEN`.

Share the target database with the integration: open the database → **···** (top right) → **Connections** → add your integration.

### 4. Find your credentials

**Figma file key** — from the file URL:
```
https://www.figma.com/design/GBTEnfup7Snp10yVSYnCZH/My-File
                              ^^^^^^^^^^^^^^^^^^^^^^
```

**Figma page ID** — run this, then find your page by name in the output:
```bash
curl -H "X-Figma-Token: YOUR_FIGMA_PAT" \
  "https://api.figma.com/v1/files/YOUR_FILE_KEY?depth=1" \
  | python3 -c "
import json, sys
data = json.load(sys.stdin)
for page in data['document']['children']:
    print(page['id'], page['name'])
"
```
The ID looks like `23702:9336`. Use the whole page as `FIGMA_PAGE_ID` to sync all comments on it.

**Notion database ID** — from the database URL:
```
https://www.notion.so/your-workspace/83b2d7e4a1c049f8b3e5d6f2a0c91234?v=...
                                     ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
```

### 5. Configure secrets

For local testing, create a `.dev.vars` file (automatically gitignored by wrangler):

```
FIGMA_PAT=figd_...
NOTION_TOKEN=secret_...
FIGMA_FILE_KEY=GBTEnfup7Snp10yVSYnCZH
FIGMA_PAGE_ID=23702:9336
NOTION_DATABASE_ID=83b2d7e4...
```

For deployment, store each value as a Worker secret:

```bash
npx wrangler secret put FIGMA_PAT
npx wrangler secret put NOTION_TOKEN
npx wrangler secret put FIGMA_FILE_KEY
npx wrangler secret put FIGMA_PAGE_ID
npx wrangler secret put NOTION_DATABASE_ID
```

Run each command without arguments — wrangler will prompt you to paste the value so it never appears in your shell history.

### 6. Deploy

```bash
npm run deploy
```

The worker runs every 5 minutes (configurable in `wrangler.toml` under `[triggers].crons`).

### 7. Manual trigger (testing)

```bash
# Run locally
npx wrangler dev
curl http://localhost:8787/sync

# Trigger the deployed worker
curl https://figma-notion-comments.<your-subdomain>.workers.dev/sync
```

## Configuration

Edit `wrangler.toml` to change the cron schedule:

```toml
[triggers]
crons = ["*/5 * * * *"]   # every 5 minutes
# crons = ["0 * * * *"]   # every hour
```

## Limitations

- Only top-level comments are synced — replies are skipped.
- Only comments anchored to a node are synced — file-level comments have no page affiliation and are excluded.
- Figma comment text is not editable via Notion — changes are overwritten on the next sync.
- The Figma REST API resolves a comment via `DELETE /v1/files/:key/comments/:id` — the comment becomes resolved, not permanently deleted.
- To create a new comment from Notion: add a row with a Node ID URL and Content, leave Comment ID empty. The worker posts it to Figma and writes the Comment ID back.
