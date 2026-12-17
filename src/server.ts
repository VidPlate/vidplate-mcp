import { readFile as fsReadFile, stat as fsStat } from 'node:fs/promises'
import { basename, extname, relative, resolve, isAbsolute } from 'node:path'

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { TERMINAL_RENDER_STATUSES, VidPlateClient, type FetchLike } from '@vidplate/api'
import { z } from 'zod'

import { readConfig, redactSecrets, type ServerConfig } from './config.ts'
import { errorResult, problemResult, type ToolResult } from './errors.ts'
import { VERSION } from './version.ts'

export type ServerDeps = {
    config?: ServerConfig
    /** The API client. Default: one made from config, with a short retry budget. */
    client?: VidPlateClient | null
    /** Used for the client and for the upload PUT. Default: global fetch. */
    fetch?: FetchLike
    sleep?: (ms: number) => Promise<void>
    readFile?: (path: string) => Promise<Uint8Array>
    stat?: (path: string) => Promise<{ size: number; isFile(): boolean }>
}

const SERVER_INSTRUCTIONS = `VidPlate renders videos, images and print files from templates a workspace has designed in VidPlate. The usual flow:
1. list_templates to find a template (only kind "static" templates, or ones with availability "available", can render now).
2. get_template_fields to learn its field names, which are required, their limits, and its format keys.
3. Optional: upload_file for image, logo or 3D model fields, then pass { "upload_id": "upl_..." } as the field value.
4. estimate_render to check the values without rendering (free, uses no quota).
5. create_render with the field values and one output per format. Renders run on the workspace's own render nodes, so a render can wait (status waiting_for_node) until one is online.
6. get_render with wait_seconds to follow it, then get_render_outputs for download links.
Every call uses the user's own API key, so their plan, quotas, scopes and rate limits apply. Ask before creating many renders.`

const RENDER_PRESETS = ['tiktok', 'reels', 'youtube_shorts', 'youtube', 'meta_feed', 'meta_stories', 'linkedin_feed', 'snapchat_ads'] as const
const RENDER_STATUSES = ['queued', 'waiting_for_node', 'rendering', 'completed', 'failed', 'cancelled', 'expired'] as const

const CONTENT_TYPES: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.glb': 'model/gltf-binary',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.mp4': 'video/mp4',
    '.mov': 'video/quicktime',
    '.webm': 'video/webm',
    '.mp3': 'audio/mpeg',
    '.m4a': 'audio/x-m4a',
    '.aac': 'audio/aac',
    '.wav': 'audio/wav',
    '.ogg': 'audio/ogg',
}

const outputSchema = z
    .object({
        format: z.string().min(1).max(80).optional().describe('A format key from get_template_fields, for example "feed_4x5" or "story_9x16".'),
        duration_seconds: z.number().positive().optional().describe('Video only. One of the template\'s durations.'),
        preset: z.enum(RENDER_PRESETS).optional().describe('Video only. A platform preset that sets resolution, frame rate, codec, quality and file size together.'),
        resolution: z.enum(['720p', '1080p', '1440p', '2160p']).optional().describe('Video only. The short edge in pixels. Default: the template\'s own setting.'),
        fps: z.union([z.literal(24), z.literal(25), z.literal(30), z.literal(50), z.literal(60)]).optional().describe('Video only. Frames per second.'),
        codec: z.enum(['h264', 'hevc', 'vp9', 'av1', 'prores_422', 'prores_422_hq', 'prores_4444']).optional().describe('Video only. Default h264 (MP4).'),
        quality: z.enum(['standard', 'high', 'max']).optional().describe('Video only.'),
        max_file_size_mb: z.number().min(0.1).max(4096).optional().describe('Video only. The largest the file may be, in megabytes.'),
        image_format: z.enum(['png', 'jpg', 'webp']).optional().describe('Static only. Default png.'),
        image_quality: z.number().int().min(1).max(100).optional().describe('Static only, jpg or webp. Default 90.'),
        output: z.enum(['pdf_print', 'pdf_print_cmyk', 'tiff_print', 'tiff_print_cmyk']).optional().describe('Static only. A print-ready file instead of an image. Needs print_size.'),
        print_size: z
            .union([z.string(), z.object({ width: z.number().positive(), height: z.number().positive(), unit: z.enum(['mm', 'in', 'px']), ppi: z.number().int().optional() })])
            .optional()
            .describe('Print only. A size such as "A4", "A5", "letter" or "business_card_uk", or { width, height, unit }.'),
    })
    .passthrough()
    .describe('One file to make. Give format (or output for print). Other output settings from the VidPlate API docs are passed through as given.')

const renderInputShape = {
    template_id: z.string().regex(/^tpl_/, 'Use a template ID that starts with tpl_ (from list_templates or get_template_fields).').describe('The template ID (tpl_...).'),
    template_version: z.union([z.number().int().min(1), z.literal('latest')]).optional().describe('A version number, or "latest" (the default).'),
    fields: z.record(z.unknown()).optional().describe('Field values keyed by the template\'s field names, for example { "HEADLINE": "Now £19", "PRODUCT_SHOT": { "upload_id": "upl_..." } }.'),
    variants: z.array(z.record(z.unknown())).min(1).max(50).optional().describe('Several content variants in one render, each merged over fields. Up to 50 for static templates.'),
    outputs: z.array(outputSchema).min(1).max(8).describe('The files to make: one per format (and, for video, per duration). Up to 8.'),
    brand_id: z.string().regex(/^brd_/).optional().describe('A brand to apply (logo, fonts, colours). Default: the template\'s own brand.'),
    external_id: z.string().min(1).max(200).optional().describe('Your own reference, such as a SKU. Do not put personal data here.'),
    metadata: z.record(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional().describe('Up to 20 keys of your own data, returned on the render. Do not put personal data here.'),
}

type RenderInput = {
    template_id: string
    template_version?: number | 'latest'
    fields?: Record<string, unknown>
    variants?: Array<Record<string, unknown>>
    outputs: Array<Record<string, unknown>>
    brand_id?: string
    external_id?: string
    metadata?: Record<string, string | number | boolean | null>
}

type AnyObject = Record<string, any>

function renderBody(input: RenderInput) {
    const body: AnyObject = { template_id: input.template_id, outputs: input.outputs }
    for (const key of ['template_version', 'fields', 'variants', 'brand_id', 'external_id', 'metadata'] as const) {
        if (input[key] !== undefined) body[key] = input[key]
    }
    return body
}

function summariseRender(render: AnyObject) {
    const status = render.status as string | undefined
    let next_step: string | undefined
    if (status === 'completed') next_step = 'Call get_render_outputs for the download links.'
    else if (status === 'waiting_for_node') {
        next_step = 'Waiting for one of the workspace\'s render nodes (a Browser Node or a VidPlate Server) to come online. It renders as soon as one is available, until its deadline.'
    } else if (status === 'queued' || status === 'rendering') next_step = 'Still going. Call get_render again with wait_seconds to follow it.'
    else if (status === 'failed') next_step = 'Some or all outputs failed: see each output\'s failure_code. The VidPlate app link shows more.'
    return {
        id: render.id,
        status,
        waiting_reason: render.waiting_reason,
        kind: render.kind,
        template_id: render.template_id,
        template_version: render.template_version,
        progress: render.progress,
        outputs: Array.isArray(render.outputs)
            ? render.outputs.map((o: AnyObject) => ({
                  id: o.id,
                  format: o.format,
                  variant_index: o.variant_index,
                  status: o.status,
                  width: o.width,
                  height: o.height,
                  duration_seconds: o.duration_seconds,
                  mime_type: o.mime_type,
                  failure_code: o.failure_code,
              }))
            : undefined,
        external_id: render.external_id,
        created_at: render.created_at,
        completed_at: render.completed_at,
        deadline_at: render.deadline_at,
        app_url: render.app_url,
        next_step,
    }
}

function summariseTemplate(t: AnyObject) {
    return {
        id: t.id,
        name: t.name,
        description: t.description,
        kind: t.kind,
        availability: t.availability,
        brand_id: t.brand_id,
        formats: t.formats,
        latest_version: t.latest_version,
        updated_at: t.updated_at,
    }
}

const isFinal = (status: unknown) => typeof status === 'string' && TERMINAL_RENDER_STATUSES.includes(status)

export function createVidPlateMcpServer(deps: ServerDeps = {}): McpServer {
    const config = deps.config ?? readConfig()
    const fetchImpl: FetchLike = deps.fetch ?? ((input, init) => fetch(input, init))
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
    const readFile = deps.readFile ?? ((path: string) => fsReadFile(path))
    const stat = deps.stat ?? ((path: string) => fsStat(path))
    const client =
        deps.client !== undefined
            ? deps.client
            : config.apiKey
              ? new VidPlateClient({ apiKey: config.apiKey, baseUrl: config.baseUrl, fetch: fetchImpl, sleep, maxRetries: 2, maxRetryAfterSeconds: 30, userAgent: `vidplate-mcp/${VERSION}` })
              : null

    const server = new McpServer({ name: 'vidplate', title: 'VidPlate', version: VERSION, websiteUrl: 'https://vidplate.app/developers/mcp' }, { instructions: SERVER_INSTRUCTIONS })

    const ok = (value: unknown): ToolResult => ({ content: [{ type: 'text', text: redactSecrets(JSON.stringify(value, null, 2), config.apiKey) }] })

    /** Runs a tool body with the client, turning every failure into a readable tool error. */
    const run = async (body: (c: VidPlateClient) => Promise<ToolResult>): Promise<ToolResult> => {
        if (!client) return problemResult(config.keyProblem ?? 'No API key is set. Add VIDPLATE_API_KEY to this MCP server\'s environment.')
        try {
            return await body(client)
        } catch (err) {
            return errorResult(err, config.apiKey)
        }
    }

    // The SDK's typed call() wants exact operation types; tool inputs are already validated by zod, so go through one loose door.
    const call = (c: VidPlateClient, id: string, args: AnyObject = {}) => (c.call as unknown as (id: string, args: AnyObject) => Promise<AnyObject>)(id, args)

    server.registerTool(
        'get_account',
        {
            title: 'Get account and quotas',
            description: 'Shows the workspace this API key belongs to, whether it is a live or test key, its scopes and restrictions, and its quotas: renders today, video minutes and static outputs this month, with what is left and when each resets. Use it before a large batch, or when a render is refused for quota.',
            inputSchema: {},
            annotations: { readOnlyHint: true, openWorldHint: true },
        },
        async () => run(async (c) => ok(await call(c, 'getKeyContext'))),
    )

    server.registerTool(
        'list_templates',
        {
            title: 'List templates',
            description: 'Lists the workspace\'s templates this key may use, newest first: ID, name, kind (static for images and print, video for video), availability, brand and formats with their pixel sizes. Templates with availability "coming_soon" cannot render yet. Page through with starting_after.',
            inputSchema: {
                kind: z.enum(['static', 'video']).optional().describe('Only static (image and print) or only video templates.'),
                brand_id: z.string().regex(/^brd_/).optional().describe('Only templates of this brand.'),
                limit: z.number().int().min(1).max(100).optional().describe('How many to return, 1 to 100. Default 20.'),
                starting_after: z.string().regex(/^tpl_/).optional().describe('The next_cursor from the previous page.'),
            },
            annotations: { readOnlyHint: true, openWorldHint: true },
        },
        async (args) =>
            run(async (c) => {
                const page = await call(c, 'listTemplates', { query: { ...args, limit: args.limit ?? 20 } })
                return ok({ templates: (page.data ?? []).map(summariseTemplate), has_more: page.has_more ?? false, next_cursor: page.next_cursor ?? null })
            }),
    )

    server.registerTool(
        'get_template_fields',
        {
            title: 'Get a template\'s fields and formats',
            description: 'Everything needed to render a template: its field names, types, which are required, labels, defaults and limits (such as maximum text length, allowed options and media types), plus its format keys with pixel sizes and, for video, its durations. Accepts a tpl_ ID or the 24 character template code copied from VidPlate. Image, logo and 3D model fields take { "upload_id": "upl_..." } from upload_file.',
            inputSchema: {
                template_id: z.string().min(1).max(64).describe('A template ID (tpl_...) or the 24 character template code from VidPlate.'),
                version: z.string().regex(/^(latest|[1-9][0-9]*)$/).optional().describe('"latest" (the default) or a published version number.'),
            },
            annotations: { readOnlyHint: true, openWorldHint: true },
        },
        async ({ template_id, version }) =>
            run(async (c) => {
                const fields = await call(c, 'getTemplateFieldsByCode', { path: { template_code: template_id }, query: version ? { version } : undefined })
                let formats: unknown
                let durations: unknown
                try {
                    const v = await call(c, 'getTemplateVersion', { path: { template_id: fields.template_id, version: String(fields.version ?? version ?? 'latest') } })
                    formats = v.formats
                    durations = v.durations_seconds
                } catch {
                    // Fields are still useful without the formats; create_render reports an unknown format clearly.
                }
                return ok({
                    template_id: fields.template_id,
                    template_code: fields.template_code,
                    kind: fields.kind,
                    version: fields.version,
                    status: fields.status,
                    formats,
                    durations_seconds: durations,
                    fields: fields.fields,
                    how_to_render: 'Pass fields keyed by name to create_render, with one output per format key (and per duration for video).',
                })
            }),
    )

    server.registerTool(
        'upload_file',
        {
            title: 'Upload a file for a template field',
            description: 'Uploads a file from this computer to the VidPlate workspace, for use as a field value ({ "upload_id": "upl_..." }) in a render: PNG, JPEG or WebP images up to 50 MB and 16.7 megapixels, GLB 3D models up to 100 MB, and fonts. The file is checked and its status becomes ready or rejected (with the reason). Only upload files the user has asked to use.',
            inputSchema: {
                path: z.string().min(1).describe('The full path of the file on this computer.'),
            },
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        },
        async ({ path }) =>
            run(async (c) => {
                const full = resolve(path)
                if (config.uploadRoot) {
                    const rel = relative(resolve(config.uploadRoot), full)
                    if (rel.startsWith('..') || isAbsolute(rel)) return problemResult(`This server only uploads files inside ${config.uploadRoot} (VIDPLATE_UPLOAD_ROOT).`)
                }
                const contentType = CONTENT_TYPES[extname(full).toLowerCase()]
                if (!contentType) return problemResult(`VidPlate does not take ${extname(full) || 'files without an extension'} uploads. Use PNG, JPEG, WebP, GLB or a font file.`)
                let info: { size: number; isFile(): boolean }
                try {
                    info = await stat(full)
                } catch {
                    return problemResult(`No file found at ${full}.`)
                }
                if (!info.isFile() || info.size < 1) return problemResult(`${full} is not a file with content.`)
                const upload = await call(c, 'createUpload', { body: { filename: basename(full).slice(0, 200), content_type: contentType, size_bytes: info.size, purpose: 'render_input' } })
                const target = upload.upload as { method?: string; url?: string; headers?: Record<string, string> } | undefined
                if (!target?.url) return problemResult('VidPlate did not return an upload link. Try again.')
                const bytes = await readFile(full)
                const put = await fetchImpl(target.url, { method: target.method ?? 'PUT', headers: target.headers ?? { 'content-type': contentType }, body: bytes as unknown as BodyInit })
                if (!put.ok) return problemResult(`The file could not be sent to storage (HTTP ${put.status}). Try again; the upload link lasts one hour.`)
                const done = await call(c, 'completeUpload', { path: { upload_id: upload.id } })
                return ok({
                    upload_id: done.id,
                    status: done.status,
                    kind: done.kind,
                    width: done.width,
                    height: done.height,
                    rejected_reason: done.rejected_reason,
                    use_as_field_value: done.status === 'ready' ? { upload_id: done.id } : undefined,
                })
            }),
    )

    server.registerTool(
        'estimate_render',
        {
            title: 'Check a render without making it',
            description: 'A dry run of create_render: checks the field values and outputs against the template, and reports what the render would count against the workspace\'s quotas, with any warnings (such as no render node being online). Creates nothing, charges nothing and uses no quota. Use it before create_render when unsure about field names or formats.',
            inputSchema: renderInputShape,
            annotations: { readOnlyHint: true, openWorldHint: true },
        },
        async (input) => run(async (c) => ok(await call(c, 'estimateRender', { body: renderBody(input as RenderInput) }))),
    )

    server.registerTool(
        'create_render',
        {
            title: 'Render a template',
            description: 'Starts a render of a template with the given field values: images, print files or video, one output per format. Returns the render ID and status straight away; the files are made on the workspace\'s own render nodes, so the render may wait for one to be online. Each call uses one render from the daily quota and counts toward the plan\'s static outputs or video minutes, so confirm with the user before large batches. Then use get_render to follow it.',
            inputSchema: {
                ...renderInputShape,
                idempotency_key: z.string().min(1).max(255).optional().describe('Optional. Sending the same key with the same values again returns the first render instead of making a second one.'),
            },
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        },
        async (input) =>
            run(async (c) => {
                const { idempotency_key, ...rest } = input as RenderInput & { idempotency_key?: string }
                const render = await call(c, 'createRender', { body: renderBody(rest), ...(idempotency_key ? { idempotencyKey: idempotency_key } : {}) })
                return ok(summariseRender(render))
            }),
    )

    server.registerTool(
        'get_render',
        {
            title: 'Check a render',
            description: 'The status of a render (queued, waiting_for_node, rendering, completed, failed, cancelled or expired), its progress across outputs and each output\'s status. Set wait_seconds to keep checking until it finishes or the time is up.',
            inputSchema: {
                render_id: z.string().regex(/^rnd_/, 'Use a render ID that starts with rnd_.').describe('The render ID (rnd_...).'),
                wait_seconds: z.number().int().min(0).max(120).optional().describe('Keep checking for up to this many seconds (0 to 120) until the render finishes. Default 0: check once.'),
            },
            annotations: { readOnlyHint: true, openWorldHint: true },
        },
        async ({ render_id, wait_seconds }) =>
            run(async (c) => {
                const intervalMs = 3000
                const attempts = Math.max(1, Math.floor(((wait_seconds ?? 0) * 1000) / intervalMs) + 1)
                let render: AnyObject = {}
                for (let i = 0; i < attempts; i++) {
                    if (i > 0) await sleep(intervalMs)
                    render = await call(c, 'getRender', { path: { render_id } })
                    if (isFinal(render.status)) break
                }
                return ok(summariseRender(render))
            }),
    )

    server.registerTool(
        'get_render_outputs',
        {
            title: 'Get download links',
            description: 'Signed download links for a render\'s finished files, with each file\'s name, format, size and type. Links work without the API key and expire (default 1 hour). Share them with the user or download them; do not store them as permanent links.',
            inputSchema: {
                render_id: z.string().regex(/^rnd_/, 'Use a render ID that starts with rnd_.').describe('The render ID (rnd_...).'),
                expires_in_seconds: z.number().int().min(300).max(604800).optional().describe('How long the links stay valid: 300 (5 minutes) to 604800 (7 days). Default 3600.'),
            },
            annotations: { readOnlyHint: true, openWorldHint: true },
        },
        async ({ render_id, expires_in_seconds }) =>
            run(async (c) => {
                const list = await call(c, 'listRenderOutputs', { path: { render_id }, query: expires_in_seconds ? { expires_in: expires_in_seconds } : undefined })
                const files = (list.data ?? []).map((o: AnyObject) => ({
                    id: o.id,
                    format: o.format,
                    variant_index: o.variant_index,
                    status: o.status,
                    file_name: o.file_name,
                    mime_type: o.mime_type,
                    width: o.width,
                    height: o.height,
                    duration_seconds: o.duration_seconds,
                    stored_bytes: o.stored_bytes,
                    download_url: o.download_url,
                    expires_at: o.expires_at,
                }))
                const ready = files.filter((f: AnyObject) => f.download_url)
                return ok({ render_id, files, note: ready.length ? undefined : 'No files are ready yet. Check the render with get_render.' })
            }),
    )

    server.registerTool(
        'list_renders',
        {
            title: 'List recent renders',
            description: 'Lists the workspace\'s renders, newest first, with status and progress. Filter by status, template or your external_id. Page through with starting_after.',
            inputSchema: {
                status: z.enum(RENDER_STATUSES).optional().describe('Only renders with this status.'),
                template_id: z.string().regex(/^tpl_/).optional().describe('Only renders of this template.'),
                external_id: z.string().max(200).optional().describe('Only renders with this external_id.'),
                limit: z.number().int().min(1).max(100).optional().describe('How many to return, 1 to 100. Default 10.'),
                starting_after: z.string().regex(/^rnd_/).optional().describe('The next_cursor from the previous page.'),
            },
            annotations: { readOnlyHint: true, openWorldHint: true },
        },
        async (args) =>
            run(async (c) => {
                const page = await call(c, 'listRenders', { query: { ...args, limit: args.limit ?? 10 } })
                return ok({
                    renders: (page.data ?? []).map((r: AnyObject) => {
                        const { outputs: _outputs, next_step: _next, ...short } = summariseRender(r)
                        return { ...short, output_count: r.output_count }
                    }),
                    has_more: page.has_more ?? false,
                    next_cursor: page.next_cursor ?? null,
                })
            }),
    )

    return server
}
