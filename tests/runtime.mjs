// Node 24 adapters for the two Cloudflare APIs used by the handlers.
import { timingSafeEqual } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

export function webCrypto() {
  return { subtle: {
    digest: crypto.subtle.digest.bind(crypto.subtle),
    timingSafeEqual: (a, b) => timingSafeEqual(new Uint8Array(a), new Uint8Array(b)),
  } }
}

export function sqlite() {
  const db = new DatabaseSync(':memory:')
  const sql = {
    exec(query, ...params) {
      const rows = db.prepare(query).all(...params)
      return { one: () => rows[0], toArray: () => rows }
    },
  }
  return {
    close: () => db.close(),
    pendingHash: () => db.prepare("SELECT txHash FROM sends WHERE status='pending'").get()?.txHash,
    storage: { sql, sync: async () => {} },
  }
}
