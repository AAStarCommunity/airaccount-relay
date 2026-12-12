import { getCanonicalAddresses, getRpcUrl } from '@aastar/sdk/core'
import { isAddress, parseGwei, zeroAddress, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { ChainRelay } from './index'

export const chains = [11155111, 10] as const
export type ChainId = typeof chains[number]
type ChainSetting = 'DEPLOYER_KEY' | 'RPC_URL' | 'DAILY_CAP' | 'MIN_BALANCE_WEI' | 'MAX_FEE_GWEI'
  | 'DAILY_BUDGET_WEI' | 'MAX_TX_COST_WEI'
export type Env = Partial<Record<`${ChainSetting}_${ChainId}`, string>> & {
  RELAYS: DurableObjectNamespace<ChainRelay>
  ENABLED_CHAINS?: string
  RELAY_CLIENT_TOKENS?: string
  ALLOWED_DEV_ORIGINS?: string
  PAUSED?: string
  PER_CLIENT_DAILY_CAP?: string
  MAX_GAS?: string
  RATE_PER_MINUTE?: string
  STUCK_AFTER_SECONDS?: string
}

export type Failure = { code: number, message: string, data?: { txHash: Hex } }
export class Rejection extends Error {
  constructor(readonly code: number, message: string, readonly hash?: Hex) {
    super(message)
  }
  toFailure(): Failure {
    return { code: this.code, message: this.message, ...(this.hash && { data: { txHash: this.hash } }) }
  }
}

export function list(value?: string) {
  return (value ?? '').split(',').map(s => s.trim()).filter(Boolean)
}

export function paused(env: Env) {
  return env.PAUSED !== 'false'
}

export function integer(value?: string) {
  if (!value || !/^\d+$/.test(value)) throw new Error()
  return BigInt(value)
}

export function getConfig(env: Env, id: ChainId) {
  if (!list(env.ENABLED_CHAINS ?? '11155111').includes(String(id)))
    throw new Rejection(-32001, 'Chain disabled: not enabled')
  const factory = getCanonicalAddresses(id)?.airAccountFactoryV7
  if (!factory || !isAddress(factory, { strict: false }) || factory === zeroAddress)
    throw new Rejection(-32001, 'Chain disabled: factory unavailable')
  const key = env[`DEPLOYER_KEY_${id}`]
  if (!key) throw new Rejection(-32001, 'Chain disabled: relay key missing')
  try {
    if (!/^0x[0-9a-f]{64}$/i.test(key)) throw new Error()
    const account = privateKeyToAccount(key as Hex)
    const url = env[`RPC_URL_${id}`] || getRpcUrl(id === 10 ? 'optimism' : 'sepolia')
    const fee = env[`MAX_FEE_GWEI_${id}`]
    if (new URL(url).protocol !== 'https:' || !fee || !/^\d+(\.\d{1,9})?$/.test(fee)) throw new Error()
    return {
      id, account, url, factory,
      maxFee: parseGwei(fee),
      maxGas: integer(env.MAX_GAS ?? '2000000'),
      dailyBudget: integer(env[`DAILY_BUDGET_WEI_${id}`] ?? (id === 10 ? '2000000000000000' : '20000000000000000')),
      maxCost: integer(env[`MAX_TX_COST_WEI_${id}`] ?? (id === 10 ? '300000000000000' : '10000000000000000')),
      stuckAfter: integer(env.STUCK_AFTER_SECONDS ?? '600'),
      minBalance: integer(env[`MIN_BALANCE_WEI_${id}`]),
      dailyCap: integer(env[`DAILY_CAP_${id}`]),
      clientCap: integer(env.PER_CLIENT_DAILY_CAP),
    }
  } catch {
    throw new Rejection(-32001, 'Chain disabled: invalid configuration')
  }
}

export type Config = ReturnType<typeof getConfig>
