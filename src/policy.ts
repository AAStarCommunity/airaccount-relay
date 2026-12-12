import { AAStarAirAccountFactoryV7ABI as abi } from '@aastar/sdk/core'
import { decodeFunctionData, encodeFunctionData, isAddress, isHex, type Address, type Hex } from 'viem'
import { list, Rejection, type Config, type Env } from './config'

const digest = (s: string) => crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))

export async function authenticate(headers: Headers, env: Env) {
  const token = /^Bearer ([^\s,:]+)$/i.exec(headers.get('authorization') ?? '')?.[1]
  if (!token) throw new Rejection(-32002, 'Bearer token required')
  const candidate = await digest(token)
  let client: string | undefined
  // Compare all fixed-size digests, even after a match. Reject ambiguous credentials.
  for (const entry of list(env.RELAY_CLIENT_TOKENS)) {
    const match = /^([\w.-]+):([^\s,:]+)$/.exec(entry)
    if (!match) throw new Rejection(-32002, 'Invalid credentials')
    if (crypto.subtle.timingSafeEqual(candidate, await digest(match[2]))) {
      if (client) throw new Rejection(-32002, 'Invalid credentials')
      client = match[1]
    }
  }
  if (!client) throw new Rejection(-32002, 'Invalid credentials')
  return client
}

export function checkOrigin(origin: string | null, env: Env) {
  if (origin === null || /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*aastar\.io$/i.test(origin)) return
  if (list(env.ALLOWED_DEV_ORIGINS).includes(origin)) {
    try {
      const url = new URL(origin)
      if (url.origin === origin && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
          && ['http:', 'https:'].includes(url.protocol)) return
    } catch { /* reject malformed origins */ }
  }
  throw new Rejection(-32003, 'Origin denied')
}

export type Create = { owner: Address, data: Hex }

function decode(data: Hex): Create {
  try {
    const { functionName, args } = decodeFunctionData({ abi, data })
    if (functionName !== 'createAccount' || !args)
      throw new Rejection(-32602, 'Only createAccount is allowed')
    const owner = args[0]
    const ownerSig = args[7]
    if (typeof owner !== 'string' || !isAddress(owner)) throw new Rejection(-32602, 'Invalid owner')
    if (!isHex(ownerSig, { strict: true }) || ownerSig === '0x')
      throw new Rejection(-32602, 'Non-empty ownerSig required')
    // Reject trailing bytes and alternate offsets. Only sponsor canonical SDK calldata.
    if (encodeFunctionData({ abi, functionName, args }).toLowerCase() !== data.toLowerCase())
      throw new Rejection(-32602, 'Non-canonical calldata')
    return { owner, data }
  } catch (error) {
    if (error instanceof Rejection) throw error
    throw new Rejection(-32602, 'Invalid createAccount calldata')
  }
}

export function validate(params: unknown, config: Config): Create {
  if (!Array.isArray(params) || params.length !== 1 || !params[0] || typeof params[0] !== 'object')
    throw new Rejection(-32602, 'Expected one transaction')
  const { from, to, value, data, chainId } = params[0] as Record<string, unknown>
  if (chainId !== undefined && chainId !== config.id &&
      !(typeof chainId === 'string' && /^(0x[0-9a-f]+|[0-9]+)$/i.test(chainId) && BigInt(chainId) === BigInt(config.id)))
    throw new Rejection(-32602, 'Chain ID must match route')
  if (typeof from !== 'string' || from.toLowerCase() !== config.account.address.toLowerCase())
    throw new Rejection(-32602, 'From must be the relay')
  if (typeof to !== 'string' || to.toLowerCase() !== config.factory.toLowerCase())
    throw new Rejection(-32602, 'To must be the factory')
  if (value !== undefined && value !== 0 && !(typeof value === 'string' && /^(0x)?0+$/i.test(value)))
    throw new Rejection(-32602, 'Value must be zero')
  if (!isHex(data, { strict: true }) || data.length % 2) throw new Rejection(-32602, 'Invalid data')
  return decode(data)
}
