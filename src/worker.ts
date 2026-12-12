import { chains, getConfig, paused, Rejection, type ChainId, type Env, type Failure } from './config'
import { authenticate, checkOrigin, validate } from './policy'
import { checkChain, simulate } from './upstream'

async function health(env: Env, id: ChainId) {
  const status = { enabled: false, relay: null as string | null, degraded: false, pending: null as number | null }
  try {
    const config = getConfig(env, id)
    status.enabled = true
    status.relay = config.account.address
    const snapshot = await env.RELAYS.getByName(String(id)).health(id)
    status.pending = snapshot.pending
    status.degraded = snapshot.degraded
  } catch {
    status.degraded = status.enabled
  }
  return [id, status] as const
}

async function readBody(request: Request) {
  const reader = request.body?.getReader()
  if (!reader) throw new Rejection(-32700, 'Missing JSON')
  const bytes = new Uint8Array(64 * 1024)
  let offset = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (offset + value.length > bytes.length) {
      await reader.cancel()
      throw new Rejection(-32600, 'Request too large')
    }
    bytes.set(value, offset)
    offset += value.length
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes.subarray(0, offset))) as unknown
  } catch {
    throw new Rejection(-32700, 'Invalid JSON')
  }
}

async function handle(request: Request, env: Env, chainId?: ChainId) {
  let id: string | number | null = null
  let client: string | null = null
  let owner: string | null = null
  let action = 'rpc'
  function reply(body: { result: unknown } | { error: Failure }, status = 200) {
    const error = 'error' in body ? body.error : null
    const txHash = 'result' in body && action === 'eth_sendTransaction' ? body.result : error?.data?.txHash
    console.log(JSON.stringify({
      client, chainId: chainId ?? null, owner, action,
      reason: error?.message ?? 'accepted', txHash: txHash ?? null,
    }))
    return Response.json({ jsonrpc: '2.0', id, ...body }, { status })
  }
  try {
    client = await authenticate(request.headers, env)
    const relay = chainId && env.RELAYS.getByName(String(chainId))
    const allowed = !relay || await relay.attempt(client)
    checkOrigin(request.headers.get('origin'), env)
    const body = await readBody(request)
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new Rejection(-32600, 'Expected a single JSON-RPC request')
    const rpc = body as Record<string, unknown>
    if (rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string' ||
        !(rpc.id === null || typeof rpc.id === 'string' || (typeof rpc.id === 'number' && Number.isSafeInteger(rpc.id))))
      throw new Rejection(-32600, 'Invalid JSON-RPC request')
    id = rpc.id
    if (!allowed) throw new Rejection(-32022, 'Client rate limit reached')
    if (!chainId || !relay) throw new Rejection(-32001, 'Unsupported chain')
    if (!['eth_chainId', 'eth_accounts', 'eth_sendTransaction'].includes(rpc.method))
      throw new Rejection(-32601, 'Method not found')
    action = rpc.method
    const config = getConfig(env, chainId)
    if (action === 'eth_chainId') return reply({ result: '0x' + chainId.toString(16) })
    if (action === 'eth_accounts') return reply({ result: [config.account.address] })
    if (paused(env)) throw new Rejection(-32004, 'Relay paused')
    const create = validate(rpc.params, config)
    owner = create.owner
    const authorization = request.headers.get('authorization')!
    try {
      await checkChain(config)
      await simulate(config, create.data)
    } catch (error) {
      // A mined createAccount may now revert. Preserve idempotent error responses.
      const existing = await relay.occupied(create.owner, authorization)
      if (existing) return reply({ error: existing })
      if (error instanceof Rejection) throw error
      throw new Rejection(-32010, 'Relay unavailable')
    }
    return reply(await relay.send({
      chainId, params: rpc.params, owner: create.owner, authorization,
    }))
  } catch (error) {
    const failure = error instanceof Rejection ? error.toFailure() : { code: -32603, message: 'Internal error' }
    return reply({ error: failure }, failure.code === -32002 ? 401 : failure.code === -32003 ? 403 : 200)
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname
    if (request.method === 'GET' && path === '/health') {
      const items = await Promise.all(chains.map(id => health(env, id)))
      return Response.json({ paused: paused(env), chains: Object.fromEntries(items) },
        { headers: { 'cache-control': 'no-store' } })
    }
    const match = /^\/rpc\/(\d+)$/.exec(path)
    if (request.method === 'POST' && match)
      return handle(request, env, chains.find(id => String(id) === match[1]))
    return new Response('Not found', { status: 404 })
  },
} satisfies ExportedHandler<Env>
