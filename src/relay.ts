import { keccak256, type Address, type Hex } from 'viem'
import { getConfig, integer, paused, Rejection, type ChainId, type Config, type Env, type Failure } from './config'
import { authenticate, validate } from './policy'
import { balance, broadcast, checkChain, isKnown, nonceAt, prepare, receipt } from './upstream'

export type Submission = {
  chainId: ChainId, authorization: string, owner: Address, params: unknown
}
export type Outcome = { result: Hex } | { error: Failure }

type Storage = Pick<DurableObjectStorage, 'sql' | 'sync'>
type OpenSend = { wallet: string, nonce: number, txHash: Hex, raw: Hex | null, status: 'pending' | 'sent' }
const utcDay = (time: number) => new Date(time).toISOString().slice(0, 10)

export class Relay {
  private tail = Promise.resolve()
  private sql: SqlStorage
  private snapshot?: { until: number, value: Promise<{ degraded: boolean, pending: number }> }

  constructor(private storage: Storage, private env: Env, private name: string | undefined) {
    this.sql = storage.sql
    this.sql.exec(`CREATE TABLE IF NOT EXISTS sends (
      owner TEXT PRIMARY KEY, txHash TEXT NOT NULL, status TEXT NOT NULL,
      wallet TEXT NOT NULL, nonce INTEGER NOT NULL, client TEXT NOT NULL,
      day TEXT NOT NULL, created INTEGER NOT NULL, raw TEXT, cost TEXT, UNIQUE(wallet, nonce)
    )`)
    // Existing rows have no recoverable signed bytes. Keep their nonce and owner reservations.
    const columns = this.sql.exec<{ name: string }>('PRAGMA table_info(sends)').toArray()
    for (const column of ['raw', 'cost']) {
      if (!columns.some(c => c.name === column)) this.sql.exec(`ALTER TABLE sends ADD COLUMN ${column} TEXT`)
    }
    this.sql.exec('CREATE INDEX IF NOT EXISTS by_day ON sends(day, client)')
    this.sql.exec("CREATE INDEX IF NOT EXISTS unfinished ON sends(status) WHERE status IN ('pending','sent')")
    this.sql.exec('CREATE TABLE IF NOT EXISTS attempts (client TEXT PRIMARY KEY, minute INTEGER, count INTEGER)')
  }

  // Synchronous SQLite statements never wait for the wallet queue.
  attempt(client: string) {
    const limit = integer(this.env.RATE_PER_MINUTE ?? '20')
    const row = this.sql.exec<{ count: number }>(`INSERT INTO attempts VALUES (?, ?, 1)
      ON CONFLICT(client) DO UPDATE SET minute=excluded.minute,
        count=CASE WHEN minute=excluded.minute THEN count+1 ELSE 1 END RETURNING count`,
      client, Math.floor(Date.now() / 60000)).one()
    return BigInt(row.count) <= limit
  }

  private open() {
    return this.sql.exec<OpenSend>(`SELECT wallet, nonce, txHash, raw, status FROM sends
      WHERE status IN ('pending','sent') ORDER BY wallet, nonce`).toArray()
  }

  private reserved(config: Config) {
    return this.sql.exec<{ cost: string | null }>(
      "SELECT cost FROM sends WHERE wallet=? AND status IN ('pending','sent')", config.account.address,
    ).toArray().reduce((sum, row) => sum + this.charge(row.cost, config), 0n)
  }

  // Wei must never pass through SQLite's signed 64-bit SUM or a JS float.
  private charge(cost: string | null, config: Config) {
    return cost === null ? config.maxGas * config.maxFee : BigInt(cost)
  }

  health(chainId: ChainId) {
    if (String(chainId) !== this.name) throw new Error()
    const now = Date.now()
    if (!this.snapshot || this.snapshot.until <= now)
      this.snapshot = { until: now + 30000, value: this.inspect(getConfig(this.env, chainId), now) }
    return this.snapshot.value
  }

  private async inspect(config: Config, now: number) {
    const { pending, oldest } = this.sql.exec<{ pending: number, oldest: number | null }>(
      "SELECT COUNT(*) AS pending, MIN(created) AS oldest FROM sends WHERE status IN ('pending','sent')",
    ).one()
    try {
      await checkChain(config)
      const funds = await balance(config)
      const stuck = oldest !== null && BigInt(now - oldest) >= config.stuckAfter * 1000n
      return { pending, degraded: stuck || funds < config.minBalance + this.reserved(config) }
    } catch {
      return { pending, degraded: true }
    }
  }

  async occupied(owner: Address, authorization: string) {
    const client = await authenticate(new Headers({ authorization }), this.env)
    return this.lookup(owner, client)
  }

  private lookup(owner: Address, client: string): Failure | undefined {
    const row = this.sql.exec<{ status: string, txHash: Hex, client: string }>(
      'SELECT status, txHash, client FROM sends WHERE owner=?', owner,
    ).toArray()[0]
    if (!row) return
    if (row.client !== client) return { code: -32020, message: 'Owner already sponsored' }
    return row.status === 'pending'
      ? new Rejection(-32024, 'Broadcast pending', row.txHash).toFailure()
      : new Rejection(-32020, 'Owner already sponsored', row.txHash).toFailure()
  }

  send(input: Submission): Promise<Outcome> {
    const outcome = this.tail.then(() => this.submit(input)).catch((error: unknown) => ({
      error: error instanceof Rejection ? error.toFailure() : { code: -32010, message: 'Relay unavailable' },
    }))
    this.tail = outcome.then(() => undefined)
    return outcome
  }

  private checkCaps(day: string, client: string, config: Config, cost: bigint) {
    const rows = this.sql.exec<{ client: string, cost: string | null }>(
      'SELECT client, cost FROM sends WHERE day=?', day,
    ).toArray()
    if (BigInt(rows.length) >= config.dailyCap) throw new Rejection(-32021, 'Daily cap reached')
    if (BigInt(rows.filter(row => row.client === client).length) >= config.clientCap)
      throw new Rejection(-32022, 'Client daily cap reached')
    if (rows.reduce((sum, row) => sum + this.charge(row.cost, config), cost) > config.dailyBudget)
      throw new Rejection(-32021, 'Daily budget reached')
  }

  private async reconcile(config: Config) {
    const latest = new Map<string, number>()
    const blocked = new Set<string>()
    for (const { wallet, nonce, txHash, raw, status } of this.open()) {
      const mined = await receipt(config, txHash)
      if (mined) {
        this.sql.exec('UPDATE sends SET status=?, cost=? WHERE wallet=? AND nonce=?', mined.status, String(mined.cost), wallet, nonce)
        continue
      }
      if (!latest.has(wallet)) latest.set(wallet, await nonceAt(config.url, wallet, 'latest'))
      if (latest.get(wallet)! > nonce) {
        // The nonce was consumed but the cost is unknown. Retain the daily charge.
        this.sql.exec("UPDATE sends SET status='failed' WHERE wallet=? AND nonce=?", wallet, nonce)
        console.error(JSON.stringify({ action: 'nonce consumed without receipt', chainId: config.id, wallet, nonce, txHash }))
        continue
      }
      if (blocked.has(wallet)) continue
      // A rejected retry cannot disprove an earlier broadcast. Never release on replay.
      const sent = raw && keccak256(raw) === txHash && await broadcast(config.url, raw, txHash) === 'sent'
      if (sent || await isKnown(config.url, txHash, wallet, nonce)) {
        if (status === 'pending') this.sql.exec("UPDATE sends SET status='sent' WHERE wallet=? AND nonce=?", wallet, nonce)
      } else {
        blocked.add(wallet)
      }
    }
    return blocked.has(config.account.address)
  }

  private async submit({ chainId, authorization, owner, params }: Submission): Promise<Outcome> {
    if (paused(this.env)) throw new Rejection(-32004, 'Relay paused')
    if (String(chainId) !== this.name) throw new Rejection(-32001, 'Wrong relay chain')
    const client = await authenticate(new Headers({ authorization }), this.env)
    const config = getConfig(this.env, chainId)
    const create = validate(params, config)
    if (create.owner !== owner) throw new Rejection(-32602, 'Owner mismatch')
    const wallet = config.account.address
    await checkChain(config)
    const blocked = await this.reconcile(config)
    const existing = this.lookup(owner, client)
    if (existing) return { error: existing }
    if (blocked) throw new Rejection(-32025, 'Wallet nonce pending')

    const last = this.sql.exec<{ nonce: number | null }>(
      'SELECT MAX(nonce) AS nonce FROM sends WHERE wallet=?', wallet,
    ).one()
    const { tx, cost } = await prepare(config, create.data, (last.nonce ?? -1) + 1)
    if (await balance(config) < config.minBalance + this.reserved(config) + cost)
      throw new Rejection(-32011, 'Insufficient relay funds')
    const checkedDay = utcDay(Date.now())
    this.checkCaps(checkedDay, client, config, cost)
    const raw = await config.account.signTransaction(tx)
    const txHash = keccak256(raw)
    const now = Date.now()
    const day = utcDay(now)
    if (day !== checkedDay) this.checkCaps(day, client, config, cost)
    this.sql.exec(`INSERT INTO sends(owner, txHash, status, wallet, nonce, client, day, created, raw, cost)
      VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)`, owner, txHash, wallet, tx.nonce, client, day, now, raw, String(cost))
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
