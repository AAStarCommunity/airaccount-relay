import { DurableObject } from 'cloudflare:workers'
import { type Env } from './config'
import { Relay, type Submission } from './relay'

export { default } from './worker'

export class ChainRelay extends DurableObject<Env> {
  private relay = new Relay(this.ctx.storage, this.env)

  send(input: Submission) {
    return this.relay.send(input)
  }

  async pendingCount() {
    return this.relay.pendingCount()
  }
}
