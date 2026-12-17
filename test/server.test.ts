import assert from 'node:assert/strict'
import { test } from 'node:test'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

import { readConfig, redactSecrets } from '../src/config.ts'
import { createVidPlateMcpServer, type ServerDeps } from '../src/server.ts'

const KEY = 'vpk_test_abcdefgh12345678'

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown }

function json(status: number, body: unknown, headers: Record<string, string> = {}) {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'x-request-id': `req_${status}`, ...headers } })
}

/** A fetch that answers by route and records every request. Nothing reaches the network. */
function mockApi(routes: Array<[RegExp, (call: Call) => Response]>) {
    const calls: Call[] = []
    const fetch = async (url: string, init: RequestInit) => {
        const headers = { ...(init.headers as Record<string, string>) }
        const call: Call = { url, method: init.method ?? 'GET', headers, body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body }
        calls.push(call)
        const route = routes.find(([pattern]) => pattern.test(`${call.method} ${url}`))
        if (!route) throw new Error(`Unexpected request ${call.method} ${url}`)
        return route[1](call)
    }
    return { fetch, calls }
}

async function connect(deps: ServerDeps) {
    const server = createVidPlateMcpServer({ sleep: async () => {}, ...deps })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    const client = new Client({ name: 'test', version: '0.0.0' })
    await client.connect(clientTransport)
    return client
}

const config = () => readConfig({ VIDPLATE_API_KEY: KEY, VIDPLATE_API_BASE_URL: 'https://api.test.invalid/v1' })

function text(result: Awaited<ReturnType<Client['callTool']>>) {
    const content = result.content as Array<{ type: string; text: string }>
    return content.map((c) => c.text).join('\n')
}

const RENDER = {
    object: 'render',
    id: 'rnd_1',
    status: 'queued',
    kind: 'static',
    template_id: 'tpl_1',
    template_version: 3,
    progress: { completed: 0, failed: 0, total: 1, percent: 0 },
    outputs: [{ id: 'out_1', format: 'feed_4x5', status: 'queued', width: 1080, height: 1350 }],
    app_url: 'https://vidplate.app/orders/1',
}

test('lists the tools with descriptions and annotations', async () => {
    const client = await connect({ config: config(), fetch: mockApi([]).fetch })
    const { tools } = await client.listTools()
    const names = tools.map((t) => t.name).sort()
    assert.deepEqual(names, ['create_render', 'estimate_render', 'get_account', 'get_render', 'get_render_outputs', 'get_template_fields', 'list_renders', 'list_templates', 'upload_file'])
    for (const tool of tools) {
        assert.ok((tool.description ?? '').length > 60, `${tool.name} needs a real description`)
        assert.ok(!/\u2014/.test(tool.description ?? ''), `${tool.name} description has an em dash`)
        assert.ok(tool.annotations, `${tool.name} has annotations`)
    }
    assert.equal(tools.find((t) => t.name === 'create_render')?.annotations?.readOnlyHint, false)
    assert.equal(tools.find((t) => t.name === 'estimate_render')?.annotations?.readOnlyHint, true)
})

test('starts without a key and explains how to add one', async () => {
    const client = await connect({ config: readConfig({}), fetch: mockApi([]).fetch })
    const result = await client.callTool({ name: 'list_templates', arguments: {} })
    assert.equal(result.isError, true)
    assert.match(text(result), /VIDPLATE_API_KEY/)
})

test('refuses keys that are not workspace API keys', () => {
    const cfg = readConfig({ VIDPLATE_API_KEY: 'VPKEY-1234-5678' })
    assert.equal(cfg.apiKey, undefined)
    assert.match(cfg.keyProblem ?? '', /vpk_live_/)
    assert.throws(() => readConfig({ VIDPLATE_API_KEY: KEY, VIDPLATE_API_BASE_URL: 'http://example.com' }), /https/)
})

test('list_templates sends the key as a bearer token and summarises', async () => {
    const api = mockApi([
        [/GET https:\/\/api\.test\.invalid\/v1\/templates\?/, () => json(200, { object: 'list', data: [{ object: 'template', id: 'tpl_1', name: 'Price drop', kind: 'static', availability: 'available', formats: { feed_4x5: { width: 1080, height: 1350 } } }], has_more: false, next_cursor: null })],
    ])
    const client = await connect({ config: config(), fetch: api.fetch })
    const result = await client.callTool({ name: 'list_templates', arguments: { kind: 'static' } })
    assert.equal(result.isError, undefined)
    const body = JSON.parse(text(result))
    assert.equal(body.templates[0].id, 'tpl_1')
    assert.equal(body.templates[0].formats.feed_4x5.width, 1080)
    assert.equal(api.calls[0].headers.Authorization ?? api.calls[0].headers.authorization, `Bearer ${KEY}`)
    assert.match(api.calls[0].url, /kind=static/)
    assert.match(api.calls[0].url, /limit=20/)
    assert.ok(!text(result).includes(KEY))
})

test('get_template_fields joins fields with formats and durations', async () => {
    const api = mockApi([
        [/GET .*\/templates\/by-code\/0123456789abcdef01234567\/fields/, () => json(200, { object: 'template_fields', template_id: 'tpl_1', template_code: '0123456789abcdef01234567', kind: 'video', engine: 'vidmotion', version: 4, status: 'active', fields: [{ name: 'HEADLINE', type: 'text', required: true, constraints: { max_length: 40 } }] })],
        [/GET .*\/templates\/tpl_1\/versions\/4$/, () => json(200, { object: 'template_version', id: 'tv_1', template_id: 'tpl_1', version: 4, formats: { story_9x16: { width: 1080, height: 1920 } }, durations_seconds: [6, 10] })],
    ])
    const client = await connect({ config: config(), fetch: api.fetch })
    const body = JSON.parse(text(await client.callTool({ name: 'get_template_fields', arguments: { template_id: '0123456789abcdef01234567' } })))
    assert.equal(body.template_id, 'tpl_1')
    assert.deepEqual(body.durations_seconds, [6, 10])
    assert.equal(body.fields[0].name, 'HEADLINE')
    assert.ok(body.formats.story_9x16)
})

test('create_render posts the body with an idempotency key and returns a summary', async () => {
    const api = mockApi([[/POST .*\/renders$/, () => json(202, RENDER)]])
    const client = await connect({ config: config(), fetch: api.fetch })
    const result = await client.callTool({
        name: 'create_render',
        arguments: { template_id: 'tpl_1', fields: { HEADLINE: 'Now £19' }, outputs: [{ format: 'feed_4x5', image_format: 'jpg' }], idempotency_key: 'sku-1' },
    })
    const body = JSON.parse(text(result))
    assert.equal(body.id, 'rnd_1')
    assert.match(body.next_step, /get_render/)
    const sent = api.calls[0]
    assert.deepEqual(sent.body, { template_id: 'tpl_1', outputs: [{ format: 'feed_4x5', image_format: 'jpg' }], fields: { HEADLINE: 'Now £19' } })
    assert.equal(sent.headers['Idempotency-Key'], 'sku-1')
})

test('create_render validates input before calling the API', async () => {
    const api = mockApi([])
    const client = await connect({ config: config(), fetch: api.fetch })
    const result = await client.callTool({ name: 'create_render', arguments: { template_id: 'abc', outputs: [] } })
    assert.equal(result.isError, true)
    assert.equal(api.calls.length, 0)
})

test('quota errors are explained and never retried', async () => {
    const api = mockApi([[/POST .*\/renders$/, () => json(429, { error: { type: 'rate_limit_error', code: 'static_outputs_exceeded', message: 'This month\'s static outputs are used up.' } }, { 'retry-after': '1' })]])
    const client = await connect({ config: config(), fetch: api.fetch })
    const result = await client.callTool({ name: 'create_render', arguments: { template_id: 'tpl_1', outputs: [{ format: 'feed_4x5' }] } })
    assert.equal(result.isError, true)
    assert.match(text(result), /static_outputs_exceeded/)
    assert.match(text(result), /get_account/)
    assert.match(text(result), /req_429/)
    assert.equal(api.calls.length, 1)
})

test('validation errors list each field problem', async () => {
    const api = mockApi([[/POST .*\/renders\/estimate$/, () => json(422, { error: { type: 'invalid_request_error', code: 'validation_failed', message: 'Some fields are not valid.', errors: [{ param: 'fields.HEADLINE', code: 'too_long', message: 'At most 40 characters.' }] } })]])
    const client = await connect({ config: config(), fetch: api.fetch })
    const result = await client.callTool({ name: 'estimate_render', arguments: { template_id: 'tpl_1', fields: { HEADLINE: 'x'.repeat(60) }, outputs: [{ format: 'feed_4x5' }] } })
    assert.equal(result.isError, true)
    assert.match(text(result), /fields\.HEADLINE: too_long: At most 40 characters\./)
})

test('a refused key gets a clear hint and the key is never echoed', async () => {
    const api = mockApi([[/GET .*\/me$/, () => json(401, { error: { type: 'authentication_error', code: 'invalid_api_key', message: `Key ${KEY} is not valid.` } })]])
    const client = await connect({ config: config(), fetch: api.fetch })
    const result = await client.callTool({ name: 'get_account', arguments: {} })
    assert.equal(result.isError, true)
    assert.match(text(result), /VIDPLATE_API_KEY/)
    assert.ok(!text(result).includes(KEY))
})

test('get_render waits until the render finishes', async () => {
    let polls = 0
    const api = mockApi([[/GET .*\/renders\/rnd_1$/, () => json(200, { ...RENDER, status: ++polls >= 3 ? 'completed' : 'rendering' })]])
    const client = await connect({ config: config(), fetch: api.fetch })
    const body = JSON.parse(text(await client.callTool({ name: 'get_render', arguments: { render_id: 'rnd_1', wait_seconds: 60 } })))
    assert.equal(body.status, 'completed')
    assert.equal(polls, 3)
    assert.match(body.next_step, /get_render_outputs/)
})

test('get_render explains a render waiting for a node', async () => {
    const api = mockApi([[/GET .*\/renders\/rnd_1$/, () => json(200, { ...RENDER, status: 'waiting_for_node', waiting_reason: 'no_node_online' })]])
    const client = await connect({ config: config(), fetch: api.fetch })
    const body = JSON.parse(text(await client.callTool({ name: 'get_render', arguments: { render_id: 'rnd_1' } })))
    assert.equal(api.calls.length, 1)
    assert.match(body.next_step, /render nodes/)
})

test('get_render_outputs returns signed links', async () => {
    const api = mockApi([[/GET .*\/renders\/rnd_1\/outputs\?expires_in=600$/, () => json(200, { object: 'list', data: [{ id: 'out_1', format: 'feed_4x5', status: 'completed', file_name: 'price-drop.jpg', download_url: 'https://files.test.invalid/out_1?sig=1', expires_at: '2026-12-17T12:00:00Z' }], has_more: false })]])
    const client = await connect({ config: config(), fetch: api.fetch })
    const body = JSON.parse(text(await client.callTool({ name: 'get_render_outputs', arguments: { render_id: 'rnd_1', expires_in_seconds: 600 } })))
    assert.equal(body.files[0].download_url, 'https://files.test.invalid/out_1?sig=1')
})

test('list_renders defaults to 10 and drops per-output detail', async () => {
    const api = mockApi([[/GET .*\/renders\?/, () => json(200, { object: 'list', data: [RENDER], has_more: true, next_cursor: 'rnd_1' })]])
    const client = await connect({ config: config(), fetch: api.fetch })
    const body = JSON.parse(text(await client.callTool({ name: 'list_renders', arguments: { status: 'queued' } })))
    assert.match(api.calls[0].url, /limit=10/)
    assert.equal(body.renders[0].outputs, undefined)
    assert.equal(body.next_cursor, 'rnd_1')
})

test('upload_file creates, sends and completes an upload', async () => {
    const api = mockApi([
        [/POST .*\/uploads$/, () => json(201, { object: 'upload', id: 'upl_1', status: 'pending', upload: { method: 'PUT', url: 'https://storage.test.invalid/put?sig=1', headers: { 'content-type': 'image/png' } } })],
        [/PUT https:\/\/storage\.test\.invalid\/put/, () => new Response(null, { status: 200 })],
        [/POST .*\/uploads\/upl_1\/complete$/, () => json(200, { object: 'upload', id: 'upl_1', status: 'ready', kind: 'image', width: 800, height: 600 })],
    ])
    const client = await connect({
        config: config(),
        fetch: api.fetch,
        stat: async () => ({ size: 4, isFile: () => true }),
        readFile: async () => new Uint8Array([1, 2, 3, 4]),
    })
    const body = JSON.parse(text(await client.callTool({ name: 'upload_file', arguments: { path: 'C:/work/logo.png' } })))
    assert.deepEqual(body.use_as_field_value, { upload_id: 'upl_1' })
    assert.deepEqual(api.calls[0].body, { filename: 'logo.png', content_type: 'image/png', size_bytes: 4, purpose: 'render_input' })
    assert.equal(api.calls[1].headers.Authorization, undefined, 'the storage PUT must not carry the API key')
})

test('upload_file respects VIDPLATE_UPLOAD_ROOT and file types', async () => {
    const cfg = readConfig({ VIDPLATE_API_KEY: KEY, VIDPLATE_UPLOAD_ROOT: '/allowed' })
    const api = mockApi([])
    const client = await connect({ config: cfg, fetch: api.fetch, stat: async () => ({ size: 4, isFile: () => true }) })
    const outside = await client.callTool({ name: 'upload_file', arguments: { path: '/elsewhere/logo.png' } })
    assert.equal(outside.isError, true)
    assert.match(text(outside), /only uploads files inside/)
    const wrongType = await client.callTool({ name: 'upload_file', arguments: { path: '/allowed/notes.txt' } })
    assert.equal(wrongType.isError, true)
    assert.equal(api.calls.length, 0)
})

test('redactSecrets hides keys', () => {
    assert.equal(redactSecrets(`a ${KEY} b`, KEY), 'a [redacted key] b')
    assert.equal(redactSecrets('x vpk_live_zzzzzzzzzzzz y'), 'x vpk_live_[redacted] y')
})
