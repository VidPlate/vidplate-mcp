#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'

import { readConfig } from './config.ts'
import { createVidPlateMcpServer } from './server.ts'
import { VERSION } from './version.ts'

const HELP = `vidplate-mcp ${VERSION}

MCP server for the VidPlate API (stdio). Lets Claude, Cursor, VS Code and other MCP clients list your
VidPlate templates, read their fields, render images, print files and videos from them, and fetch the
download links.

Environment:
  VIDPLATE_API_KEY        Required. A workspace key (vpk_live_... or vpk_test_...) from the VidPlate developer console.
  VIDPLATE_UPLOAD_ROOT    Optional. Only allow upload_file to read files inside this folder.
  VIDPLATE_API_BASE_URL   Optional. Default https://api.vidplate.app/v1.

Docs: https://vidplate.app/developers/mcp
`

async function main() {
    const args = process.argv.slice(2)
    if (args.includes('--help') || args.includes('-h')) {
        process.stdout.write(HELP)
        return
    }
    if (args.includes('--version') || args.includes('-v')) {
        process.stdout.write(`${VERSION}\n`)
        return
    }
    const config = readConfig()
    const server = createVidPlateMcpServer({ config })
    await server.connect(new StdioServerTransport())
    // stdout carries the protocol, so status goes to stderr. Never print the key.
    if (config.keyProblem) process.stderr.write(`VidPlate MCP server ${VERSION} started without a usable key: ${config.keyProblem}\n`)
    else process.stderr.write(`VidPlate MCP server ${VERSION} running (${config.keyMode} key).\n`)
}

main().catch((err) => {
    process.stderr.write(`VidPlate MCP server could not start: ${err instanceof Error ? err.message : String(err)}\n`)
    process.exit(1)
})
