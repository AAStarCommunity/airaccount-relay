import type { Hex } from 'viem'
import { getConfig, Rejection, type ChainId, type Config, type Env, type Failure } from './config'
import type { Create } from './policy'
import { broadcast, isKnown, prepare } from './upstream'

export type Submission = Create & { chainId: ChainId, client: string }
export type Outcome = { result: Hex } | { error: Failure }

type Storage = Pick<DurableObjectStorage, 'sql' | 'sync'>
const utcDay = (time = Date.now()) => new Date(time).toISOString().slice(0, 10)

export class Relay {
  private tail = Promise.resolve()
  private sql: SqlStorage

  constructor(private storage: Storage, private env: Env) {
    this.sql = storage.sql
    this.sql.exec(`CREATE TABLE IF NOT EXISTS sends (
      owner TEXT PRIMARY KEY, txHash TEXT NOT NULL, status TEXT NOT NULL,
      wallet TEXT NOT NULL, nonce INTEGER NOT NULL, client TEXT NOT NULL,
      day TEXT NOT NULL, created INTEGER NOT NULL, UNIQUE(wallet, nonce)
    )`)
    this.sql.exec('CREATE INDEX IF NOT EXISTS by_day ON sends(day, client)')
    this.sql.exec("CREATE INDEX IF NOT EXISTS pending ON sends(status) WHERE status='pending'")
  }

  pendingCount() {
    return this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sends WHERE status='pending'").one().n
  }

  // DO requests can interleave at network awaits. Keep the entire send in the queue.
  send(input: Submission): Promise<Outcome> {
    const outcome = this.tail.then(() => this.submit(input)).catch((error: unknown) => ({
      error: error instanceof Rejection ? error.toFailure() : { code: -32010, message: 'Relay unavailable' },
    }))
    this.tail = outcome.then(() => undefined)
    return outcome
  }

  private checkCaps(day: string, client: string, { dailyCap, clientCap }: Config) {
    // The indexed ledger is also the counter. Pending rows consume both quotas.
    const counts = this.sql.exec<{ total: number, personal: number }>(
      'SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE client = ?) AS personal FROM sends WHERE day = ?',
      client, day,
    ).one()
    if (BigInt(counts.total) >= dailyCap) throw new Rejection(-32021, 'Daily cap reached')
    if (BigInt(counts.personal) >= clientCap) throw new Rejection(-32022, 'Client daily cap reached')
  }

  private async submit({ chainId, client, owner, data }: Submission): Promise<Outcome> {
    if (this.env.PAUSED === 'true') throw new Rejection(-32004, 'Relay paused')
    const config = getConfig(this.env, chainId)
    const wallet = config.account.address
    const last = this.sql.exec<{ nonce: number, status: string, txHash: Hex }>(
      'SELECT nonce, status, txHash FROM sends WHERE wallet = ? ORDER BY nonce DESC LIMIT 1', wallet,
    ).toArray()[0]
    // Only the last nonce can be pending. Recover on positive evidence, never on a timeout.
    if (last?.status === 'pending' && await isKnown(config, last.txHash, last.nonce)) {
      this.sql.exec("UPDATE sends SET status='sent' WHERE wallet=? AND nonce=?", wallet, last.nonce)
      last.status = 'sent'
    }
    const existing = this.sql.exec<{ status: string, txHash: Hex }>(
      'SELECT status, txHash FROM sends WHERE owner = ?', owner,
    ).toArray()[0]
    if (existing) {
      if (existing.status === 'pending') throw new Rejection(-32024, 'Broadcast pending', existing.txHash)
      throw new Rejection(-32020, 'Owner already sponsored', existing.txHash)
    }

    // Do not create a nonce gap behind an ambiguous submission.
    if (last?.status === 'pending') throw new Rejection(-32025, 'Wallet nonce pending')
    const day = utcDay()
    this.checkCaps(day, client, config)
    const { raw, nonce, txHash } = await prepare(config, data, last ? last.nonce + 1 : 0)
    const now = Date.now()
    const sendDay = utcDay(now)
    if (sendDay !== day) this.checkCaps(sendDay, client, config)

    // One atomic insert reserves owner, nonce and both quotas before any broadcast.
    this.sql.exec(`INSERT INTO sends(owner, txHash, status, wallet, nonce, client, day, created)
      VALUES (?, ?, 'pending', ?, ?, ?, ?, ?)`, owner, txHash, wallet, nonce, client, sendDay, now)
    await this.storage.sync()

    const state = await broadcast(config.url, raw, txHash)
    try {
      if (state === 'sent') this.sql.exec("UPDATE sends SET status='sent' WHERE owner=?", owner)
      if (state === 'rejected') this.sql.exec('DELETE FROM sends WHERE owner=?', owner)
      await this.storage.sync()
    } catch {
      throw new Rejection(-32024, 'Broadcast pending', txHash)
    }
    if (state === 'pending') throw new Rejection(-32024, 'Broadcast pending', txHash)
    if (state === 'rejected') throw new Rejection(-32023, 'Broadcast rejected')
    return { result: txHash }
  }
}
