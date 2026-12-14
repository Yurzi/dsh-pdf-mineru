import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'

/** Accept only a bare loopback Host authority, never URL parts or trusted LAN names. */
function isLoopbackAuthority(host: string | readonly string[] | undefined): boolean {
  if (typeof host !== 'string') return false
  const match = /^(localhost|127(?:\.[0-9]{1,3}){3}|\[::1\])(?::([0-9]{1,5}))?$/i.exec(host)
  if (match === null || match[0] !== host || (match[2] !== undefined && Number(match[2]) > 65535)) return false
  return !match[1]!.startsWith('127.') || match[1]!.split('.').every(part => Number(part) <= 255)
}

/** Guard this caller’s Host authority; Connection owns authentication and transport. */
export function registerLoopbackRpc(ctx: Context, channel: string, handler: ConnectionRpcHandler): () => Promise<void> {
  // Capture before extending: service lookup shadows the caller’s dependencies.
  const webServer = ctx.webServer
  const wrapped = {
    register(route: WebRoute) {
      return webServer.register({
        ...route,
        auth(request) {
          const host = request.headers instanceof Headers
            ? request.headers.get('host') ?? undefined
            : request.headers.host
          if (!isLoopbackAuthority(host)) {
            return 'deny'
          }
          return typeof route.auth === 'function' ? route.auth(request) : route.auth ?? 'required'
        },
        handler(request, response, peer) {
          if (!isLoopbackAuthority(request.headers.host)) {
            response.writeHead(403)
            response.end('forbidden')
            return
          }
          return route.handler(request, response, peer)
        },
      })
    },
  } satisfies Pick<Context['webServer'], 'register'>
  const scoped = ctx.extend({
    webServer: wrapped,
    get: ((name: string) => name === 'webServer' ? wrapped : ctx.get(name as never)) as Context['get'],
  })
  return scoped.connection.rpc.handle(channel, handler)
}
