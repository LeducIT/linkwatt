import { version } from '../../../package.json'

/**
 * The part of MCP that a stateless server with only tools needs, by hand: the first request of a
 * cold isolate takes the official SDK over 30 ms of CPU, and Workers Free allows 10 ms.
 *
 * Two eras share the endpoint. Since 2026-07-28 each request carries its version in `_meta`,
 * repeated in HTTP headers. Earlier clients open with `initialize`, then send plain requests.
 */
export const MODERN_VERSION = '2026-07-28'
/** Latest first. 2025-03-26 is left out because it requires JSON-RPC batches. */
export const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18'] as const

export const PARSE_ERROR = -32700
export const INVALID_REQUEST = -32600
const METHOD_NOT_FOUND = -32601
const INVALID_PARAMS = -32602
/** For HTTP-level refusals and earlier versions, which define no code of their own. */
export const REFUSED = -32000
const HEADER_MISMATCH = -32020
const UNSUPPORTED_VERSION = -32022

const META = 'io.modelcontextprotocol/'
const serverInfo = { name: 'linkwatt', title: 'Linkwatt', version }
const capabilities = { tools: {} }
/** The tool list only changes with a deployment. */
const cacheHints = { ttlMs: 300_000, cacheScope: 'private' }

export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: true }
export type ToolDefinition = {
  name: string
  title: string
  description: string
  inputSchema: object
  annotations: object
}
export type Toolbox = {
  instructions: string
  definitions: ToolDefinition[]
  /** Null when no tool has that name. Never throws. */
  call(name: string, args: Record<string, unknown>): Promise<ToolResult | null>
}

type Id = string | number | null
export type Reply = { status: 200 | 202 | 400 | 404; body?: object }

export function errorBody(code: number, message: string, id: Id = null, data?: object) {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data && { data }) } }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Answers one JSON-RPC message, whose JSON is already parsed. */
export async function answer(message: unknown, headers: Headers, toolbox: Toolbox): Promise<Reply> {
  const refuse = (code: number, text: string, id: Id = null, data?: object): Reply => ({
    status: 400,
    body: errorBody(code, text, id, data),
  })

  if (Array.isArray(message)) return refuse(INVALID_REQUEST, 'Batches are not supported')
  if (!isRecord(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return refuse(INVALID_REQUEST, 'A JSON-RPC 2.0 request or notification is expected')
  }
  const { method } = message
  // Nothing to do for a notification: there is no session, and each request ends on its own.
  if (!('id' in message)) return { status: 202 }
  const { id } = message
  if (typeof id !== 'string' && !Number.isSafeInteger(id)) {
    return refuse(INVALID_REQUEST, 'The id must be a string or an integer')
  }
  const requestId = id as string | number
  const params = message.params ?? {}
  if (!isRecord(params)) return refuse(INVALID_PARAMS, 'params must be an object', requestId)

  const headerVersion = headers.get('mcp-protocol-version')
  const meta = isRecord(params._meta) ? params._meta : {}
  const metaVersion = meta[META + 'protocolVersion']
  const modern = metaVersion !== undefined || headerVersion === MODERN_VERSION

  if (modern) {
    if (typeof metaVersion !== 'string' || !isRecord(meta[META + 'clientCapabilities'])) {
      const text = `_meta must hold ${META}protocolVersion and ${META}clientCapabilities`
      return refuse(INVALID_PARAMS, text, requestId)
    }
    if (headerVersion !== metaVersion) {
      const text = 'Header mismatch: MCP-Protocol-Version is missing or differs from the body'
      return refuse(HEADER_MISMATCH, text, requestId)
    }
    // Before the other headers, whose rules may differ in a later version.
    if (metaVersion !== MODERN_VERSION) {
      return refuse(UNSUPPORTED_VERSION, 'Unsupported protocol version', requestId, {
        supported: [MODERN_VERSION],
        requested: metaVersion,
      })
    }
    // What a proxy read in the headers must be what the Worker runs.
    const differs =
      headers.get('mcp-method') !== method
        ? 'Mcp-Method'
        : method === 'tools/call' && decodeHeader(headers.get('mcp-name')) !== params.name
          ? 'Mcp-Name'
          : null
    if (differs) {
      const text = `Header mismatch: ${differs} is missing or differs from the body`
      return refuse(HEADER_MISMATCH, text, requestId)
    }
  } else if (
    headerVersion !== null &&
    method !== 'initialize' &&
    !(LEGACY_VERSIONS as readonly string[]).includes(headerVersion)
  ) {
    const supported = [MODERN_VERSION, ...LEGACY_VERSIONS].join(', ')
    return refuse(REFUSED, `Unsupported protocol version (supported: ${supported})`, requestId)
  }

  const succeed = (result: object): Reply => ({
    status: 200,
    body: {
      jsonrpc: '2.0',
      id: requestId,
      result: modern
        ? { ...result, resultType: 'complete', _meta: { [META + 'serverInfo']: serverInfo } }
        : result,
    },
  })
  const fail = (code: number, text: string, status: Reply['status'] = 200): Reply => ({
    status,
    body: errorBody(code, text, requestId),
  })

  switch (method) {
    case 'tools/list':
      if (params.cursor !== undefined) return fail(INVALID_PARAMS, 'Unknown cursor')
      return succeed({ tools: toolbox.definitions, ...(modern && cacheHints) })
    case 'tools/call': {
      const { name, arguments: args = {} } = params
      if (typeof name !== 'string' || !isRecord(args)) {
        return fail(INVALID_PARAMS, 'A tool name and an arguments object are expected')
      }
      const result = await toolbox.call(name, args)
      return result ? succeed(result) : fail(INVALID_PARAMS, 'Unknown tool')
    }
    case 'server/discover':
      if (!modern) break
      return succeed({
        supportedVersions: [MODERN_VERSION],
        capabilities,
        instructions: toolbox.instructions,
        ...cacheHints,
      })
    case 'initialize': {
      if (modern) break
      const requested = params.protocolVersion
      if (typeof requested !== 'string') return fail(INVALID_PARAMS, 'protocolVersion is required')
      return succeed({
        protocolVersion: LEGACY_VERSIONS.find((known) => known === requested) ?? LEGACY_VERSIONS[0],
        capabilities,
        serverInfo,
        instructions: toolbox.instructions,
      })
    }
    case 'ping':
      if (modern) break
      return succeed({})
  }
  // Earlier clients take any HTTP error for a broken connection.
  return fail(METHOD_NOT_FOUND, 'Method not found', modern ? 404 : 200)
}

/** Header values that are not plain ASCII come as `=?base64?...?=`. */
function decodeHeader(value: string | null): string | null {
  const encoded = value && /^=\?base64\?(.*)\?=$/.exec(value)
  if (!encoded) return value
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(encoded[1]), (char) => char.charCodeAt(0)))
  } catch {
    return null
  }
}
