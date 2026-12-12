# airaccount-relay

`relay.aastar.io` 为 Passport、YAA 等服务端调用方支付 AirAccount 建号交易的 gas。用户通过 KMS 对 SDK 生成的 `CREATE_ACCOUNT` 摘要做 EIP-191 签名。AirAccount v0.22+ 工厂的 relay 模式允许第三方提交这份授权。中继只签外层交易，工厂负责验证用户签名、`createNonces[owner]` 和 `deadline`。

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
    transport: http(`https://relay.aastar.io/rpc/${sepolia.id}`, {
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
- `GET /health` 公开返回 `paused` 和以链 ID 为键的 `chains`。每条链包含 `enabled`、`relay`、`balanceOk`、`pending` 和 `reason`。停用或无法检查的字段为 `null`。余额达到最低值时 `balanceOk=true`。健康检查不会触发广播或清理 pending。

| JSON-RPC code | 含义和处理 |
| --- | --- |
| -32700 / -32600 / -32602 | JSON、请求结构或交易参数错误，检查 ABI 和白名单 |
| -32001 / -32004 | 链不可用或已暂停 |
| -32002 / -32003 | 凭据无效或 Origin 不允许 |
| -32010 / -32011 | 上游或中继不可用、链不匹配、余额不足 |
| -32012 / -32013 / -32014 | 模拟失败、gas 估算越界或费率超限，尚未广播 |
| -32020 | owner 已代发，使用 `error.data.txHash` 查原交易 |
| -32021 / -32022 | 达到链或调用方的 UTC 日额度 |
| -32023 | 上游明确拒绝，本次预留已释放 |
| -32024 | 广播结果不明，保留 `error.data.txHash`，用独立 RPC 核对 |
| -32025 | 同一钱包有未确定的 nonce，暂停后续发送 |

若请求超时或出现内部错误，不要直接换 owner 重试。先核对原交易和日志。成功广播、交易上链和建号成功是三个独立状态。

## 防护与边界

1. **鉴权与来源**。对 token 取 SHA-256 后使用运行时的常量时间比较，遍历配置中的调用方。无 Origin 的后端可以调用。有 Origin 时只允许 HTTPS 的 `aastar.io`、其子域和显式配置的本机开发源。脚本能省略或伪造 Origin，服务端凭据仍必需。token 泄露者可以用大量不同的有效 owner 消耗额度。
2. **交易白名单**。只接受中继作为 from、SDK `getCanonicalAddresses(chainId).airAccountFactoryV7` 作为 to、value 为零或省略。用 `@aastar/sdk/core` 的 `AAStarAirAccountFactoryV7ABI` 解码并重编码校验，只允许规范的 `createAccount`，第 1 个参数为 owner，第 8 个参数 ownerSig 必须非空。外层交易字段重新构造，忽略来方 nonce、gas、费用和其他扩展字段。calldata 中的工厂 nonce 保持原样。
3. **模拟和费用**。先核对上游链 ID 和 pending 余额，再以中继为 from 做 `eth_call`，成功才调用 `eth_estimateGas`。直接使用估算 gas，EIP-1559 费率上限取两倍最新 base fee 加上游建议的优先费。超限或余额无法覆盖 `gas × maxFeePerGas` 即拒绝。模拟依赖可信 RPC 和工厂实现。抢跑、上链前状态变化、过期或估算偏低仍可能产生失败交易和手续费。OP 的 L1 数据费等额外费用未包含在此乘积中。
4. **并发与额度**。每条链的 DO 将整个发送流程串行化，包括网络等待。中继 nonce 取上游 pending nonce 与本地该钱包最高预留 nonce 加一的较大值。专用钱包不能被其他程序同时使用。SQLite 以 owner 为主键，钱包与 nonce 有联合唯一约束。按 UTC 日期和调用方索引统计所有 sent 和 pending 记录，两个额度随同一行原子预留。日额度跨日重置，owner 永久保留，交易最终回滚也不会自动重新赞助。
5. **广播不确定性**。本地签名后计算交易哈希，先写入 pending 并等待持久化，再单次请求 `eth_sendRawTransaction`。哈希匹配才记 sent。只有明确的 JSON-RPC 协议拒绝才释放预留。超时、断连、已经存在、nonce 冲突或哈希不符都保留 pending。下一次有效发送请求会查询该钱包最后一条 pending 的交易，哈希、发送地址和 nonce 全匹配才继续。查不到时锁住该钱包，不按时间自动清除，也不自动补发。持久化后、发送前崩溃也可能留下这种记录。
6. **运维**。每次 RPC 接受或拒绝输出一行 JSON，含 client、chainId、owner、action、reason、txHash，未知字段为 null。禁止记录请求体、认证头、私钥、原始交易或完整签名。监控 pending、余额和拒绝率。出现长期 pending、交易被丢弃或 nonce 缺口时，先暂停，用独立节点查哈希、钱包 nonce 和工厂状态，人工核对后处置。没有公开解锁接口。不要删除 DO 或清空历史来恢复服务。
7. **剩余暴露面**。日额度只限制代发次数。公开健康检查和被拒请求仍可消耗计算与上游配额，建议在边缘另配限流。中继持有热钱包私钥，运行环境或运维账号失陷会绕过应用层限制。按链分开、小额充值、及时轮换凭据。

## 配置

单个 `wrangler.jsonc` 配置自定义域名 `relay.aastar.io`、`RELAYS` 绑定和 `v1` SQLite migration。下表中 `*` 为十进制链 ID。金额和次数写成字符串，按链的默认值依次为 Sepolia / OP。以下是初始限制，投产前按预算调整。

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| ENABLED_CHAINS | 11155111 | 逗号分隔。未列出、缺密钥、工厂为零或配置无效都会停用该链 |
| RPC_URL_* | https://rpc.sepolia.org / https://mainnet.optimism.io | HTTPS 上游，留空使用 SDK 公共 RPC。包含凭据的 URL 应作为同名 secret，并移除对应明文 var |
| DAILY_CAP_* | 100 / 10 | 每链每天的全局额度 |
| PER_CLIENT_DAILY_CAP | 50 | 每个调用方在每条链每日的额度 |
| MAX_GAS | 2000000 | 单笔 gas 上限 |
| MAX_FEE_GWEI_* | 30 / 0.1 | 单位 gwei，最多 9 位小数 |
| MIN_BALANCE_WEI_* | 100000000000000000 / 1000000000000000 | 发前最低余额，单位 wei |
| PAUSED | false | 设为字符串 `"true"` 拒绝所有新发送，读方法和健康检查保留 |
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
   curl -fsS https://relay.aastar.io/health
   ```

3. 核对 `chains["11155111"]` 的中继地址，确认钱包已充值、`enabled=true`、`balanceOk=true`、`pending=0`。核对调用方凭据和监控，再将 `PAUSED` 改回 `"false"`、重新部署并复查。暂停不会撤销已签发的交易。
4. **启用 OP 主网前**，先等待 SDK 发布已核实的非零 OP 工厂地址，升级依赖并更新当前零地址测试，核实 ABI 和 relay 模式后重新跑自检。准备独立 OP 钱包并充值，通过 `pnpm wrangler secret put DEPLOYER_KEY_10` 配置。确认 OP RPC、余额阈值、额外费用预算、日额度和费率限制，将 `ENABLED_CHAINS` 改为 `"11155111,10"`。部署后复核 `/health`，调用方切换到 viem 的 `optimism` 链、对应中继地址和 `/rpc/10`。
