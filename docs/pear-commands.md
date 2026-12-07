# Installed Pear integration

On 20 November 2026, `~/.local/bin/pear` reported **3.7.0**, fork 0, length 92. The local checkout at `~/Documents/holepunch/code/pear` declared **3.8.0-rc.0** at `fca475b`. Help and version probes below were checked against the installed binary. The release examples describe calls for the proposed app. [Checkout manifest](https://github.com/holepunchto/pear/blob/fca475b996ebddeda4c03d38e9ce0d664dd838f8/package.json) · [CLI reference](https://docs.pears.com/pear/reference/pear/cli/)

## Command map

| Commands | Grocer surface | Integration detail |
| --- | --- | --- |
| `touch` | Set up a release line | Creates a writable drive on this machine. Importing its link elsewhere gives read access. |
| `build` | Assemble a deployment | Collects already-built desktop artifacts or mobile OTA payloads by architecture. Mobile requires a configuration file. |
| `stage` | Preview diff and stage | Takes a drive and deployment directory. Read the resulting verlink from the live stage’s `addendum` event. The opening `staging` event describes the previous head. |
| `seed` | Distribution | Long-running. Emits peer and replication events. A versioned input still seeds the drive’s history and follows its head. `--until-sync` waits for a named peer. |
| `provision` | Prepare prerelease | Takes a versioned RC stage, a writable prerelease target and a versioned production baseline. Source package version must be plain `X.Y.Z`. Record the returned prerelease verlink and hashes. |
| `multisig keys get/list/paths/add/remove` | Signing identities | List distinguishes local signing capability from public-only contacts. Key creation, import and removal are explicit operator actions. |
| `multisig link/request/sign/verify/commit` | Production releases | Derive link, prepare request, sign locally, verify responses and commit. `--config` selects the public manifest for link, request, verify and commit. |
| `info`, `changelog` | Release details | Read current head, targets, writable status, signing policy and release notes. Production can report `writable: false` for an authorized signer. |
| `dump`, `install` | Inspect files or install a test build | `dump --list` lists paths. A dump to disk can prune files. Install takes an origin link and writes to the chosen installation location. |
| `blind-relay start`, global `--relay` | Connectivity | Start a forwarding service or supply a relay public key for connections. Relay selection belongs to the Pear sidecar and can affect other jobs. |
| `blind-peer start/request` | Remote replication | Start an always-on storage peer with trusted client keys. Request both drive cores by default. Acknowledgment precedes evidence of completed replication. |
| `identity seed/blind-relay/blind-peer/blind-peer-client` | Machine identities | Show the public network key for the selected role. The blind-peer client key is the identity a remote blind peer trusts. |
| `make` | Optional CLI target | Builds a standalone Bare CLI app using `pear-make`. Desktop and mobile native build commands come from their project recipes. |
| `data dht/multisig`, `cores`, `gc cores` | Advanced operator tools | Inspect platform records and local cores. Garbage collection removes local blocks and requires an explicit operator decision. |
| `sidecar`, `sidecar shutdown` | Operator maintenance | Starting it explicitly replaces the shared sidecar. Normal Grocer operations launch the CLI, which connects to the existing sidecar or boots it. |
| `versions`, `help` | Connection and compatibility | Inspect the running platform and the commands it exposes. Local app launch uses the configured project recipe. Pear v3 removed `pear run`. |

[Command definitions](https://github.com/holepunchto/pear/blob/fca475b996ebddeda4c03d38e9ce0d664dd838f8/cmd/index.js) · [Sidecar connection](https://github.com/holepunchto/pear/blob/fca475b996ebddeda4c03d38e9ce0d664dd838f8/cli.js) · [Deployment guide](https://docs.pears.com/pear/how-to/operate-an-app/manual-deployment/deployment/)

## Adapter calls

Discover the installed executable or let the user locate it. Run the resolved path with an argument array and an explicit working directory. Record its path and version with each job. The following probes inspect capabilities and leave project files and release drives untouched. Pear can start its local sidecar when a command connects.

```sh
pear -v
pear versions --json
pear help stage
pear multisig verify --help
pear blind-peer request --help
```

Each variable below stands for a validated value supplied as one argument. `RESPONSE_A` and `RESPONSE_B` illustrate a two-signer quorum. Accept as many verified, distinct authorized responses as the selected policy requires.

```sh
pear multisig link --config "$CONFIG" --json
pear stage --dry-run --json "$RC_STAGE_LINK" "$DEPLOY_DIR"
pear stage --json "$RC_STAGE_LINK" "$DEPLOY_DIR"
pear seed --json "$RC_STAGE_LINK"
pear provision --dry-run --json "$RC_STAGE_VERLINK" "$PRERELEASE_LINK" "$BASELINE_VERLINK"
pear provision --json "$RC_STAGE_VERLINK" "$PRERELEASE_LINK" "$BASELINE_VERLINK"
pear seed --json "$PRERELEASE_LINK"
pear multisig request --config "$CONFIG" --json "$PRERELEASE_VERLINK"
pear multisig verify --config "$CONFIG" --json "$PRERELEASE_VERLINK" "$REQUEST"
pear multisig sign "$REQUEST" "$LOCAL_KEY_NAME"
pear multisig verify --config "$CONFIG" --json "$PRERELEASE_VERLINK" "$REQUEST" "$RESPONSE_A" "$RESPONSE_B"
pear seed --json "$PROD_LINK"
pear multisig commit --config "$CONFIG" --json "$PRERELEASE_VERLINK" "$REQUEST" "$RESPONSE_A" "$RESPONSE_B"
```

These calls represent individual jobs. Development uses the same preview, stage and seed calls on its own drive. Derive the production link before building a binary that follows it. Run seeds concurrently so that signers can fetch the prerelease and remote peers can replicate production during commit. A fresh prerelease can bootstrap against `pear://0.0.<prerelease-target-key>`. For the first multisig release, use `pear://0.0.<multisig-key>`. Subsequently inspect the production head before provision and compare the baseline Pear actually returned. [Deployment guide](https://docs.pears.com/pear/how-to/operate-an-app/manual-deployment/deployment/) · [Multisig setup](https://docs.pears.com/pear/how-to/operate-an-app/multisig/set-up-multisig/) · [Provision implementation](https://github.com/holepunchto/pear/blob/fca475b996ebddeda4c03d38e9ce0d664dd838f8/sidecar/ops/provision.js)

Flag placement varies by command family. Use the client public key as the remote blind peer’s trusted key. On the client, request replication using the stable production drive’s raw z32 key. The decoder also accepts an unversioned `pear://<key>` origin. [Blind peer request](https://github.com/holepunchto/pear/blob/fca475b996ebddeda4c03d38e9ce0d664dd838f8/sidecar/ops/blind-peer.js) · [Key decoder](https://github.com/holepunchto/hypercore-id-encoding/blob/main/index.js)

```sh
pear identity --json blind-peer-client
pear blind-peer --json start --trusted-peer "$CLIENT_KEY"
pear blind-peer --json request "$PROD_DRIVE_KEY" --peer "$BLIND_PEER_KEY"
pear blind-relay start --json
pear data --json multisig
pear multisig keys list --json
```

For the UI’s **mirror** action, use the `blind-peer` commands above. Pear uses `blind-peering` as its client library. The similarly named npm package `blind-mirror@0.0.0` contains only a package manifest. [Pear dependencies](https://github.com/holepunchto/pear/blob/fca475b996ebddeda4c03d38e9ce0d664dd838f8/package.json) · [Mirror client](https://github.com/holepunchto/blind-peering) · [Published blind-mirror package](https://registry.npmjs.org/blind-mirror/0.0.0)

## Process and output contract

- Parse newline-delimited JSON from stdout incrementally. Events have `cmd`, `tag` and optional `data`. Combine error events, process exit and the command’s expected result tag. `versions` can finish without a `final` event. `multisig keys list` can emit `final` without data. Keep stderr separate. [CLI scripting contract](https://docs.pears.com/pear/reference/pear/cli/#scripting-with---json)
- Key creation and signing use masked raw-terminal password prompts even with `--json`. Hand those steps to a local terminal or a tested private terminal session. Record the public response only. [Signing commands](https://github.com/holepunchto/pear/blob/fca475b996ebddeda4c03d38e9ce0d664dd838f8/cmd/multisig.js) · [Terminal password input](https://github.com/holepunchto/pear/blob/fca475b996ebddeda4c03d38e9ce0d664dd838f8/lib/terminal.js)
- Keep `--truncate` out of stage previews. Pear applies truncation before evaluating dry-run. Before commit, check the request alone and again with responses, including membership and threshold. An interrupted commit requires reconciliation using its original inputs. Keep its job alive while it waits for remote seeders. [Stage implementation](https://github.com/holepunchto/pear/blob/fca475b996ebddeda4c03d38e9ce0d664dd838f8/sidecar/ops/stage.js) · [Signing workflow](https://docs.pears.com/pear/how-to/operate-an-app/multisig/sign-with-multisig/) · [Commit recovery](https://docs.pears.com/pear/how-to/operate-an-app/multisig/troubleshoot-multisig/)
