import type { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { AppEnv } from '../auth/middleware'
import { isJsonContentType } from '../auth/routes'
import { answer, errorBody, INVALID_REQUEST, PARSE_ERROR, REFUSED } from './protocol'
import { toolbox } from './tools'

/** Requests only hold a tool name and a few short arguments. */
export const MAX_MCP_BYTES = 16 * 1024

/**
 * Stateless MCP over Streamable HTTP: one POST, one JSON answer, no session and no stream.
 * `authMiddleware` requires Access or a `read` token.
 */
export function registerMcpRoutes(app: Hono<AppEnv>): void {
  const paths = ['/mcp', '/mcp/']

  app.on('POST', paths, async (c, next) => {
    // MCP asks for this check on every request. Programs send no Origin, browsers do.
    const origin = c.req.header('origin')
    if (origin !== undefined && origin !== new URL(c.req.url).origin) {
      return c.json(errorBody(REFUSED, 'Cross-origin request refused'), 403)
    }
    if (!isJsonContentType(c.req.header('content-type'))) {
      return c.json(errorBody(REFUSED, 'Content-Type must be application/json'), 415)
    }
    await next()
  })

  app.on(
    'POST',
    paths,
    bodyLimit({
      maxSize: MAX_MCP_BYTES,
      onError: (c) =>
        c.json(errorBody(INVALID_REQUEST, `Request larger than ${MAX_MCP_BYTES / 1024} KiB`), 413),
    }),
    async (c) => {
      let message: unknown
      try {
        message = await c.req.json()
      } catch {
        return c.json(errorBody(PARSE_ERROR, 'Invalid JSON'), 400)
      }
      const { status, body } = await answer(message, c.req.raw.headers, toolbox(c.env))
      return body ? c.json(body, status) : c.body(null, status)
    },
  )

  // No stream to open and no session to close.
  for (const path of paths) {
    app.all(path, (c) => c.json(errorBody(REFUSED, 'Method not allowed'), 405, { Allow: 'POST' }))
  }
}
