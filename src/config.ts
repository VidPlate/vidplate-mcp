/** Reads the server's settings from environment variables. Never logs or returns the key itself. */

export const DEFAULT_BASE_URL = 'https://api.vidplate.app/v1'

export type ServerConfig = {
    /** The workspace key, when one is set and well formed. */
    apiKey?: string
    /** Why there is no usable key, in words a person can act on. */
    keyProblem?: string
    /** 'live' or 'test', from the key's prefix. */
    keyMode?: 'live' | 'test'
    baseUrl: string
    /** Allow a folder for upload_file, or undefined for none set (any readable file the user names). */
    uploadRoot?: string
}

const KEY_PATTERN = /^vpk_(live|test)_[A-Za-z0-9_-]{8,}$/

export function readConfig(env: Record<string, string | undefined> = process.env): ServerConfig {
    const raw = (env.VIDPLATE_API_KEY ?? '').trim()
    const baseUrl = readBaseUrl(env.VIDPLATE_API_BASE_URL)
    const uploadRoot = env.VIDPLATE_UPLOAD_ROOT?.trim() || undefined
    if (!raw) {
        return {
            baseUrl,
            uploadRoot,
            keyProblem: 'No API key is set. Add VIDPLATE_API_KEY (a vpk_live_ or vpk_test_ key from the VidPlate developer console) to this MCP server\'s environment, then restart the client.',
        }
    }
    const match = KEY_PATTERN.exec(raw)
    if (!match) {
        return {
            baseUrl,
            uploadRoot,
            keyProblem: 'VIDPLATE_API_KEY is not a VidPlate API key. Use a workspace key that starts with vpk_live_ or vpk_test_, made in the VidPlate developer console (Developers, API keys). Plugin and extension keys do not work here.',
        }
    }
    return { apiKey: raw, keyMode: match[1] as 'live' | 'test', baseUrl, uploadRoot }
}

function readBaseUrl(value: string | undefined): string {
    const trimmed = value?.trim()
    if (!trimmed) return DEFAULT_BASE_URL
    let url: URL
    try {
        url = new URL(trimmed)
    } catch {
        throw new Error('VIDPLATE_API_BASE_URL is not a valid URL.')
    }
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1'
    if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
        throw new Error('VIDPLATE_API_BASE_URL must use https (plain http is allowed only for localhost).')
    }
    return trimmed.replace(/\/+$/, '')
}

/** Removes the key, and anything shaped like a VidPlate key, from text before it reaches the client. */
export function redactSecrets(text: string, apiKey?: string): string {
    let out = text
    if (apiKey) out = out.split(apiKey).join('[redacted key]')
    return out.replace(/vpk_(live|test)_[A-Za-z0-9_-]{8,}/g, 'vpk_$1_[redacted]')
}
