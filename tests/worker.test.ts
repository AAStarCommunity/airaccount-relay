import { sqlite, webCrypto } from './runtime.mjs'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AAStarAirAccountFactoryV7ABI as abi, airAccountFactoryActions, getCanonicalAddresses } from '@aastar/sdk/core'
import {
  createWalletClient, custom, encodeFunctionData, keccak256, padHex, parseTransaction,
  recoverTransactionAddress, toHex, zeroAddress, zeroHash, type Address, type Hex, type TransactionSerializedEIP1559,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { sepolia } from 'viem/chains'
import type { Env, Failure } from '../src/config'
import { Relay } from '../src/relay'
import worker from '../src/worker'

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
    paused: boolean, chains: Record<number, { enabled: boolean, relay: string | null, balanceOk: boolean | null, pending: number }>
  }>()
}

let env: Env
let db: ReturnType<typeof sqlite>
let instance: Relay | undefined
let methods: string[]
let signed: TransactionSerializedEIP1559[]
let calls: Record<string, unknown[]>
let results: Record<string, unknown>
let fault: 'timeout' | 'rejected' | 'known' | 'wrong hash' | 'revert' | undefined

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.stubGlobal('crypto', webCrypto())
  db = sqlite()
  instance = undefined
  const storage = db.storage as Pick<DurableObjectStorage, 'sql' | 'sync'>
  env = {
    RELAYS: { getByName(name: string) {
      expect(name).toBe('11155111')
      return instance ??= new Relay(storage, env)
    } } as unknown as Env['RELAYS'],
    DEPLOYER_KEY_11155111: key, RPC_URL_11155111: transportUrl,
    RELAY_CLIENT_TOKENS: 'passport:synthetic-passport,yaa:synthetic-yaa',
    MAX_FEE_GWEI_11155111: '10', MIN_BALANCE_WEI_11155111: '1000',
    DAILY_CAP_11155111: '10', PER_CLIENT_DAILY_CAP: '5',
  }
  methods = []
  calls = {}
  signed = []
  fault = undefined
  results = {
    eth_getTransactionByHash: null, eth_chainId: toHex(sepolia.id), eth_getBalance: toHex(10n ** 18n),
    eth_call: padHex(alice), eth_estimateGas: toHex(900000),
    eth_getBlockByNumber: { baseFeePerGas: toHex(2000000000n) },
    eth_maxPriorityFeePerGas: toHex(1000000000n), eth_getTransactionCount: '0x7',
  }
  vi.stubGlobal('fetch', vi.fn(async (target: string, init: RequestInit) => {
    expect(target).toBe(transportUrl)
    const { method, params, id } = JSON.parse(String(init.body))
    methods.push(method)
    calls[method] = params
    const error = (code: number) => Response.json({ id, jsonrpc: '2.0', error: { code, message: 'private error' } })
    let result = results[method]
    if (method === 'eth_call' && fault === 'revert') return error(3)
    if (method === 'eth_sendRawTransaction') {
      const raw = params[0]
      signed.push(raw)
      result = keccak256(raw)
      expect(db.pendingHash()).toBe(result)
      if (fault === 'timeout') throw new Error('private error')
      if (fault === 'rejected') return error(-32602)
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
  expect(status.chains[11155111]).toMatchObject({ enabled: true, relay, balanceOk: false })
  expect(status.chains[10]).toMatchObject({ enabled: false, relay: null, balanceOk: null })
  expect(JSON.stringify(status)).not.toContain(key)
  expect(methods).not.toContain('eth_call')
})

it('stops on revert, gas or fee limits and allows a corrected request', async () => {
  fault = 'revert'
  expect((await send()).error).toEqual({ code: -32012, message: 'Simulation failed' })
  expect(methods).not.toContain('eth_estimateGas')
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

it('only signs the validated call, using relay nonce, gas and fees, and redacts logs', async () => {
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
  expect(calls.eth_call).toEqual([{ ...tx, value: '0x0' }, 'latest'])
  expect(calls.eth_estimateGas).toEqual([calls.eth_call[0]])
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
  expect(signed.map(raw => parseTransaction(raw).nonce)).toEqual([7, 8])
  const original = keccak256(signed.find(raw => parseTransaction(raw).data === tx.data)!)
  expect(replies.find(r => r.error)?.error).toMatchObject({ code: -32020, data: { txHash: original } })
  instance = undefined
  expect((await send({}, 'Bearer synthetic-yaa')).error?.data?.txHash).toBe(original)
  expect(signed).toHaveLength(2)
})

it('enforces separate UTC caps for the whole chain and each authenticated client', async () => {
  env.DAILY_CAP_11155111 = '2'
  env.PER_CLIENT_DAILY_CAP = '1'
  expect((await send()).result).toBeTruthy()
  expect((await send({ data: data(bob) })).error?.code).toBe(-32022)
  expect((await send({ data: data(bob) }, 'Bearer synthetic-yaa')).result).toBeTruthy()
  expect((await send({ data: data(factory) })).error?.code).toBe(-32021)
  expect(signed).toHaveLength(2)
})

it('releases reservations only on a definite protocol rejection', async () => {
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
  fault = undefined
  expect((await send()).error).toEqual(first.error)
  expect((await send({ data: data(bob) })).error?.code).toBe(-32025)
  expect(signed).toHaveLength(1)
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
  fault = undefined
  results.eth_getTransactionByHash = { hash, from: relay, nonce: '0x8' }
  expect((await send({ data: data(bob) })).error?.code).toBe(-32025)
  results.eth_getTransactionByHash = { hash, from: relay, nonce: '0x7' }
  expect((await send()).error).toEqual({
    code: -32020, message: 'Owner already sponsored', data: { txHash: hash },
  })
  expect(calls.eth_getTransactionByHash).toEqual([hash])
  expect((await health()).chains[11155111].pending).toBe(0)
  expect((await send({ data: data(bob) })).result).toBeTruthy()
  expect(signed.map(raw => parseTransaction(raw).nonce)).toEqual([7, 8])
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
