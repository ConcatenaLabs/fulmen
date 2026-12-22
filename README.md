# Fulmen

Fulmen is a desktop wallet for **SeqLN**, a Lightning node for Sequentia and Bitcoin
(a fork of [Core Lightning](https://github.com/ElementsProject/lightning)). It is a
lean Electron app (Linux and Windows) that ships with a bundled SeqLN node: you
install one thing, point it at a Sequentia node's RPC, and get Lightning on
Sequentia with no manual node setup. It is non-custodial: the Lightning node runs
on your machine and its keys never leave it.

What it surfaces is what makes SeqLN different from Lightning on Bitcoin:

- **Asset channels**: every channel carries one issued asset, and the UI shows
  which one.
- **Payments in an asset**: a SeqLN invoice names the asset it is paid in
  (its `a` field). Fulmen pays an invoice in the asset it names, over channels
  in that asset only, and asks you to choose the asset of an invoice that names
  none. Receive asks which asset the invoice is paid in; no asset is assumed.
- **Per-asset balances**: on-chain and in-channel funds, grouped by asset.
- **Dual-chain**: Fulmen can run a second SeqLN node on Bitcoin testnet4 next to
  the Sequentia one. With both running you are set up for asset-to-BTC Lightning
  swaps, though the swap flow itself has no Fulmen UI (see "What to expect").

> **Testnet software.** Everything here runs on the Sequentia public testnet and
> Bitcoin testnet4. There is no mainnet. Do not use it with anything of value.

## Where this fits in the Sequentia ecosystem

Sequentia is a Bitcoin sidechain for asset tokenization and disintermediated
exchanges, built as a fork of Blockstream Elements. Protocol documentation
lives in the node repo:
[Sequentia `doc/sequentia/`](https://github.com/ConcatenaLabs/Sequentia/tree/HEAD/doc/sequentia).

| Repo | One-liner |
|---|---|
| [`Sequentia`](https://github.com/ConcatenaLabs/Sequentia) | The Sequentia node (`sequentiad`, a fork of Elements): consensus, anchoring, proof of stake, open fee market, plus the canonical protocol documentation in `doc/sequentia/`. |
| [`seqln`](https://github.com/ConcatenaLabs/seqln) | SeqLN: a Core Lightning fork that runs on Sequentia and Bitcoin from the same binary: asset channels, any-asset payments, pure-Lightning swaps. |
| [`fulmen`](https://github.com/ConcatenaLabs/fulmen) | Fulmen: desktop (Electron) wallet for SeqLN with a bundled Lightning node. |
| [`seqdex`](https://github.com/ConcatenaLabs/seqdex) | SeqDEX: non-custodial atomic-swap DEX with an on-chain covenant order book (SeqOB) served over a relay, same-chain swaps, and cross-chain BTC↔asset swaps made safe by Bitcoin anchoring. |

Live testnet services (explorer, web wallet, faucet, downloads) are at
https://sequentiatestnet.com/.

## What to expect

Fulmen is a preview, and the honest picture is this:

- Implemented and working: bundled-node management on Linux (spawn, supervise,
  clean shutdown), onboarding wizard, per-asset balances, a deposit address and
  on-chain sends in an asset, channel list, open and close in an asset, BOLT11
  pay (reviewed first, held payments followed until they settle), invoices that
  name their asset, node logs, wallet backup surface, external-node mode (unix
  socket or clnrest), and the optional second node on Bitcoin testnet4.
- The Linux bundled-node path has been exercised end-to-end headless (the node
  manager has a scriptable smoke mode, see Contributing). The GUI has had only
  limited interactive testing; treat it as a preview.
- The Windows path (WSL2 distro import plus clnrest transport) is implemented
  end-to-end but has not been exercised on real Windows hardware. Treat it as
  experimental.
- Pure-Lightning asset-to-BTC swaps exist at the SeqLN daemon level but have no
  Fulmen UI yet; Fulmen currently prepares the dual-chain setup they need.
- Binaries are **unsigned**. Windows SmartScreen and some browsers will warn;
  macOS is not packaged at all (the node manager supports macOS in dev mode, but
  no macOS artifact is built).

## Install and run

Downloads: https://sequentiatestnet.com/download/

That page always names the current release; this file deliberately does not,
because a version pinned in prose goes stale the next time a build is
published.

| Platform | Artifact |
|---|---|
| Linux x86_64 | `Fulmen-<version>-linux-x86_64.AppImage` (bundled SeqLN runtime included) |
| Windows x64 | `Fulmen-Setup-<version>.exe` (one-click NSIS installer) or `Fulmen-<version>-win64.zip` (unpack and run `Fulmen.exe`) |

### What you need first

Fulmen bundles the *Lightning* node, not the chain node. SeqLN reads the chain
through a node RPC, so you need:

- **Required**: a Sequentia node (`sequentiad`) RPC endpoint, local or remote
  (default `127.0.0.1:18332`). Node downloads and setup:
  [Sequentia](https://github.com/ConcatenaLabs/Sequentia) or the
  prebuilt binaries on the download page.
- **Optional**: a Bitcoin testnet4 node (`bitcoind`) RPC endpoint (default
  `127.0.0.1:48332`) if you also want Lightning on Bitcoin testnet4, which is the
  setup asset-to-BTC swaps need. The node needs no fee estimates from it:
  testnet4's often have none, so Fulmen's testnet4 node prices its own
  transactions at fixed rates (30 sat/vB, and 2 sat/vB for a channel's
  commitment).

Leave the RPC username blank to use cookie authentication against a local
same-user node.

### Linux

```
chmod +x Fulmen-*-linux-x86_64.AppImage
./Fulmen-*-linux-x86_64.AppImage
```

### Windows (requires WSL2)

Core Lightning is POSIX-only, so on Windows the bundled SeqLN node runs inside
WSL2 (Microsoft's Linux VM, Windows 10 2004+ or Windows 11 with virtualization
enabled). If you do not have WSL2 yet:

```
wsl --install
```

then reboot. On first node start Fulmen imports its bundled SeqLN root
filesystem (about 150 MB) as a dedicated WSL distro named `fulmen-seqln` under
`%LOCALAPPDATA%\Fulmen\wsl`, then runs `lightningd` inside it. No WSL2 means no
bundled node; you can still connect Fulmen to a remote SeqLN over clnrest
(Settings, Advanced).

### First run (onboarding)

1. **Welcome**: choose "Run a node for me" (recommended) or "I already run
   SeqLN" (jumps to Settings to connect over unix socket or clnrest).
2. **Your Sequentia node**: enter the `sequentiad` RPC host, port, and credentials,
   and use "Test connection" to verify. Optionally tick "Also run Lightning on
   Bitcoin testnet4" and fill in the bitcoind RPC.
3. **Starting SeqLN**: Fulmen starts the node(s), streams the log, and shows a
   sync progress bar (node block height against the backend chain tip).
4. **Back up your wallet**: the node's keys live in one file, `hsm_secret`.
   Anyone with that file can spend your funds; without it, funds on the node are
   unrecoverable. Fulmen shows the wallet folder ("Show in folder" on
   Linux); copy `hsm_secret`, plus `emergency.recover` if present, somewhere
   safe before clicking "I saved my backup". There is no seed phrase: the file
   is the backup.

On later launches Fulmen auto-starts the managed node(s) and shows the Overview.
The backup dialog is always available again via Settings, "Back up wallet".

### Where your data lives

| What | Linux | Windows |
|---|---|---|
| Lightning node data (`hsm_secret`, channel db) | `~/.fulmen/seqln/<network>/<network>/` | `\\wsl$\fulmen-seqln\root\.fulmen\seqln\<network>\<network>\` (paste into Explorer) |
| Fulmen config (`config.json`) | `~/.config/Fulmen/` | `%APPDATA%\Fulmen\` |

`<network>` is `sequentia-testnet` or `testnet4`. Note that `config.json` stores
the backend RPC password and (on Windows) the clnrest rune in plain text, with
file mode 0600 on Linux.

## Connecting to an operator's gateways

An Ark operator serves Lightning through gateway nodes: on Sequentia, an Arca
operator runs one SeqLN gateway for each asset it serves; on Bitcoin, a Bark
ark runs a Core Lightning gateway for BTC. With a channel to a gateway,
Fulmen pays into the operator's tree and is paid out of it, in an asset on
Sequentia and in BTC on Bitcoin testnet4. The steps below connect to the
Sequentia testnet's operator at `sequentiatestnet.com`; another operator works
the same way at its own address. The same steps with `lightning-cli`, for a
machine without Fulmen, are in
[`docs/operator-gateways-cli.md`](docs/operator-gateways-cli.md).

### 1. Install

- **Windows**: run `Fulmen-Setup-<version>.exe` from the download page (a
  one-click install for your user, no administrator rights). Fulmen's node needs
  WSL2: `wsl --install` in an administrator PowerShell, then reboot. On its first
  start Fulmen imports its node as the WSL distro `fulmen-seqln` and runs it
  there. This path has not been run on real Windows hardware yet.
- **Linux**: `chmod +x Fulmen-*-linux-x86_64.AppImage` and run it.
- **macOS**: Fulmen is not built for macOS. Run SeqLN and Core Lightning
  yourself and drive them with `lightning-cli`, as
  [`docs/operator-gateways-cli.md`](docs/operator-gateways-cli.md) describes
  step by step; it reaches the same channels and payments, and serves on any
  machine where Fulmen does not run.

### 2. Point it at the chain nodes

Fulmen's node reads each chain through a node's RPC. In onboarding, step 2,
enter the Sequentia node's host, port, user and password and press "Test
connection"; tick "Also run Lightning on Bitcoin testnet4" and fill in the
Bitcoin node the same way for the BTC side.

- **With an operator bundle on the same machine**
  ([`arca` `doc/operator-bundle.md`](https://github.com/ConcatenaLabs/arca/blob/master/doc/operator-bundle.md)):
  the Sequentia node is `127.0.0.1`, port `18884`, and the Bitcoin testnet4 node
  `127.0.0.1`, port `48332`; the user is the bundle's name, and
  `install.sh credentials` prints both logins. On Windows the bundle and Fulmen
  each run in a WSL2 distro, and all WSL2 distros share one network, so
  `127.0.0.1` from Fulmen's distro reaches the bundle's nodes.
- **Without a bundle**: any Sequentia node whose RPC you may use (your own
  `sequentiad`, default port `18332`), and for the BTC side a Bitcoin testnet4
  node (`bitcoind`, default port `48332`).

Fulmen's node opens its own connections and listens for none, so it runs
beside the bundle's gateways on one machine without taking their ports.

### 3. Find the gateways

The operator publishes them in its `info`:

```
curl -s https://sequentiatestnet.com/arca/v1/info | python3 -c '
import json, sys
i = json.load(sys.stdin)
for a in i["assets"]:
    l = a.get("lightning") or {}
    if l.get("state") == "up":
        print("asset", a["asset"], "gateway", l["node"] + "@sequentiatestnet.com:19850")
b = ((i.get("lightning") or {}).get("bitcoin") or {}).get("node") or {}
if b.get("node"):
    print("BTC gateway", b["node"] + "@sequentiatestnet.com:19746")'
```

Each asset served over Lightning has its gateway node (`assets[].lightning.node`,
while its `state` is `up`), which takes peers at `sequentiatestnet.com:19850`.
The Bitcoin ark's gateway (`lightning.bitcoin.node.node`) takes peers at
`sequentiatestnet.com:19746`.

### 4. Fund the node and open the channels

1. **Overview, "Show a deposit address"**: send coins of the asset to it, from
   another wallet. A channel's funding transaction pays its network fee in the
   channel's asset, so send a little more than the channel will hold.
2. **Channels, "Open a channel"**: the peer `<gateway id>@sequentiatestnet.com:19850`,
   the amount in atoms of the asset, and the asset from the list (the assets the
   node holds on-chain). The channel is open once its funding transaction is in a
   block.
3. For BTC, switch to the Bitcoin testnet4 node (the network switch at the top
   left), fund it the same way, and open a channel to
   `<gateway id>@sequentiatestnet.com:19746` for an amount in satoshis. It opens
   after a few testnet4 blocks.

Each side of a channel keeps a reserve of 1% of it that it cannot send. The
gateway pays you once its side holds more than that, which it does once you
have paid into the tree.

### 5. Pay into an Ark

Ask the receiving wallet for an invoice: in an Arca wallet,
`arca lightning receive <asset id> <atoms>` (or Receive in the Arca client); in
a Bitcoin ark wallet, `arca lightning receive btc <sats>`. In Fulmen, **Pay**:
paste the invoice and press Review. Fulmen shows the amount, the asset and the
payee, and how long the amount can stay locked if the payment cannot complete,
then pays when you press Pay.

An operator's invoice for a payment into its tree asks for a long lock: the
operator holds the payment until the receiving wallet has taken its coin in the
operator's next round, so the invoice's final lock is about 5,800 Sequentia
blocks (four days) with the usual 36-hour exit delay. Fulmen raises its pay
call's limit (`maxdelay`) as far as the invoice needs, with room for a few
hops, and no further. While the operator holds the payment, Pay shows it in
flight; it turns to paid when the wallet takes its coin, or comes back to your
channel if it never does. A Bitcoin ark wallet takes a payment while it is
being paid, so run its `arca lightning claim <invoice>` as you pay.

### 6. Receive out of an Ark

**Receive**: choose the asset, enter the amount in atoms and create the
invoice. The invoice names its asset, and an Arca wallet pays an invoice only
from its coins in the asset the invoice names: `arca lightning pay <invoice>`.
On the Bitcoin testnet4 node an invoice is in BTC, with no asset; a Bitcoin ark
wallet pays it with the same command.

### 7. Close

**Channels, Close** closes a channel together with the gateway; its coins come
back to the node's on-chain wallet once the closing transaction is in a block.
**Overview, Send** moves on-chain coins out, in one asset at a time.

## How Fulmen talks to the node

The Electron main process owns all node access; the renderer is sandboxed
(context isolation, no Node integration, `default-src 'self'` CSP) and sees only
the small `window.fulmen` API defined in `src/main/preload.js`, which forwards
JSON-RPC calls over IPC.

Three transports, selected automatically:

- **Managed node, Linux/macOS**: Fulmen spawns the bundled `lightningd` directly
  (`src/main/node.js`), writes the node config file (mode 0600, the RPC password
  never appears on argv), and speaks CLN JSON-RPC over the `lightning-rpc` unix
  socket (`src/main/cln.js`, dependency-free).
- **Managed node, Windows**: Fulmen spawns `lightningd` inside the `fulmen-seqln`
  WSL distro with the `clnrest` plugin (HTTPS on `127.0.0.1`, port 9737 for
  sequentia-testnet, 9738 for testnet4), loads the node's `ca.pem`, mints a rune
  with `createrune` on first start (then reuses it), and speaks clnrest over
  localhost TCP (`src/main/cln-rest.js`), since unix sockets across the WSL
  boundary are unreliable. If your chain node runs on the Windows host and
  `127.0.0.1` is not reachable from inside WSL (NAT networking), Fulmen probes
  and falls back to the WSL default gateway; you may need `rpcallowip` for the
  WSL subnet in your node config.
- **External node**: point Fulmen at any SeqLN you run yourself, either a local
  `lightning-rpc` socket path or a remote clnrest endpoint (host, port,
  http/https, rune). On https, Fulmen verifies the server certificate by
  default; for a self-signed clnrest certificate, provide its `ca.pem` path or
  its 64-hex SHA-256 certificate fingerprint.

SeqLN itself needs a chain backend, and its `bcli` plugin does not speak HTTP:
it shells out to a chain CLI, invoked under the legacy name `elements-cli` on
Sequentia networks (the bundle stages the node's `sequentia-cli` under that
name) or `bitcoin-cli` on Bitcoin networks. Both CLIs ship inside the bundle,
so only the chain node's RPC needs to be reachable; the chain node itself can
be local or remote.

There is deliberately no third-party dependency in the app: `package.json` has
only `electron` and `electron-builder` as dev dependencies.

## Contributing

### Repo layout

```
src/main/main.js        Electron main: config, IPC, transport selection, window
src/main/node.js        NodeManager: spawn/supervise lightningd (direct or WSL2)
src/main/cln.js         CLN JSON-RPC client over the lightning-rpc unix socket
src/main/cln-rest.js    clnrest (REST + rune) transport
src/main/preload.js     the only API the renderer sees (window.fulmen)
src/renderer/           UI: Overview, Channels, Pay, Receive, Settings, onboarding
src/renderer/payplan.js payment and invoice planning (runs in renderer and Node)
test/                   unit tests (npm test, Node's built-in test runner)
docs/                   operator-gateways-cli.md (lightning-cli guide) and design notes
build/make-seqln-bundle.sh   stage a relocatable SeqLN runtime (Linux x64)
build/make-wsl-rootfs.sh     build the WSL2 rootfs tar for Windows
build/make-icon.js           regenerate build/icon.png (pure Node; npm run icon)
build/wsl/README.md          rootfs layout contract
.github/workflows/win-installer.yml   NSIS installer build (Windows runner)
```

### Run from source

```
npm install
npm start
```

Without a staged bundle, `npm start` runs the GUI in external-node mode: connect
it to a SeqLN you run yourself via Settings. To get the full bundled-node
experience in a dev checkout, stage the bundle first (below); `npm start` picks
up `build/seqln-linux-x64/` automatically.

### Stage the SeqLN runtime bundle (Linux x64)

Requires a built [seqln](https://github.com/ConcatenaLabs/seqln)
tree, the Sequentia node's `sequentia-cli`, and a `bitcoin-cli`. The script
stages `sequentia-cli` under the name `elements-cli`, which is what SeqLN's
`bcli` plugin invokes. Paths are overridable via environment variables
(defaults in the script):

```
SEQLN=$HOME/seqln \
ELEMENTS_CLI=/path/to/sequentia-cli \
BITCOIN_CLI=/path/to/bitcoin-cli \
npm run bundle:seqln
```

This stages `build/seqln-linux-x64/` (`bin/` with `lightningd`, its subdaemons,
`lightning-cli`, `lightning-hsmtool` and the two chain CLIs; `plugins/`; `lib/`
with `libsqlite3` and `libsodium`), strips the binaries, and verifies there are
no unresolved shared libraries.

### Build the Windows WSL rootfs

Requires the staged bundle plus a release build of seqln's Rust `clnrest`
(`cargo build --release` in the seqln workspace). No docker: the script
downloads Ubuntu Base 24.04 (a plain rootfs tarball, glibc-matched to the
staged binaries), overlays `/opt/seqln`, and repacks with root ownership:

```
CLNREST=$HOME/seqln/target/release/clnrest npm run bundle:rootfs
```

Output: `build/wsl/Fulmen-seqln-rootfs.tar` (git-ignored; too large for git).
The layout contract with `src/main/node.js` is documented in
`build/wsl/README.md`.

### Package

Build `build/seqln-linux-x64` (`npm run bundle:seqln`) before `dist:linux`, and
`build/wsl/Fulmen-seqln-rootfs.tar` (`npm run bundle:rootfs`) before `dist:win`:

```
npm run dist:linux   # AppImage (embeds build/seqln-linux-x64 via extraResources)
npm run dist:win     # Windows zip (embeds the rootfs tar; buildable on Linux)
npm run dist         # both
```

The one-file NSIS installer (`Fulmen-Setup-<version>.exe`) is built by the
`windows-installer` GitHub Actions workflow on a Windows runner (electron-builder
needs to edit the installer executable, which requires wine on Linux; on Windows
it also stamps the icon and version metadata). The workflow is `workflow_dispatch`
only (it never runs on push), fetches the rootfs tar over HTTPS from its
`rootfs_url` input, verifies its SHA-256 digest against `rootfs_sha256`, runs
`npm test`, builds with `--publish never`, and uploads the installer as a CI
artifact. Nothing auto-publishes a release; publishing is a manual step.

For a release, bump `version` in `package.json` (artifact filenames are templated
from it), and update the default `rootfs_url` and `rootfs_sha256` in
`.github/workflows/win-installer.yml` when publishing a new WSL rootfs. All
artifacts are unsigned.

### Tests

`npm test` runs the unit tests (`test/*.test.js`, Node's own test runner): what
Pay and Receive send for a decoded invoice (the asset, `maxdelay`, the lock
shown) and the node's generated config.

### Smoke tests

The transports and the node manager each have a headless smoke mode:

```
# CLN JSON-RPC over a unix socket (getinfo + listfunds)
node src/main/cln.js ~/.fulmen/seqln/sequentia-testnet/sequentia-testnet/lightning-rpc

# clnrest transport
node src/main/cln-rest.js 127.0.0.1 9737 https <rune> [ca.pem|sha256]

# NodeManager: start a managed node, getinfo, stop (see node.js for all args)
node src/main/node.js <lightningdPath> sequentia-testnet <lightningDir> <libDir> <cliPath> 127.0.0.1 18332 <rpcuser> <rpcpass>
```

PRs go against `master`. Never commit secrets: no keys, seeds, runes, macaroons,
RPC credentials, `.env` files, `hsm_secret`, or node data; the bundle and rootfs
outputs are already git-ignored.

## License

MIT. Built by Concatena Labs.
