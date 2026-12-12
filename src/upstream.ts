import { keccak256, type Hex } from 'viem'
import { Rejection, type Config } from './config'

class RpcError extends Error {
  constructor(readonly code: number) { super() }
}

// Single attempt, including for raw transactions. Never propagate provider error text.
async function rpc(url: string, method: string, params: unknown[] = []): Promise<unknown> {
  const response = await fetch(url, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  if (!response.ok) throw new Error()
  const reply = await response.json<{ jsonrpc?: unknown, id?: unknown, error?: { code?: unknown }, result?: unknown }>()
  if (reply.jsonrpc !== '2.0' || reply.id !== 1) throw new Error()
  if ('error' in reply) {
    if ('result' in reply || typeof reply.error?.code !== 'number') throw new Error()
    throw new RpcError(reply.error.code)
  }
  return reply.result
}

function quantity(value: unknown) {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{1,64}$/i.test(value)) throw new Error()
  return BigInt(value)
}

async function checkChain({ url, id }: Config) {
  if (quantity(await rpc(url, 'eth_chainId')) !== BigInt(id))
    throw new Rejection(-32010, 'Upstream chain mismatch')
}

export async function balance(config: Config) {
  await checkChain(config)
  return quantity(await rpc(config.url, 'eth_getBalance', [config.account.address, 'pending']))
}

// A missing transaction is not evidence that a previous broadcast failed.
export async function isKnown(config: Config, hash: Hex, nonce: number) {
  try {
    await checkChain(config)
    const tx = await rpc(config.url, 'eth_getTransactionByHash', [hash]) as
      { hash: string, from: string, nonce: string } | null
    return tx?.hash.toLowerCase() === hash &&
      tx.from.toLowerCase() === config.account.address.toLowerCase() &&
      quantity(tx.nonce) === BigInt(nonce)
  } catch {
    return false
  }
}

export async function prepare(config: Config, data: Hex, nextNonce: number) {
  const { url, account, factory, id, maxGas, maxFee, minBalance } = config
  const funds = await balance(config)
  if (funds < minBalance) throw new Rejection(-32011, 'Relay balance below minimum')

  const call = { from: account.address, to: factory, data, value: '0x0' }
  try {
    const result = await rpc(url, 'eth_call', [call, 'latest'])
    // createAccount returns a single address. An empty response (e.g. no code) is unsafe.
    if (typeof result !== 'string' || !/^0x0{24}[\da-f]{40}$/i.test(result)) throw new Error()
  } catch {
    throw new Rejection(-32012, 'Simulation failed')
  }

  const gas = quantity(await rpc(url, 'eth_estimateGas', [call]))
  if (gas === 0n || gas > maxGas) throw new Rejection(-32013, 'Gas estimate outside limit')
  const [block, tip, count] = await Promise.all([
    rpc(url, 'eth_getBlockByNumber', ['latest', false]),
    rpc(url, 'eth_maxPriorityFeePerGas'),
    rpc(url, 'eth_getTransactionCount', [account.address, 'pending']),
  ])
  const base = quantity((block as { baseFeePerGas: unknown }).baseFeePerGas)
  const maxPriorityFeePerGas = quantity(tip)
  const maxFeePerGas = 2n * base + maxPriorityFeePerGas
  if (maxFeePerGas > maxFee) throw new Rejection(-32014, 'Fee exceeds limit')
  if (funds < gas * maxFeePerGas) throw new Rejection(-32011, 'Insufficient relay funds')

  const nonce = Math.max(nextNonce, Number(quantity(count)))
  if (!Number.isSafeInteger(nonce)) throw new Error()
  const raw = await account.signTransaction({
    type: 'eip1559', chainId: id, to: factory, value: 0n, data, nonce, gas,
    maxPriorityFeePerGas, maxFeePerGas,
  })
  return { raw, nonce, txHash: keccak256(raw) }
}

export async function broadcast(url: string, raw: Hex, expected: Hex) {
  try {
    const hash = await rpc(url, 'eth_sendRawTransaction', [raw])
    if (typeof hash === 'string' && hash.toLowerCase() === expected) return 'sent'
  } catch (error) {
    // Only unambiguous protocol rejections release a reservation. In particular
    // nonce-too-low, already-known, HTTP errors and timeouts remain pending.
    if (error instanceof RpcError && [-32700, -32600, -32601, -32602].includes(error.code))
      return 'rejected'
  }
  return 'pending'
}
