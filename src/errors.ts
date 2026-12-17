import { VidPlateError, VidPlateWaitTimeoutError } from '@vidplate/api'

import { redactSecrets } from './config.ts'

export type ToolResult = {
    content: Array<{ type: 'text'; text: string }>
    isError?: boolean
}

/** A plain-English next step for the API errors people hit most. */
function hintFor(err: VidPlateError): string | undefined {
    const code = err.code
    if (err.status === 0) return 'VidPlate could not be reached. Check the internet connection and try again.'
    if (err.status === 401) return 'The API key was refused. Check VIDPLATE_API_KEY in this server\'s settings: the key may have been revoked or mistyped.'
    if (code === 'quota_exceeded' || code === 'video_minutes_exceeded' || code === 'static_outputs_exceeded') {
        return 'The workspace has used its allowance for this period. Call get_account to see the quotas and when they reset, or upgrade the plan in the VidPlate developer console.'
    }
    if (err.status === 402) return 'The workspace\'s plan or billing does not allow this. Check the plan in the VidPlate developer console.'
    if (err.status === 403) return 'The key does not have permission for this (its scopes, or its template or brand restrictions). Use a key with the needed scopes.'
    if (err.status === 404) return 'Nothing with that ID is visible to this key. Check the ID; templates outside the key\'s restrictions also answer not found.'
    if (err.status === 422 || err.status === 400) return 'The request did not pass validation. Call get_template_fields to check field names, required fields and format keys, or estimate_render to test the values without rendering.'
    if (err.status === 429) {
        const wait = err.retryAfterSeconds !== undefined ? ` Try again in about ${Math.ceil(err.retryAfterSeconds)} seconds.` : ' Wait a little before trying again.'
        return `VidPlate is rate limiting this key.${wait}`
    }
    if (err.status >= 500) return 'VidPlate had a problem answering. Try again shortly, quoting the request ID if it keeps happening.'
    return undefined
}

export function errorResult(err: unknown, apiKey?: string): ToolResult {
    let lines: string[]
    if (err instanceof VidPlateError) {
        lines = [`VidPlate API error ${err.status || ''} ${err.code ? `(${err.code})` : ''}: ${err.message}`.replace(/\s+/g, ' ').trim()]
        if (err.param) lines.push(`Field: ${err.param}`)
        for (const detail of err.errors ?? []) {
            lines.push(`- ${[detail.param, detail.code, detail.message].filter(Boolean).join(': ')}`)
        }
        const hint = hintFor(err)
        if (hint) lines.push(hint)
        if (err.requestId) lines.push(`Request ID: ${err.requestId}`)
    } else if (err instanceof VidPlateWaitTimeoutError) {
        lines = ['Stopped waiting before the render finished. It is still running: call get_render again later.']
    } else if (err instanceof Error) {
        lines = [err.message]
    } else {
        lines = ['Something went wrong.']
    }
    return { content: [{ type: 'text', text: redactSecrets(lines.join('\n'), apiKey) }], isError: true }
}

export function problemResult(message: string): ToolResult {
    return { content: [{ type: 'text', text: message }], isError: true }
}
