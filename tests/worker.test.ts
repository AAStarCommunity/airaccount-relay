import { deployment, sqlite, webCrypto } from './runtime.mjs'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AAStarAirAccountFactoryV7ABI as abi, airAccountFactoryActions, getCanonicalAddresses } from '@aastar/sdk/core'
import {
  createWalletClient, custom, decodeFunctionData, encodeFunctionData, parseAbi, keccak256, padHex, parseTransaction,
  recoverTransactionAddress, toHex, zeroAddress, zeroHash, type Address, type Hex, type TransactionSerializedEIP1559,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { sepolia } from 'viem/chains'
import { getConfig, type Env, type Failure } from '../src/config'
import { Relay } from '../src/relay'
import worker from '../src/worker'

// Exercise the OP branch without changing the real SDK address or enabling OP in production.
const op = vi.hoisted(() => ({ enabled: false }))
vi.mock('@aastar/sdk/core', async importOriginal => {
  const sdk = await importOriginal<typeof import('@aastar/sdk/core')>()
  return { ...sdk, getCanonicalAddresses: (id: number) =>
    sdk.getCanonicalAddresses(id === 10 && op.enabled ? 11155111 : id) }
})

const key = padHex('0x01') // Public test vector only.
const relay = privateKeyToAccount(key).address
const factory = getCanonicalAddresses(sepolia.id)!.airAccountFactoryV7
const alice = '0x1111111111111111111111111111111111111111'
const bob = '0x2222222222222222222222222222222222222222'
const signature: Hex = `0x${'ab'.repeat(65)}`
const config = {
  guardians: [zeroAddress, zeroAddress, zeroAddress],
  guardianP256X: [zeroHash, zeroHash, zeroHash], guardianP256Y: [zeroHash, zeroHash, zeroHash],
  dailyLimit: 1n, approvedAlgIds: [2, 3], minDailyLimit: 0n, initialTokens: [], initialTokenConfigs: [],
  tier1Limit: 0n, tier2Limit: 0n,
} as const
function data(owner: Address = alice, sig: Hex = signature) {
  return encodeFunctionData({ abi, functionName: 'createAccount',
    args: [owner, 7n, config, zeroHash, zeroHash, 2n, 2000000000n, sig] })
}
const tx = { from: relay, to: factory, data: data() }
const auth = 'Bearer synthetic-passport'
const url = 'https://relay.test/rpc/11155111'
const transportUrl = 'https://upstream.invalid'
type Reply = { id: number, result?: Hex, error?: Failure }
function request(body: unknown, token = auth, origin?: string, endpoint = url) {
  const headers = new Headers()
  if (token) headers.set('Authorization', token)
  if (origin !== undefined) headers.set('Origin', origin)
  return worker.fetch(new Request(endpoint, { method: 'POST', headers, body: JSON.stringify(body) }), env)
}
function rpc(method: string, params: unknown[] = []) {
  return { jsonrpc: '2.0', id: 42, method, params }
}
const sendBody = (overrides = {}) => rpc('eth_sendTransaction', [{ ...tx, ...overrides }])
async function send(overrides = {}, token = auth) {
  return (await request(sendBody(overrides), token)).json<Reply>()
}
async function health() {
  return (await worker.fetch(new Request('https://relay.test/health'), env)).json<{
    paused: boolean, chains: Record<number, { enabled: boolean, relay: string | null, degraded: boolean, pending: number }>
  }>()
}

let env: Env
let db: ReturnType<typeof sqlite>
let instance: Relay | undefined
let methods: string[]
let signed: TransactionSerializedEIP1559[]
let calls: Record<string, unknown[]>
let results: Record<string, unknown>
let intercept: (method: string, params: unknown[]) => Response | undefined | Promise<Response | undefined>
let fault: 'timeout' | 'rejected' | 'known' | 'wrong hash' | 'revert' | undefined

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.stubGlobal('crypto', webCrypto())
  op.enabled = false
  intercept = () => undefined
  db = sqlite()
  instance = undefined
  const storage = db.storage as Pick<DurableObjectStorage, 'sql' | 'sync'>
  env = {
    RELAYS: { getByName(name: string) {
      return instance ??= new Relay(storage, env, name)
    } } as unknown as Env['RELAYS'],
    PAUSED: 'false', DEPLOYER_KEY_11155111: key, RPC_URL_11155111: transportUrl,
    RELAY_CLIENT_TOKENS: 'passport:synthetic-passport,yaa:synthetic-yaa',
    MAX_FEE_GWEI_11155111: '10', MIN_BALANCE_WEI_11155111: '1000',
    DAILY_CAP_11155111: '10', PER_CLIENT_DAILY_CAP: '5',
  }
  methods = []
  calls = {}
  signed = []
  fault = undefined
  results = {
    eth_getTransactionReceipt: null, eth_getTransactionByHash: null, eth_chainId: toHex(sepolia.id), eth_getBalance: toHex(10n ** 18n),
    eth_call: padHex(alice), eth_estimateGas: toHex(900000),
    eth_getBlockByNumber: { baseFeePerGas: toHex(2000000000n) },
    eth_maxPriorityFeePerGas: toHex(1000000000n), eth_getTransactionCount: '0x7',
  }
  vi.stubGlobal('fetch', vi.fn(async (target: string, init: RequestInit) => {
    expect(target).toBe(transportUrl)
    const { method, params, id } = JSON.parse(String(init.body))
    methods.push(method)
    calls[method] = params
    const error = (code: number, message = 'private error') => Response.json({ id, jsonrpc: '2.0', error: { code, message } })
    const overridden = await intercept(method, params)
    if (overridden) return overridden
    let result = results[method]
    if (method === 'eth_call' && fault === 'revert') return error(3)
    if (method === 'eth_sendRawTransaction') {
      const raw = params[0]
      signed.push(raw)
      result = keccak256(raw)
      expect(db.rows()).toContainEqual(expect.objectContaining({ txHash: result, raw }))
      if (fault === 'timeout') throw new Error('private error')
      if (fault === 'rejected') return error(-32602, 'invalid params')
      if (fault === 'known') return error(-32000)
      if (fault === 'wrong hash') result = zeroHash
    }
    if (result === undefined) throw new Error('Unexpected RPC')
    return Response.json({ id, jsonrpc: '2.0', result })
  }))
})

afterEach(() => {
  db.close()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('requires credentials, even for aastar.io, and checks exact origins when present', async () => {
  for (const bearer of ['', 'Bearer wrong', 'Basic synthetic-passport'])
    expect((await request(sendBody(), bearer, 'https://aastar.io')).status).toBe(401)
  for (const origin of ['https://evilaastar.io', 'https://aastar.io.evil.com', 'https://aastar.io/path',
    'http://aastar.io', 'null', '', 'http://localhost:3000', 'https://user@aastar.io'])
    expect((await request(sendBody(), auth, origin)).status).toBe(403)
  env.ALLOWED_DEV_ORIGINS = 'http://localhost:3000'
  for (const origin of ['http://localhost:3000', 'https://aastar.io', 'https://a.b.aastar.io'])
    expect(await (await request(rpc('eth_accounts'), auth, origin)).json()).toEqual({
      id: 42, jsonrpc: '2.0', result: [relay],
    })
  expect(fetch).not.toHaveBeenCalled()
})

it('rejects batches, invalid envelopes and all other methods', async () => {
  for (const body of [[sendBody()], null, { method: 'eth_sendTransaction' }])
    expect(await (await request(body)).json()).toMatchObject({ error: { code: -32600 } })
  for (const method of ['eth_sendRawTransaction', 'eth_estimateGas', 'wallet_sendTransaction', 'eth_call'])
    expect(await (await request(rpc(method))).json()).toMatchObject({ error: { code: -32601 } })
  expect(fetch).not.toHaveBeenCalled()
})

it('disables absent keys, unlisted chains, unknown chains and the SDK zero factory', async () => {
  env.ENABLED_CHAINS = '11155111,10'
  env.DEPLOYER_KEY_10 = key
  for (const chain of [10, 1]) {
    const res = await request(sendBody(), auth, undefined, 'https://relay.test/rpc/' + chain)
    expect(await res.json()).toMatchObject({ error: { code: -32001, message: expect.stringContaining(chain === 10 ? 'factory' : 'Unsupported') } })
  }
  env.ENABLED_CHAINS = '10'
  expect((await send()).error?.message).toContain('not enabled')
  env.ENABLED_CHAINS = '11155111'
  delete env.DEPLOYER_KEY_11155111
  expect((await send()).error?.message).toContain('key missing')
  expect((await health()).chains[11155111].enabled).toBe(false)
  expect(fetch).not.toHaveBeenCalled()
})

it.each([
  [{ from: alice }, 'From'], [{ to: alice }, 'factory'], [{ value: '0x1' }, 'zero'],
  [{ data: encodeFunctionData({ abi, functionName: 'createNonces', args: [alice] }) }, 'Only createAccount'],
  [{ data: '0xdeadbeef' }, 'calldata'], [{ data: data(alice, '0x') }, 'ownerSig'],
  [{ data: tx.data + '00' }, 'canonical'],
] as const)('refuses unsafe transactions before upstream calls (%#)', async (overrides, reason) => {
  expect((await send(overrides)).error).toMatchObject({ code: -32602, message: expect.stringContaining(reason) })
  expect(fetch).not.toHaveBeenCalled()
})

it('pauses sends but keeps read methods and health available', async () => {
  env.PAUSED = 'true'
  expect((await send()).error?.code).toBe(-32004)
  expect(await (await request(rpc('eth_chainId'))).json()).toMatchObject({ result: '0xaa36a7' })
  expect(fetch).not.toHaveBeenCalled()
  expect((await health()).paused).toBe(true)
})

it('checks chain identity, balance and public health without leaking credentials', async () => {
  results.eth_chainId = '0xa'
  expect((await send()).error?.message).toContain('mismatch')
  results.eth_chainId = '0xaa36a7'
  results.eth_getBalance = '0x1'
  expect((await send()).error?.code).toBe(-32011)
  const status = await health()
  expect(status.chains[11155111]).toMatchObject({ enabled: true, relay, degraded: true })
  expect(status.chains[10]).toMatchObject({ enabled: false, relay: null, degraded: false })
  expect(JSON.stringify(status)).not.toContain(key)
  expect(signed).toHaveLength(0)
})

it('stops on revert, gas or fee limits and allows a corrected request', async () => {
  fault = 'revert'
  expect((await send()).error).toEqual({ code: -32012, message: 'Simulation failed' })
  expect(methods).toContain('eth_estimateGas')
  fault = undefined
  results.eth_estimateGas = toHex(2000001)
  expect((await send()).error?.code).toBe(-32013)
  results.eth_estimateGas = toHex(900000)
  env.MAX_FEE_GWEI_11155111 = '4.99'
  expect((await send()).error?.code).toBe(-32014)
  expect(signed).toHaveLength(0)
  env.MAX_FEE_GWEI_11155111 = '5'
  expect((await send()).result).toBeTruthy()
})

it('M1 simulates the signed gas and fees and redacts logs', async () => {
  const reply = await send({
    from: relay.toLowerCase(), to: factory.toLowerCase(), value: '0x0', gas: '0xff', nonce: '0xff',
    gasPrice: '0xff', maxFeePerGas: '0xff', maxPriorityFeePerGas: '0xff', authorizationList: [{}],
  })
  expect(reply).toEqual({ id: 42, jsonrpc: '2.0', result: keccak256(signed[0]) })
  expect(await recoverTransactionAddress({ serializedTransaction: signed[0] })).toBe(relay)
  expect(parseTransaction(signed[0])).toMatchObject({
    type: 'eip1559', to: factory.toLowerCase(), chainId: sepolia.id, nonce: 7, gas: 900000n,
    data: tx.data, maxFeePerGas: 5000000000n, maxPriorityFeePerGas: 1000000000n,
  })
  const estimate = { ...tx, value: '0x0', maxFeePerGas: toHex(5000000000n), maxPriorityFeePerGas: toHex(1000000000n) }
  expect(calls.eth_call).toEqual([{ ...estimate, gas: toHex(900000) }, 'latest'])
  expect(calls.eth_estimateGas).toEqual([estimate])
  expect(methods.filter(m => m === 'eth_call')).toHaveLength(2)
  expect(calls.eth_getTransactionCount).toEqual([relay, 'pending'])
  expect(methods.at(-1)).toBe('eth_sendRawTransaction')
  const logs = vi.mocked(console.log).mock.calls
  expect(logs).toHaveLength(1)
  expect(JSON.parse(logs[0][0])).toMatchObject({ client: 'passport', owner: alice, txHash: reply.result })
  for (const secret of [signature, 'synthetic-passport', key]) expect(JSON.stringify(logs)).not.toContain(secret)
})

it('serializes concurrent owners, remembers the nonce floor and deduplicates across restarts', async () => {
  const replies = await Promise.all([send(), send(), send({ data: data(bob) })])
  const accepted = replies.filter(r => r.result)
  expect(accepted).toHaveLength(2)
  expect([...new Set(signed)].map(raw => parseTransaction(raw).nonce)).toEqual([7, 8])
  const original = keccak256(signed.find(raw => parseTransaction(raw).data === tx.data)!)
  expect(replies.find(r => r.error)?.error).toMatchObject({ code: -32020, data: { txHash: original } })
  instance = undefined
  expect((await send()).error?.data?.txHash).toBe(original)
  expect(new Set(signed).size).toBe(2)
})

it('enforces separate UTC caps for the whole chain and each authenticated client', async () => {
  env.DAILY_CAP_11155111 = '2'
  env.PER_CLIENT_DAILY_CAP = '1'
  expect((await send()).result).toBeTruthy()
  expect((await send({ data: data(bob) })).error?.code).toBe(-32022)
  expect((await send({ data: data(bob) }, 'Bearer synthetic-yaa')).result).toBeTruthy()
  expect((await send({ data: data(factory) })).error?.code).toBe(-32021)
  expect(new Set(signed).size).toBe(2)
})

it('M3 releases only explicit transaction rejections', async () => {
  env.DAILY_CAP_11155111 = '1'
  fault = 'rejected'
  expect((await send()).error?.code).toBe(-32023)
  expect((await health()).chains[11155111].pending).toBe(0)
  fault = undefined
  expect((await send()).result).toBe(keccak256(signed[0]))
  expect(signed[1]).toBe(signed[0])
})

it.each(['timeout', 'known', 'wrong hash'] as const)('persists pending across restarts after %s', async reason => {
  fault = reason
  const first = await send()
  expect(first.error).toMatchObject({ code: -32024, data: { txHash: keccak256(signed[0]) } })
  instance = undefined
  expect((await send()).error).toEqual(first.error)
  expect((await send({ data: data(bob) })).error?.code).toBe(-32025)
  expect(signed).toEqual([signed[0], signed[0], signed[0]])
  expect((await health()).chains[11155111].pending).toBe(1)
  expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain('private error')
})

it('runs the SDK action with a viem JSON-RPC account through the Worker', async () => {
  const observed: string[] = []
  const wallet = createWalletClient({
    chain: sepolia, account: relay,
    transport: custom({
      async request({ method, params }) {
        observed.push(method)
        const response = await request(rpc(method, params))
        const reply = await response.json<Reply>()
        if (reply.error) throw reply.error
        return reply.result
      },
    }),
  })
  const hash = await airAccountFactoryActions(factory)(wallet).createAccount({
    owner: alice, salt: 7n, config, nonce: 2n, deadline: 2000000000n, ownerSig: signature,
    account: wallet.account,
  })
  expect(observed).toEqual(['eth_chainId', 'eth_sendTransaction'])
  expect(hash).toBe(keccak256(signed[0]))
  expect(parseTransaction(signed[0]).data).toBe(tx.data)
})

it('resumes the nonce queue only after a matching hash, sender and nonce are visible', async () => {
  fault = 'timeout'
  const hash = (await send()).error?.data?.txHash
  fault = 'known'
  results.eth_getTransactionByHash = { hash, from: relay, nonce: '0x8' }
  expect((await send({ data: data(bob) })).error?.code).toBe(-32025)
  results.eth_getTransactionByHash = { hash, from: relay, nonce: '0x7' }
  expect((await send()).error).toEqual({
    code: -32020, message: 'Owner already sponsored', data: { txHash: hash },
  })
  expect(calls.eth_getTransactionByHash).toEqual([hash])
  expect((await health()).chains[11155111].pending).toBe(1)
  fault = undefined
  expect((await send({ data: data(bob) })).result).toBeTruthy()
  expect([...new Set(signed)].map(raw => parseTransaction(raw).nonce)).toEqual([7, 8])
})

it('resets quotas at UTC midnight without forgetting owners', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-12T23:59:59Z'))
  env.DAILY_CAP_11155111 = '1'
  env.PER_CLIENT_DAILY_CAP = '1'
  const original = await send()
  expect((await send({ data: data(bob) })).error?.code).toBe(-32021)
  vi.setSystemTime(new Date('2026-12-13T00:00:00Z'))
  expect((await send()).error?.data?.txHash).toBe(original.result)
  expect((await send({ data: data(bob) })).result).toBeTruthy()
})

const reserve = 900000n * 5000000000n
const other = 'Bearer synthetic-yaa'
const next = () => send({ data: data(bob) })
const rpcResult = (result: unknown) => Response.json({ id: 1, jsonrpc: '2.0', result })
const mined = (transactionHash: Hex, status = '0x1') => ({
  transactionHash, status, gasUsed: toHex(21000), effectiveGasPrice: toHex(3),
})

it('H1 replays all missing sent nonces in order after restart', async () => {
  const first = await send()
  instance = undefined
  methods.length = 0
  expect((await next()).result).toBeTruthy()
  expect(calls.eth_getTransactionReceipt).toEqual([first.result])
  expect(methods.indexOf('eth_getTransactionReceipt')).toBeLessThan(methods.indexOf('eth_sendRawTransaction'))
  expect(signed.map(raw => parseTransaction(raw).nonce)).toEqual([7, 7, 8])
  expect(signed[0]).toBe(signed[1])
  expect((await health()).chains[11155111].pending).toBe(2)
  instance = undefined
  const checked: unknown[] = []
  intercept = (method, params) => {
    if (method === 'eth_getTransactionReceipt') checked.push(params[0])
    if (method === 'eth_getTransactionCount' && params[1] === 'pending') return rpcResult('0xc')
  }
  expect((await send({ data: data(factory) })).result).toBeTruthy()
  expect(checked).toEqual([first.result, keccak256(signed[2])])
  expect(signed.slice(3, 5)).toEqual([signed[0], signed[2]])
  expect(parseTransaction(signed[5]).nonce).toBe(12)
})

it('H1 blocks a new nonce when replay of a sent transaction is uncertain', async () => {
  await send()
  fault = 'rejected'
  expect((await next()).error?.code).toBe(-32025)
  expect(signed).toEqual([signed[0], signed[0]])
  expect(db.rows()).toMatchObject([{ nonce: 7, status: 'sent', cost: String(reserve) }])
})

it('H2 recovers HTTP 503 by replaying persisted bytes before a fresh nonce', async () => {
  let stored: unknown
  intercept = method => {
    if (method === 'eth_sendRawTransaction') {
      stored = db.rows()[0]
      return new Response(null, { status: 503 })
    }
  }
  const first = await send()
  expect(first.error?.code).toBe(-32024)
  expect(stored).toMatchObject({ status: 'pending', txHash: first.error?.data?.txHash, cost: String(reserve) })
  instance = undefined
  intercept = () => undefined
  expect((await next()).result).toBeTruthy()
  expect(stored).toMatchObject({ raw: signed[0] })
  expect(signed.map(raw => parseTransaction(raw).nonce)).toEqual([7, 8])
  expect(db.rows().map((row: { status: string }) => row.status)).toEqual(['sent', 'sent'])
})

it('H2 recovers a crash between persistence and broadcast', async () => {
  vi.spyOn(db.storage, 'sync').mockRejectedValueOnce(new Error())
  expect((await send()).error?.code).toBe(-32010)
  const [saved] = db.rows()
  expect(saved.status).toBe('pending')
  expect(signed).toHaveLength(0)
  instance = undefined
  await next()
  expect(signed[0]).toBe(saved.raw)
  expect(keccak256(signed[0])).toBe(saved.txHash)
  expect(parseTransaction(signed[1]).nonce).toBe(8)
})

it('H2 fails and alerts on consumed latest nonce without receipt', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  fault = 'timeout'
  const hash = (await send()).error?.data?.txHash
  instance = undefined
  fault = undefined
  intercept = (method, params) => {
    if (method === 'eth_getTransactionCount' && params[1] === 'latest') return rpcResult('0x8')
  }
  expect((await next()).result).toBeTruthy()
  expect(db.rows()[0]).toMatchObject({ status: 'failed', txHash: hash })
  expect(log).toHaveBeenCalledWith(expect.stringContaining(hash!))
  expect(JSON.stringify(log.mock.calls)).not.toContain(signed[0])
  expect(signed.map(raw => parseTransaction(raw).nonce)).toEqual([7, 8])
  expect((await health()).chains[11155111].pending).toBe(1)
})

it.each([undefined, '45'])('H2 degrades on stale sent rows at %s seconds', async seconds => {
  vi.useFakeTimers({ toFake: ['Date'] })
  env.STUCK_AFTER_SECONDS = seconds
  const start = Date.now()
  await send()
  vi.setSystemTime(start + Number(seconds ?? 600) * 1000 - 30001)
  expect((await health()).chains[11155111].degraded).toBe(false)
  vi.setSystemTime(start + Number(seconds ?? 600) * 1000)
  expect((await health()).chains[11155111]).toMatchObject({ degraded: true, pending: 1 })
  expect(signed).toHaveLength(1)
})

it('H3 preserves the floor across restarts and UTC rollover', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-12T23:59:59Z'))
  results.eth_getBalance = toHex(999n + reserve)
  expect((await send()).error?.code).toBe(-32011)
  results.eth_getBalance = toHex(1000n + reserve)
  expect((await send()).result).toBeTruthy()
  expect(calls.eth_getBalance).toEqual([relay, 'latest'])
  instance = undefined
  vi.setSystemTime(new Date('2026-12-13T00:00:00Z'))
  results.eth_getBalance = toHex(999n + 2n * reserve)
  expect((await next()).error?.code).toBe(-32011)
  results.eth_getBalance = toHex(1000n + 2n * reserve)
  expect((await next()).result).toBeTruthy()
})

it.each(['0x1', '0x0'])('H3 settles receipt %s against the original UTC budget', async status => {
  env.DAILY_BUDGET_WEI_11155111 = String(reserve + 63000n)
  const hash = (await send()).result!
  expect((await send({ data: data(bob) }, other)).error?.code).toBe(-32021)
  instance = undefined
  results.eth_getTransactionReceipt = mined(hash, status)
  env.DAILY_BUDGET_WEI_11155111 = String(reserve + 62999n)
  expect((await next()).error?.code).toBe(-32021)
  expect(db.rows()[0]).toMatchObject({ status: status === '0x1' ? 'mined' : 'failed', cost: '63000' })
  env.DAILY_BUDGET_WEI_11155111 = String(reserve + 63000n)
  results.eth_getBalance = toHex(1000n + reserve)
  expect((await next()).result).toBeTruthy()
  expect((await health()).chains[11155111].pending).toBe(1)
})

it('H3 guards wei precision and the per-transaction ceiling', async () => {
  results.eth_estimateGas = toHex(2000000)
  env.MAX_TX_COST_WEI_11155111 = '9999999999999999'
  expect((await send()).error?.code).toBe(-32014)
  env.MAX_TX_COST_WEI_11155111 = '10000000000000000'
  env.DAILY_BUDGET_WEI_11155111 = '19999999999999999'
  expect((await send()).result).toBeTruthy()
  expect((await next()).error?.code).toBe(-32021)
  delete env.DAILY_BUDGET_WEI_11155111
  expect((await next()).result).toBeTruthy()
})

it('M1 rejects a revert at the final gas limit inside the DO', async () => {
  let simulations = 0
  intercept = (method, params) => {
    if (method === 'eth_estimateGas' && simulations) return rpcResult(toHex(910000))
    if (method === 'eth_call' && ++simulations === 2 && (params[0] as { gas: Hex }).gas === toHex(910000))
      return rpcResult('0x')
  }
  expect((await send()).error?.code).toBe(-32012)
  expect(simulations).toBe(2)
  expect(db.rows()).toHaveLength(0)
})

it('M2 includes OP oracle fees in the ceiling, reserve and settlement', async () => {
  op.enabled = true
  Object.assign(env, {
    ENABLED_CHAINS: '10', DEPLOYER_KEY_10: key, RPC_URL_10: transportUrl,
    MIN_BALANCE_WEI_10: '1000', MAX_FEE_GWEI_10: '0.1', DAILY_CAP_10: '10',
  })
  expect(getConfig(env, 10).dailyBudget).toBe(2000000000000000n)
  results.eth_chainId = '0xa'
  results.eth_getBlockByNumber = { baseFeePerGas: '0x2' }
  results.eth_maxPriorityFeePerGas = '0x1'
  const abi = parseAbi(['function getL1Fee(bytes) view returns (uint256)', 'function getOperatorFee(uint256) view returns (uint256)'])
  const oracleCalls: unknown[] = []
  let available = false
  intercept = (method, params) => {
    if (method !== 'eth_call') return
    const call = params[0] as { to: string, data: Hex }
    if (call.to.toLowerCase() !== '0x420000000000000000000000000000000000000f') return
    const { functionName, args } = decodeFunctionData({ abi, data: call.data })
    oracleCalls.push([functionName, args[0], params[1]])
    if (!available) return rpcResult('0x')
    return rpcResult(padHex(toHex(functionName === 'getL1Fee' ? 12345 : 77)))
  }
  const sendOP = async (owner: Address) => (await request(sendBody({ data: data(owner) }), auth, undefined,
    'https://relay.test/rpc/10')).json<Reply>()
  const cost = 900000n * 5n + 12345n + 77n
  expect((await sendOP(alice)).error?.code).toBe(-32010)
  available = true
  env.MAX_TX_COST_WEI_10 = String(cost - 1n)
  expect((await sendOP(alice)).error?.code).toBe(-32014)
  env.MAX_TX_COST_WEI_10 = String(cost)
  env.DAILY_BUDGET_WEI_10 = String(cost - 1n)
  expect((await sendOP(alice)).error?.code).toBe(-32021)
  env.DAILY_BUDGET_WEI_10 = String(cost + 63000n + 100n + 77n)
  const hash = (await sendOP(alice)).result!
  expect(db.rows()[0]).toMatchObject({ cost: String(cost) })
  const unsigned = (oracleCalls[0] as [string, TransactionSerializedEIP1559])[1]
  expect(parseTransaction(unsigned)).toMatchObject({ chainId: 10, data: tx.data, nonce: 7, gas: 900000n, maxFeePerGas: 5n })
  expect(oracleCalls).toContainEqual(['getOperatorFee', 900000n, 'latest'])
  results.eth_getTransactionReceipt = { ...mined(hash), l1Fee: '0x64', blockNumber: '0x8' }
  expect((await sendOP(bob)).result).toBeTruthy()
  expect(oracleCalls).toContainEqual(['getOperatorFee', 21000n, '0x8'])
  expect(db.rows()[0]).toMatchObject({ status: 'mined', cost: '63177' })
})

it.each([
  { error: { code: -32602 } },
  { error: { code: -32602, message: 1 } },
  { error: { code: -32602.1, message: 'invalid params' } },
  { error: { code: -32602, message: 'invalid params' }, result: null },
  { error: { code: -32602, message: 'nonce too low' } },
  { error: { code: -32602, message: 'invalid params', data: { reason: 'nonce too low' } } },
  { error: { code: -32000, message: 'nonce too low' } },
  { error: { code: -32601, message: 'method not found' } },
  { error: { code: -32602, message: 'gateway timeout' } },
  { error: { code: -32000, message: 'already known' } },
])('M3 retains ambiguous broadcast %# for reconciliation', async payload => {
  intercept = method => method === 'eth_sendRawTransaction'
    ? Response.json({ jsonrpc: '2.0', id: 1, ...payload }) : undefined
  const reply = await send()
  expect(reply.error?.code).toBe(-32024)
  expect(db.rows()).toMatchObject([{ txHash: reply.error?.data?.txHash, status: 'pending', cost: String(reserve) }])
  intercept = () => undefined
  expect((await next()).result).toBeTruthy()
  expect(keccak256(signed[0])).toBe(reply.error?.data?.txHash)
})

it('M4 counts rejected attempts per client across restarts', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-12T00:00:00Z'))
  env.RATE_PER_MINUTE = '2'
  expect((await send({ to: alice })).error?.code).toBe(-32602)
  fault = 'revert'
  expect((await send()).error?.code).toBe(-32012)
  instance = undefined
  fault = undefined
  const before = methods.length
  expect((await send()).error?.code).toBe(-32022)
  expect(methods).toHaveLength(before)
  expect((await send({}, other)).result).toBeTruthy()
  vi.setSystemTime(new Date('2026-12-12T00:01:00Z'))
  expect((await next()).result).toBeTruthy()
})

it('M4 keeps rejected preflight outside a busy signing queue', async () => {
  function signal() {
    let resolve!: () => void
    const promise = new Promise<void>(done => { resolve = done })
    return { resolve, promise }
  }
  const started = signal()
  const release = signal()
  intercept = async method => {
    if (method === 'eth_sendRawTransaction') {
      started.resolve()
      await release.promise
    }
  }
  const first = send()
  await started.promise
  try {
    const queued = vi.spyOn(instance!, 'send')
    fault = 'revert'
    expect((await send({ data: data(bob) }, other)).error?.code).toBe(-32012)
    expect((await send({ to: alice }, other)).error?.code).toBe(-32602)
    expect(queued).not.toHaveBeenCalled()
  } finally {
    fault = undefined
    release.resolve()
    await first
  }
})

it('M5 coalesces health for 30 seconds and hides upstream details', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const start = Date.now()
  const snapshots = await Promise.all([health(), health(), health()])
  expect(snapshots[0]).toEqual({ paused: false, chains: {
    11155111: { enabled: true, relay, pending: 0, degraded: false },
    10: { enabled: false, relay: null, pending: null, degraded: false },
  } })
  vi.setSystemTime(start + 29999)
  results.eth_chainId = '0xa'
  expect(await health()).toEqual(snapshots[0])
  expect(methods).toEqual(['eth_chainId', 'eth_getBalance'])
  vi.setSystemTime(start + 30000)
  const degraded = await health()
  expect(degraded.chains[11155111]).toEqual({ enabled: true, relay, pending: 0, degraded: true })
  expect(await health()).toEqual(degraded)
  expect(methods).toEqual(['eth_chainId', 'eth_getBalance', 'eth_chainId'])
})

it('M6 revalidates chain, credentials, destination, calldata and owner in the DO', async () => {
  const stub = env.RELAYS.getByName('11155111')
  const input = { chainId: sepolia.id, authorization: auth, owner: alice, params: [tx] } as const
  expect(await stub.send({ ...input, chainId: 10 })).toMatchObject({ error: { code: -32001 } })
  expect(await stub.send({ ...input, authorization: 'Bearer forged' })).toMatchObject({ error: { code: -32002 } })
  for (const override of [{ owner: bob }, { params: [{ ...tx, to: bob }] },
    { params: [{ ...tx, data: '0xdeadbeef' }] }, { params: [{ ...tx, data: tx.data + '00' }] },
    { params: [{ ...tx, chainId: 10 }] }] as const)
    expect(await stub.send({ ...input, ...override })).toMatchObject({ error: { code: -32602 } })
  expect(fetch).not.toHaveBeenCalled()
  fault = 'revert'
  expect(await stub.send(input)).toMatchObject({ error: { code: -32012 } })
  expect(signed).toHaveLength(0)
})

it('L1 binds explicit chainId to the route', async () => {
  for (const chainId of ['0xa', 10, null, {}, '0xaa36a7junk'])
    expect((await send({ chainId })).error?.code).toBe(-32602)
  expect(fetch).not.toHaveBeenCalled()
  expect((await send({ chainId: '0xaa36a7' })).result).toBeTruthy()
  expect((await send({ chainId: 11155111, data: data(bob) })).result).toBeTruthy()
})

it('L2 matches README defaults to Wrangler variables', () => {
  const { vars, readme } = deployment()
  expect(vars).toMatchObject({ ENABLED_CHAINS: '11155111', MIN_BALANCE_WEI_11155111: '10000000000000000',
    RPC_URL_11155111: 'https://ethereum-sepolia-rpc.publicnode.com', RATE_PER_MINUTE: '20',
    STUCK_AFTER_SECONDS: '600', DAILY_BUDGET_WEI_11155111: '20000000000000000', DAILY_BUDGET_WEI_10: '2000000000000000' })
  for (const name of Object.keys(vars)) {
    if (name.endsWith('_10')) continue
    const prefix = name.replace(/_11155111$/, '_*')
    const expected = prefix === name ? vars[name] || '空' : vars[name] + ' / ' + vars[name.replace(/11155111$/, '10')]
    expect(readme).toContain('| ' + prefix + ' | ' + expected + ' |')
  }
})

it('L3 hides both pending and sent hashes from other clients', async () => {
  const occupied = { code: -32020, message: 'Owner already sponsored' }
  fault = 'timeout'
  const first = await send()
  expect(first.error?.code).toBe(-32024)
  const stub = env.RELAYS.getByName('11155111')
  await expect(stub.occupied(alice, 'passport')).rejects.toMatchObject({ code: -32002 })
  expect(await stub.occupied(alice, other)).toEqual(occupied)
  expect((await send({}, other)).error).toEqual(occupied)
  expect((await send()).error).toEqual(first.error)
  fault = undefined
  expect((await send({}, other)).error).toEqual(occupied)
  fault = 'revert'
  expect((await send({}, other)).error).toEqual(occupied)
  expect((await send()).error).toEqual({ ...occupied, data: first.error?.data })
})

it('L4 fails closed on missing or malformed PAUSED in both layers and health', async () => {
  const stub = env.RELAYS.getByName('11155111')
  for (const value of [undefined, false, true, 'False', '', 'false ', '0', 'true']) {
    env.PAUSED = value as string
    expect((await send()).error?.code).toBe(-32004)
    expect(await stub.send({ chainId: sepolia.id, authorization: auth, owner: alice, params: [tx] })).toMatchObject({ error: { code: -32004 } })
    expect((await health()).paused).toBe(true)
  }
  expect(signed).toHaveLength(0)
  env.PAUSED = 'false'
  expect((await health()).paused).toBe(false)
  expect((await send()).result).toBeTruthy()
})

it('H1 migrates legacy sent rows without inventing signed bytes', async () => {
  const { sql } = db.storage
  sql.exec(`CREATE TABLE sends (
    owner TEXT PRIMARY KEY, txHash TEXT NOT NULL, status TEXT NOT NULL,
    wallet TEXT NOT NULL, nonce INTEGER NOT NULL, client TEXT NOT NULL,
    day TEXT NOT NULL, created INTEGER NOT NULL, UNIQUE(wallet, nonce)
  )`)
  sql.exec("INSERT INTO sends VALUES (?, ?, 'sent', ?, 7, 'passport', '2026-01-01', 0)", alice, zeroHash, relay)
  expect((await next()).error?.code).toBe(-32025)
  expect(signed).toHaveLength(0)
  expect(db.rows()[0]).toMatchObject({ raw: null, status: 'sent', nonce: 7 })
  instance = undefined
  results.eth_getTransactionReceipt = mined(zeroHash)
  expect((await next()).result).toBeTruthy()
  expect(db.rows()[0]).toMatchObject({ status: 'mined', cost: '63000' })
  expect(parseTransaction(signed[0]).nonce).toBe(8)
})

it('H3 refuses to settle an unrelated or incomplete receipt', async () => {
  const hash = (await send()).result!
  for (const value of [mined(zeroHash), { ...mined(hash), gasUsed: null }, mined(hash, '0x2')]) {
    results.eth_getTransactionReceipt = value
    expect((await next()).error?.code).toBe(-32010)
    expect(db.rows()).toMatchObject([{ status: 'sent', cost: String(reserve) }])
  }
  expect(signed).toHaveLength(1)
})

it('M4 defaults to twenty attempts including malformed requests', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  for (let i = 0; i < 20; i++)
    expect(await (await request(null)).json()).toMatchObject({ error: { code: -32600 } })
  expect((await send()).error?.code).toBe(-32022)
  expect(fetch).not.toHaveBeenCalled()
})
