// Node 24 adapters for the two Cloudflare APIs used by the handlers.
import { readFileSync } from 'node:fs'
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
    rows: () => db.prepare('SELECT * FROM sends ORDER BY nonce').all(),
    storage: { sql, sync: async () => {} },
  }
}

export function deployment() {
  const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8')
  return { vars: JSON.parse(read('wrangler.jsonc')).vars, readme: read('README.md') }
}
