import { DurableObject } from 'cloudflare:workers'
import type { Address } from 'viem'
import type { ChainId, Env } from './config'
import { Relay, type Submission } from './relay'

export { default } from './worker'

export class ChainRelay extends DurableObject<Env> {
  private relay = new Relay(this.ctx.storage, this.env, this.ctx.id.name)

  async attempt(client: string) {
    return this.relay.attempt(client)
  }

  occupied(owner: Address, authorization: string) {
    return this.relay.occupied(owner, authorization)
  }

  send(input: Submission) {
    return this.relay.send(input)
  }

  health(chainId: ChainId) {
    return this.relay.health(chainId)
  }
}
