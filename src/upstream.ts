import { encodeFunctionData, parseAbi, serializeTransaction, toHex, type Hex } from 'viem'
import { chainConfig } from 'viem/op-stack'
import { Rejection, type Config } from './config'

class RpcError extends Error {
  constructor(readonly code: number, message: string, readonly data: unknown) { super(message) }
}

// Never propagate provider error text to callers or logs.
async function rpc(url: string, method: string, params: unknown[] = []): Promise<unknown> {
  const response = await fetch(url, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  if (!response.ok) throw new Error()
  const reply = await response.json<{ jsonrpc?: unknown, id?: unknown, error?: { code?: unknown, message?: unknown, data?: unknown }, result?: unknown }>()
  if (reply.jsonrpc !== '2.0' || reply.id !== 1) throw new Error()
  if ('error' in reply) {
    const { code, message, data } = reply.error ?? {}
    if ('result' in reply || typeof code !== 'number' || !Number.isSafeInteger(code) ||
        typeof message !== 'string' || !message.trim()) throw new Error()
    throw new RpcError(code, message, data)
  }
  if (!('result' in reply)) throw new Error()
  return reply.result
}

function quantity(value: unknown) {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{1,64}$/i.test(value)) throw new Error()
  return BigInt(value)
}

export async function checkChain({ url, id }: Config) {
  if (quantity(await rpc(url, 'eth_chainId')) !== BigInt(id))
    throw new Rejection(-32010, 'Upstream chain mismatch')
}

export async function balance({ url, account }: Config) {
  return quantity(await rpc(url, 'eth_getBalance', [account.address, 'latest']))
}

export async function nonceAt(url: string, wallet: string, block: 'latest' | 'pending') {
  const nonce = Number(quantity(await rpc(url, 'eth_getTransactionCount', [wallet, block])))
  if (!Number.isSafeInteger(nonce)) throw new Error()
  return nonce
}

export async function isKnown(url: string, hash: Hex, wallet: string, nonce: number) {
  try {
    const tx = await rpc(url, 'eth_getTransactionByHash', [hash]) as
      { hash: string, from: string, nonce: string } | null
    return tx?.hash.toLowerCase() === hash &&
      tx.from.toLowerCase() === wallet.toLowerCase() && quantity(tx.nonce) === BigInt(nonce)
  } catch {
    return false
  }
}

const oracleAbi = parseAbi([
  'function getOperatorFee(uint256) view returns (uint256)',
  'function getL1Fee(bytes) view returns (uint256)',
])

async function oracle(url: string, argument: Hex | bigint, block = 'latest') {
  const data = typeof argument === 'bigint'
    ? encodeFunctionData({ abi: oracleAbi, functionName: 'getOperatorFee', args: [argument] })
    : encodeFunctionData({ abi: oracleAbi, functionName: 'getL1Fee', args: [argument] })
  const result = await rpc(url, 'eth_call', [{ to: chainConfig.contracts.gasPriceOracle.address, data }, block])
  if (typeof result !== 'string' || result.length !== 66) throw new Error()
  return quantity(result)
}

export async function receipt({ url, id }: Config, hash: Hex) {
  const row = await rpc(url, 'eth_getTransactionReceipt', [hash]) as Record<string, unknown> | null
  if (row === null) return null
  if (typeof row.transactionHash !== 'string' || row.transactionHash.toLowerCase() !== hash ||
      (row.status !== '0x0' && row.status !== '0x1')) throw new Error()
  const gasUsed = quantity(row.gasUsed)
  let cost = gasUsed * quantity(row.effectiveGasPrice)
  if (id === 10) {
    cost += quantity(row.l1Fee)
    cost += row.operatorFee === undefined
      ? await oracle(url, gasUsed, toHex(quantity(row.blockNumber)))
      : quantity(row.operatorFee)
  }
  return { status: row.status === '0x1' ? 'mined' : 'failed', cost }
}

export async function simulate({ url, account, factory, maxGas, maxFee }: Config, data: Hex) {
  const [block, tip] = await Promise.all([
    rpc(url, 'eth_getBlockByNumber', ['latest', false]),
    rpc(url, 'eth_maxPriorityFeePerGas'),
  ])
  const base = quantity((block as { baseFeePerGas: unknown }).baseFeePerGas)
  const maxPriorityFeePerGas = quantity(tip)
  const maxFeePerGas = 2n * base + maxPriorityFeePerGas
  if (maxFeePerGas > maxFee) throw new Rejection(-32014, 'Fee exceeds limit')
  const call = { from: account.address, to: factory, data, value: '0x0',
    maxFeePerGas: toHex(maxFeePerGas), maxPriorityFeePerGas: toHex(maxPriorityFeePerGas) }
  try {
    const gas = quantity(await rpc(url, 'eth_estimateGas', [call]))
    if (gas === 0n || gas > maxGas) throw new Rejection(-32013, 'Gas estimate outside limit')
    const result = await rpc(url, 'eth_call', [{ ...call, gas: toHex(gas) }, 'latest'])
    if (typeof result !== 'string' || !/^0x0{24}[\da-f]{40}$/i.test(result)) throw new Error()
    return { to: factory, data, value: 0n, gas, maxPriorityFeePerGas, maxFeePerGas }
  } catch (error) {
    if (error instanceof Rejection) throw error
    throw new Rejection(-32012, 'Simulation failed')
  }
}

export async function prepare(config: Config, data: Hex, nextNonce: number) {
  const { url, account, id } = config
  const nonce = Math.max(nextNonce, await nonceAt(url, account.address, 'pending'))
  if (!Number.isSafeInteger(nonce)) throw new Error()
  const tx = { type: 'eip1559' as const, chainId: id, nonce, ...await simulate(config, data) }
  let cost = tx.gas * tx.maxFeePerGas
  if (id === 10) {
    // The OP oracle expects an unsigned envelope and accounts for the signature itself.
    cost += await oracle(url, serializeTransaction(tx))
    cost += await oracle(url, tx.gas)
  }
  if (cost > config.maxCost) throw new Rejection(-32014, 'Transaction cost exceeds limit')
  return { tx, cost }
}

export async function broadcast(url: string, raw: Hex, expected: Hex) {
  try {
    const hash = await rpc(url, 'eth_sendRawTransaction', [raw])
    if (typeof hash === 'string' && hash.toLowerCase() === expected) return 'sent'
  } catch (error) {
    // Require both a transaction rejection code and an explicit, unambiguous reason.
    if (error instanceof RpcError && error.data == null && [-32602, -32000, -32003, 3].includes(error.code) &&
        /^(invalid (params|parameters|transaction|sender|signature|chain id)|intrinsic gas too low|execution reverted|rlp: invalid encoding)$/i.test(error.message.trim()))
      return 'rejected'
  }
  return 'pending'
}
