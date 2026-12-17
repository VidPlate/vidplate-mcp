# VidPlate MCP server (`@vidplate/mcp`)

Render your VidPlate templates from Claude, Cursor, VS Code or any other MCP client. Ask for "a 4:5 and a 9:16 of the price drop template with the headline Now £19" and the assistant finds the template, checks its fields, starts the render and hands you the download links.

Docs: https://vidplate.app/developers/mcp. Source and issues: https://github.com/VidPlate/vidplate-mcp. MIT licence.

## What it can do

| Tool | What it does |
| --- | --- |
| `get_account` | The key's workspace, scopes and quotas (renders today, video minutes and static outputs this month). |
| `list_templates` | Your templates, with kind, availability, brand and formats. |
| `get_template_fields` | A template's fields (names, types, required, limits), format keys with sizes, and video durations. |
| `upload_file` | Uploads a local image, GLB model or font for an image, logo or model field. |
| `estimate_render` | A dry run: checks the values and reports what a render would count. Free, uses no quota. |
| `create_render` | Starts a render: images, print files or video, one output per format. |
| `get_render` | Status and progress, optionally waiting up to 120 seconds for it to finish. |
| `get_render_outputs` | Signed download links for the finished files. |
| `list_renders` | Recent renders, filtered by status, template or your external ID. |

The server only works with templates and renders. It has no generative AI tools.

## Before you start

1. A VidPlate API workspace (the free Sandbox works) with at least one published template.
2. An API key: in the console open API, then API keys. Tick `templates:read`, `renders:read` and `renders:write`, plus `uploads:write` if you want `upload_file`. A test key (`vpk_test_`) makes watermarked files kept for 24 hours, so it is a safe way to try it.
3. Node.js 18 or newer.

Renders run on your workspace's own render nodes (Browser Nodes or VidPlate Servers). If none is online, a render waits with the status `waiting_for_node` until one is.

## Install

### Claude Code

```sh
claude mcp add vidplate --env VIDPLATE_API_KEY=vpk_test_your_key -- npx -y @vidplate/mcp
```

### Claude Desktop

Settings, Developer, Edit Config, then add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "vidplate": {
      "command": "npx",
      "args": ["-y", "@vidplate/mcp"],
      "env": { "VIDPLATE_API_KEY": "vpk_test_your_key" }
    }
  }
}
```

### Cursor

`~/.cursor/mcp.json` (all projects) or `.cursor/mcp.json` (one project):

```json
{
  "mcpServers": {
    "vidplate": {
      "command": "npx",
      "args": ["-y", "@vidplate/mcp"],
      "env": { "VIDPLATE_API_KEY": "vpk_test_your_key" }
    }
  }
}
```

### VS Code

`.vscode/mcp.json`. VS Code asks for the key once and stores it securely:

```json
{
  "inputs": [
    { "type": "promptString", "id": "vidplate-key", "description": "VidPlate API key", "password": true }
  ],
  "servers": {
    "vidplate": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@vidplate/mcp"],
      "env": { "VIDPLATE_API_KEY": "${input:vidplate-key}" }
    }
  }
}
```

## Settings

| Variable | |
| --- | --- |
| `VIDPLATE_API_KEY` | Required. `vpk_live_...` or `vpk_test_...`. Plugin and extension keys do not work. |
| `VIDPLATE_UPLOAD_ROOT` | Optional. `upload_file` only reads files inside this folder. |
| `VIDPLATE_API_BASE_URL` | Optional. Default `https://api.vidplate.app/v1`. |

## Safety

- Every call uses your own key, so your plan, quotas, scopes, template and brand restrictions and rate limits all apply. The server retries a short rate limit wait, and never retries a used-up quota.
- The key is never printed, logged or returned to the assistant.
- `create_render` and `upload_file` are marked as actions that change things, so MCP clients ask before running them.
- Use a key restricted to the templates the assistant should see.

## Try the API in Postman

Want to see the calls the tools make? Every VidPlate API endpoint is in our public Postman workspace: https://www.postman.com/vidplate/vidplate. Fork the collection and environment and set `api_key` to your test key.

## Develop

```sh
git clone https://github.com/VidPlate/vidplate-mcp.git && cd vidplate-mcp
npm install
npm run typecheck
npm test          # mocked API, no network
npm run build
```
