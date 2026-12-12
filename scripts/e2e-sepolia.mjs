// Live Sepolia check of a deployed relay, through the SDK path real callers use:
// a JSON-RPC deployer account whose transport is the relay.
//   RELAY_TOKEN=<one caller token> node scripts/e2e-sepolia.mjs
// Optional: RELAY_URL (default https://aa-relay.aastar.io), SEPOLIA_RPC.
// Spends one createAccount of relay gas. The owner is a throwaway key; it holds no funds.
import { AAStarAirAccountFactoryV7ABI, airAccountFactoryActions, buildCreateAccountHash, buildInitConfig, getCanonicalAddresses } from '@aastar/sdk/core'
import { createPublicClient, createWalletClient, http, parseEther, toHex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { sepolia } from 'viem/chains'

const RELAY_URL = (process.env.RELAY_URL ?? 'https://aa-relay.aastar.io').replace(/\/+$/, '')
const TOKEN = process.env.RELAY_TOKEN
if (!TOKEN) throw new Error('RELAY_TOKEN is required')
const rpc = `${RELAY_URL}/rpc/${sepolia.id}`
const headers = { Authorization: `Bearer ${TOKEN}` }
const factory = getCanonicalAddresses(sepolia.id).airAccountFactoryV7
const pub = createPublicClient({ chain: sepolia, transport: http(process.env.SEPOLIA_RPC ?? 'https://ethereum-sepolia-rpc.publicnode.com') })
const factoryRead = airAccountFactoryActions(factory)(pub)

// The relay's JSON-RPC error code, found anywhere in viem's cause chain.
function rpcCode(error) {
  for (let e = error; e; e = e.cause) if (typeof e.code === 'number' && e.code < -32000) return e.code
  return undefined
}

async function relayCall(method, params = []) {
  const res = await fetch(rpc, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
  return res.json()
}

// A real P-256 public key, as a device passkey would have.
const p256 = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign'])
const raw = new Uint8Array(await crypto.subtle.exportKey('raw', p256.publicKey))
const ownerP256X = toHex(raw.slice(1, 33))
const ownerP256Y = toHex(raw.slice(33, 65))

const owner = privateKeyToAccount(generatePrivateKey())
const config = buildInitConfig({ dailyLimit: parseEther('0.1'), approvedAlgIds: [0x02, 0x03] })
const salt = 0n

async function signedArgs(signer = owner) {
  const nonce = await factoryRead.createNonces({ owner: owner.address })
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 600)
  // The digest comes from the SDK (fixed in 0.46.0-rc.3, aastar-sdk#494); the factory's own view must agree.
  const hash = buildCreateAccountHash({ chainId: sepolia.id, factory, owner: owner.address, salt, ownerP256X, ownerP256Y, config, nonce, deadline })
  const onChain = await pub.readContract({ address: factory, abi: AAStarAirAccountFactoryV7ABI, functionName: 'hashCreateAccount', args: [owner.address, salt, config, ownerP256X, ownerP256Y, nonce, deadline] })
  if (hash !== onChain) throw new Error(`SDK create digest ${hash} != factory ${onChain}`)
  const ownerSig = await signer.signMessage({ message: { raw: hash } })
  return { owner: owner.address, salt, config, ownerP256X, ownerP256Y, nonce, deadline, ownerSig }
}

const [relayAddress] = (await relayCall('eth_accounts')).result
const wallet = createWalletClient({ account: relayAddress, chain: sepolia, transport: http(rpc, { fetchOptions: { headers } }) })
const send = args => airAccountFactoryActions(factory)(wallet).createAccount({ ...args, account: relayAddress })
const predicted = await factoryRead.getAddress({ owner: owner.address, salt, config, ownerP256X, ownerP256Y })
console.log(`relay ${relayAddress}, factory ${factory}, owner ${owner.address}, account ${predicted}`)

// 1. A forged ownerSig is refused before broadcast (simulation reverts, no gas spent).
const before = await pub.getTransactionCount({ address: relayAddress })
try {
  await send(await signedArgs(privateKeyToAccount(generatePrivateKey())))
  throw new Error('FAIL: forged signature was relayed')
} catch (error) {
  if (String(error.message).startsWith('FAIL')) throw error
  // -32012 is the relay's simulation refusal; anything else (network, rate limit, pause) is not proof.
  if (rpcCode(error) !== -32012) throw new Error(`FAIL: expected -32012 simulation refusal, got ${rpcCode(error)}: ${error.shortMessage ?? error.message}`)
  console.log('ok 1: forged signature refused by simulation before broadcast (-32012)')
}
if (await pub.getTransactionCount({ address: relayAddress }) !== before) throw new Error('FAIL: relay nonce moved on a refused request')

// 2. The genuine request deploys the account.
const txHash = await send(await signedArgs())
const receipt = await pub.waitForTransactionReceipt({ hash: txHash, timeout: 180_000 })
if (receipt.status !== 'success') throw new Error(`FAIL: deploy reverted ${txHash}`)
const code = await pub.getCode({ address: predicted })
if (!code || code === '0x') throw new Error('FAIL: no code at the predicted address')
console.log(`ok 2: deployed ${predicted} in ${txHash} (gas ${receipt.gasUsed})`)

// 3. The same owner is not sponsored twice.
const repeat = await (async () => { try { await send(await signedArgs()); return null } catch (e) { return e } })()
if (!repeat) throw new Error('FAIL: second deploy for the same owner was relayed')
if (rpcCode(repeat) !== -32020) throw new Error(`FAIL: expected -32020 Owner already sponsored, got ${rpcCode(repeat)}`)
console.log('ok 3: second request for the same owner refused with -32020')
console.log('e2e passed')
