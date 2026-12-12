# airaccount-relay

`aa-relay.aastar.io` 为 Passport、YAA 等服务端调用方支付 AirAccount 建号交易的 gas。用户通过 KMS 对 SDK 生成的 `CREATE_ACCOUNT` 摘要做 EIP-191 签名。AirAccount v0.22+ 工厂的 relay 模式允许第三方提交这份授权。中继只签外层交易，工厂负责验证用户签名、`createNonces[owner]` 和 `deadline`。

一个 Cloudflare Worker 服务两条链，每条链一个 SQLite Durable Object（DO）。默认仅开放 Sepolia（11155111）。SDK 0.45.0 中 OP 主网（10）的工厂地址仍是零地址，启用开关也无法代发。

## 调用方接入

在后端配置专属 token。通过 `GET /health` 确认目标链的 `relay` 地址，核对后写入后端配置。不要把 token 发到浏览器。

```ts
import { createWalletClient, http, type Address } from 'viem'
import { sepolia } from 'viem/chains'

function relayWallet(relayAddress: Address, token: string) {
  return createWalletClient({
    chain: sepolia,
    account: relayAddress, // JSON-RPC account，只提供中继地址
    transport: http(`https://aa-relay.aastar.io/rpc/${sepolia.id}`, {
      fetchOptions: { headers: { Authorization: `Bearer ${token}` } },
      batch: false,
      retryCount: 0,
    }),
  })
}

// 以下变量由现有后端提供。accountManager 使用调用方自己的读链 RPC。
const prepared = await accountManager.prepareCreateAccountWithPasskey(userId, params)
if (!prepared.alreadyDeployed) {
  // 由应用完成 WebAuthn 交互，把用户 assertion 组装为 KMS 的 signerCtx。
  const signerCtx = await completeCeremony(prepared)
  const deployerWallet = relayWallet(relayAddress, token)
  await accountManager.submitPreparedCreateAccount(prepared.createId, {
    deployerWallet, signerCtx,
  })
}
```

`completeCeremony` 代表应用自己的认证流程。分两次 HTTP 请求时，保留同一 AccountManager 的 prepared 状态并校验用户会话。SDK 0.45.0 的 `airAccountFactoryActions(...).createAccount` 使用 viem 2.58.13 的 JSON-RPC account。集成测试观察到它依次调用 `eth_chainId`、`eth_sendTransaction`。正常写入不需要向中继请求 gas 估算或 nonce。调用方的 AccountManager 通过自己的 provider 等收据。

### 接口与错误

- `POST /rpc/11155111` 和 `POST /rpc/10` 只接受带 id 的单条 JSON-RPC 2.0 请求，正文上限 64 KiB。所有方法均需 `Authorization: Bearer <token>`。鉴权失败为 HTTP 401，Origin 拒绝为 403。
- `eth_chainId` 返回十六进制链 ID，`eth_accounts` 返回含中继地址的数组。`eth_sendTransaction` 接受单个交易对象组成的数组，上游接受后立即返回 `result: txHash`。其他方法一律返回 `-32601`，包括 `eth_estimateGas`、`eth_sendRawTransaction` 和 `wallet_sendTransaction`。
- `GET /health` 公开返回 `paused` 和以链 ID 为键的 `chains`。每条链只返回 `enabled`、`relay`、`degraded`、`pending`。停用时地址和计数为 `null`。每个 DO 合并并缓存检查结果 30 秒，暂停开关每次读取。未终结交易超时、扣除预留后余额不足或检查失败时，已启用链显示 `degraded=true`。健康检查不触发广播或对账。

| JSON-RPC code | 含义和处理 |
| --- | --- |
| -32700 / -32600 / -32602 | JSON、请求结构或交易参数错误，检查 ABI 和白名单 |
| -32001 / -32004 | 链不可用或已暂停 |
| -32002 / -32003 | 凭据无效或 Origin 不允许 |
| -32010 / -32011 | 上游或中继不可用、链不匹配、余额不足 |
| -32012 / -32013 / -32014 | 模拟失败、gas 估算越界或费率、单笔总成本超限，本笔尚未广播 |
| -32020 | owner 已占用，仅原调用方可见 `error.data.txHash` |
| -32021 / -32022 | 链的 UTC 日次数或金额已满 / 调用方当日次数或每分钟请求已满 |
| -32023 | 上游明确拒绝，本次预留已释放 |
| -32024 | 广播结果不明，保留 `error.data.txHash`，用独立 RPC 核对 |
| -32025 | 同一钱包有未确定的 nonce，暂停后续发送 |

若请求超时或出现内部错误，不要直接换 owner 重试。先核对原交易和日志。成功广播、交易上链和建号成功是三个独立状态。

## 当前限制（2026-12-12）

- **SDK 0.45.0 的 KMS 两阶段建号在 Sepolia 上签不出有效签名**：它本地算的 configHash 只编了 8 个字段，工厂 0.31.0/0.33.0 是 10 个（aastar-sdk#494，main 已修，待发版）。发版前，调用方请从工厂的 `hashCreateAccount` view 读摘要再签（`scripts/e2e-sepolia.mjs` 就是这么做的）。
- **SDK 发版后要同步升级本中继**：新版本把 Sepolia canonical 工厂换成 v0.33.0（`0x2A5c…`）。中继只放行它所依赖 SDK 版本登记的工厂，调用方和中继的 SDK 版本必须一致。
- **只适合小余额热钱包**：对账依赖单一上游 RPC 的回答。RPC 出错或被控制时，nonce 可能需要人工处理，预算也可能被绕过。OP 主网启用前还要完成第二轮评审余下的加固。

## 防护与边界

1. **鉴权与来源**。对 token 取 SHA-256 后使用运行时的常量时间比较，遍历配置中的调用方。无 Origin 的后端可以调用。有 Origin 时只允许 HTTPS 的 `aastar.io`、其子域和显式配置的本机开发源。脚本能省略或伪造 Origin，服务端凭据仍必需。token 泄露者可以用大量不同的有效 owner 消耗额度。
2. **限流与签名边界**。鉴权成功后，按链和调用方在 DO 的 SQLite 中累计每个自然分钟的请求，包含读方法、来源或参数错误和模拟失败。计数独立于钱包队列。Worker 先校验白名单和模拟，合格请求才排队。DO 按自身名称绑定链，重新鉴权、解码、核对 owner，在签名前再次模拟。
3. **交易白名单**。只接受中继作为 from、SDK `getCanonicalAddresses(chainId).airAccountFactoryV7` 作为 to、value 为零或省略。若带 chainId，数字或十进制、十六进制字符串必须与路径相符。用 SDK ABI 解码并重编码，只允许规范的 `createAccount`，第 1 个参数为 owner，第 8 个参数 ownerSig 必须非空。保留 calldata 中的工厂 nonce，忽略外层自带的 nonce、gas、费用和扩展字段。
4. **模拟与费用**。核对上游链 ID，取两倍最新 base fee 加建议优先费作为 maxFeePerGas。带费率估算 gas，用最终 from、to、data、value、gas 和两项费率做 `eth_call`。预留 `gas × maxFeePerGas`。OP 还用 viem OP Stack 的 GasPriceOracle 对未签名交易调用 `getL1Fee`，按 gas 上限调用 `getOperatorFee`。估算失败、超过单笔总成本或日预算都拒绝。费率和模拟依赖可信 RPC。状态变化、授权过期或估算偏低可能导致回滚，OP 附加费也可能高于估算。
5. **资金与去重**。同一钱包只供中继使用。发送前要求 latest 余额减去钱包所有跨日未结预留，仍能覆盖最低余额加本笔预留。按发送日（UTC）累计全链 wei 成本、全链和调用方次数，随 owner、钱包 nonce、哈希、签名原文一起写入 SQLite，等待持久化后才广播。费用以十进制文本保存，用 bigint 求和。成功或回滚收据均按 `gasUsed × effectiveGasPrice` 结算，OP 加收据 l1Fee 和 operator fee（缺后者时按收据区块和实际用气查询预言机）。结算归原发送日。每链 owner 永久去重，回滚也占用，其他调用方统一收到无哈希的 -32020。
6. **对账与恢复**。初始状态为 pending，节点返回预期哈希后为 sent，两者均计入健康检查的 pending。首次广播仅在有效 JSON-RPC 错误明确拒绝交易时释放预留。超时、畸形错误、nonce too low 和哈希不符都保留。每次有效发送进入串行队列后，按钱包和 nonce 顺序查全部未结收据。成功记 mined，回滚记 failed。无收据且 latest nonce 已越过时记 failed 并报警，解除余额预留，当日预算保守沿用原预留。其余按原字节重播，绝不加价重签。若重播未获预期哈希，须查到哈希、发送方和 nonce 全匹配的交易才能继续，否则阻止该钱包签发新 nonce。下一笔取链上 pending nonce 与本地最高已占用 nonce 加一的较大值。
7. **运维**。对账由有效发送驱动，空闲时快照可能仍显示已上链交易。长期未结时检查独立节点、钱包 nonce 和工厂状态。旧版记录缺少原文，升级后保留并按 gas 和费率上限暂计费用，可查收据和交易，无法重播缺失的原文。不要删除 DO 或清空历史。限制 DO 数据访问，签名原文可被重播。日志仅含调用方、链、owner、动作、结果和哈希等排障字段，禁止记录请求体、认证头、私钥、原始交易和签名。按链小额充值，监控拒绝率与降级，定期轮换凭据。

## 配置

单个 `wrangler.jsonc` 配置自定义域名 `aa-relay.aastar.io`、`RELAYS` 绑定和 `v1` SQLite migration。下表中 `*` 为十进制链 ID。金额和次数写成字符串，按链的默认值依次为 Sepolia / OP。以下是初始限制，投产前按预算调整。

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| ENABLED_CHAINS | 11155111 | 逗号分隔。未列出、缺密钥、工厂为零或配置无效都会停用该链 |
| RPC_URL_* | https://ethereum-sepolia-rpc.publicnode.com / https://mainnet.optimism.io | HTTPS 上游，留空使用 SDK 公共 RPC。包含凭据的 URL 应作为同名 secret，并移除对应明文 var |
| DAILY_CAP_* | 100 / 10 | 每链每天的全局额度 |
| PER_CLIENT_DAILY_CAP | 50 | 每个调用方在每条链每日的额度 |
| RATE_PER_MINUTE | 20 | 每链每调用方每个自然分钟的请求上限 |
| STUCK_AFTER_SECONDS | 600 | 最老未终结记录达到此秒数时健康检查降级 |
| DAILY_BUDGET_WEI_* | 20000000000000000 / 2000000000000000 | 每链 UTC 日预算，0.02 / 0.002 ETH |
| MAX_TX_COST_WEI_* | 10000000000000000 / 300000000000000 | 单笔总预留上限，0.01 / 0.0003 ETH |
| MAX_GAS | 8000000 | 单笔 gas 上限（Sepolia 工厂 0.31.0 实测一次 createAccount 约 700 万 gas） |
| MAX_FEE_GWEI_* | 30 / 0.1 | 单位 gwei，最多 9 位小数 |
| MIN_BALANCE_WEI_* | 10000000000000000 / 1000000000000000 | 扣除全部预留后的最低余额，0.01 / 0.001 ETH |
| PAUSED | false | 仅字符串 `"false"` 开放发送。`"true"`、缺失和其他值均暂停，保留读方法和健康检查 |
| ALLOWED_DEV_ORIGINS | 空 | 逗号分隔的完整本地 origin，如 `http://localhost:3000`。只允许 localhost、127.0.0.1 或 [::1] |

Secret 名见 `.dev.vars.example`。每个 `DEPLOYER_KEY_*` 为独立钱包的 0x 前缀 32 字节私钥。`RELAY_CLIENT_TOKENS` 格式为 `passport:<随机令牌>,yaa:<另一随机令牌>`，名称限字母、数字、下划线、点和连字符。令牌使用独立高熵随机值，不含空白、冒号或逗号。同名轮换共用额度。示例中的占位符不能用于部署。

## 离线自检

建议 Node.js 24 和 pnpm。测试直接调用处理函数，使用 Node 内存 SQLite、公开测试向量和 mock fetch，无需端口、真实密钥或链上节点。

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
mkdir -p .wrangler
pnpm wrangler deploy --dry-run --outdir "$(mktemp -d .wrangler/dry-run.XXXXXXXX)"
```

## 部署步骤

以下操作会修改 Cloudflare 线上资源，仅供正式运维时执行。

1. 确认 Cloudflare 账号可管理 aastar.io 和 Durable Objects。复核 SDK 锁定版本、链上工厂、RPC、限额及专用钱包地址。首次上线先将 `PAUSED` 设为 `"true"`。
2. 通过 Wrangler 的交互提示写入 secrets。首次创建 Worker 时按提示确认，避免把密钥放在命令行中。部署单个 Worker 并检查健康状态。

   ```sh
   pnpm wrangler secret put DEPLOYER_KEY_11155111
   pnpm wrangler secret put RELAY_CLIENT_TOKENS
   pnpm wrangler deploy
   curl -fsS https://aa-relay.aastar.io/health
   ```

3. 核对 `chains["11155111"]` 的中继地址，确认钱包已充值、`enabled=true`、`degraded=false`、`pending=0`。核对调用方凭据和监控，再将 `PAUSED` 改回 `"false"`、重新部署并复查。暂停不会撤销已签发的交易。
4. **启用 OP 主网前**，先等待 SDK 发布已核实的非零 OP 工厂地址，升级依赖并更新当前零地址测试，核实 ABI 和 relay 模式后重新跑自检。准备独立 OP 钱包并充值，通过 `pnpm wrangler secret put DEPLOYER_KEY_10` 配置。确认 OP RPC、余额阈值、额外费用预算、日额度和费率限制，将 `ENABLED_CHAINS` 改为 `"11155111,10"`。部署后复核 `/health`，调用方切换到 viem 的 `optimism` 链、对应中继地址和 `/rpc/10`。
