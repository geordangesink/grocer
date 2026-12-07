# Grocer

> **Prototype disclaimer:** Grocer is highly vibe coded.

Grocer is a desktop workspace for apps distributed with Pear. Add an app, attach a desktop or mobile checkout, and use the installed Pear CLI to preview, stage and seed a development release.

Maintainers build signed releases with [Grocer CI](https://github.com/geordangesink/grocer-ci-build).

## Run the prototype

Use Node.js 22.12 or newer and a local Pear installation. From the Grocer project folder, run

```sh
npm ci
npm start
```

To install a desktop app, open **Apps → Install app**, paste the unversioned `pear://` drive link, and click **Install**. Grocer uses the connected Pear CLI to install the current build for this computer and shows the destination Pear reports. You can also start from a desktop project's channel link.

1. Add an app and choose the folder containing its `package.json`. You can attach desktop and mobile targets to the same app. Grocer reads their version, update link and signing configuration.
2. Open **Upgrade channels → Set up channels** on a target. Grocer recognizes an existing `upgrade` link that matches a channel or the production signing policy. For an unassigned link, automatic setup uses it for Development when that channel is empty. You can also choose its role yourself. Under **Production**, select a signing key on this machine, add any other signers, and choose a quorum. Selecting a key is password-free. On first setup, Pear prompts in the terminal for a password and confirmation to encrypt the new signing key. Grocer derives Production, creates any missing Dev and Provision drives, and saves the public signing policy in `pear.json`.
3. **Save channels** writes `dev`, `provision`, and `production` directly under `package.json#upgrade`. It also migrates older `grocer.upgrades` entries. An existing single link can be assigned to its channel or kept as `upgrade.default`. Opening a project only reads its configuration.
4. For development releases, choose an **assembled deployment folder** containing `package.json` and `by-arch/`. You can also use **Create development drive** to get started before setting up production.
5. Preview the file changes, stage the reviewed build, then start the local seeder. The resulting versioned link identifies that release. Keep the seeder running while another peer fetches it.

### Build from GitHub Actions

Open an app target and choose **GitHub Actions → Add workflow**. Paste its GitHub workflow URL. For private repositories or artifact downloads, sign in with `gh auth login` using an account with Actions read access.

**View runs** groups runs by package version. Open a successful run to see its artifacts and select builds for the platforms you want. **Prepare build** downloads the selection, checks the artifacts and runs the installed `pear build` into `dist/<version>` inside the attached checkout. If that folder holds a different build, Grocer saves the new build alongside it and shows its path.

The prepared build shows the update channel detected from its packaged app or CI artifact metadata. A verified drive that matches Development, Provision, Production or a custom channel identifies the release line. If Grocer cannot establish the channel for every selected platform, confirm it for that build before staging. This records the intended channel in Grocer. The packaged updater keeps its original link.

The `hello-pear-electron` and `hello-pear-react-native` boilerplates read the direct channel map. Local development uses `upgrade.dev`. Their release workflows embed the selected channel’s single link before packaging, and Production uses the multisig policy in `pear.json`. The app uses that embedded link to check for OTA updates.

Choose a writable channel to preview the diff and stage. For a fresh multisig source, choose **Source drive for multisig → Stage & seed new drive**. **Build releases** keeps the source drive and its pinned revision. For production updates, provision against the current production baseline first. Paste the pinned signing source into **New request → Source drive** in the matching PearPen room.

The prototype stores its app library locally and treats imported production keys as read-only. Grocer’s own app bundle can be built with `npm run package` and opened from `out/`.

### Signed mobile builds

Open a successful run from the mobile target’s connected workflow, or connect a separate workflow under **Mobile → Signed builds**. Select the iOS or Android packages and click **Prepare installers**. If the run contains both OTA updates and installers, choose **Signed installers** first. Each GitHub artifact (`grocer-ios` or `grocer-android`) supplies a `release.json` manifest and an `app.ipa` or `app.apk`. Grocer checks the package size and SHA-256 digest before staging.

**Stage & seed packages** adds the selected builds to a dedicated catalog drive. Copy its **Project link** into Grocer Mobile. Subsequent builds use the same link and earlier packages remain available. **Distribution** also manages this drive’s local seeder.

The mobile library reads the app’s `productName` or `name` from its published package metadata. Grocer snapshots these fields from the attached mobile checkout and uses each signed artifact’s version. It includes a local PNG from the package or Expo icon setting, `assets/icon.png`, or `icon.png` when available. Choose **Publish catalog changes** on an older catalog to add app metadata to its existing link.

The default iOS install gateway is `https://realpainpoints.com/grocer`. [Register each iOS release](../ios-install-gateway/README.md) once so the gateway can serve its install manifest. Grocer Mobile downloads the IPA over Pear. To use your organization’s gateway, enter its HTTPS URL. To serve the manifest from the iPhone, clear the URL and click **Save gateway**. For an existing catalog, click **Publish catalog changes** to update testers on the same project link.

## Product plan

The designs below cover production signing, team workspaces and hosted distribution. [Explore the design wireframe](docs/workspace.html) · [Pear command coverage and integration notes](docs/pear-commands.md)

## The workspace

| Screen | What the developer sees and does |
| --- | --- |
| Apps | Add an app, name it, attach a desktop folder, a mobile folder, or both. Inspect detected package name, version, upgrade link, configuration and build scripts before importing. A teammate can attach their own checkout later. |
| Releases | Select a target. Compare the version published to Production with the current candidate. Open the candidate to see the source revision, artifact platforms, embedded update link, next action and any blocker. Previous releases keep their own evidence. |
| Local development | Launch a selected project script, stop it, inspect output, then select a build from this machine or CI. Keep the deployment directory visible beside **Preview stage**. |
| Distribution | For a release, see the local seed, assigned mirrors and the last observed sync. Under connection settings, see the relay used by this Pear installation. |
| People | Invite someone to this app, manage their role, and see which public signing keys belong to which people. Open a target’s signing policy to see who can authorize its production drive. |
| Profile | Display name, this device, available local signing identities, and the path and version of the installed Pear executable. |

Use a single primary action for the current release state. For example, **Review signing request** opens the immutable candidate, its diff, the target production key and the quorum. **Commit to production** appears after verification. While Pear waits for replication, the release shows **Waiting for remote seeders**. A missing folder, an unavailable peer and an unmet quorum each lead to a different recovery action. The wireframe uses example data and simulated transitions.

## How an app reaches production

Development and RC are independently staged drives. A team can add a staging drive if needed. The production path starts with a particular RC revision. Show **Staged on** and **Checks for updates on** separately. A development client can follow its development drive. A production-bound candidate can be staged on RC while its embedded `package.json` `upgrade` points to Production. QA installs that candidate build to test it before promotion. [Pear release lines](https://docs.pears.com/pear/explanation/deployment-releasing-apps-p2p/)

```mermaid
flowchart LR
    Build["Assembled payload"] -->|stage| Dev["Development"]
    Build -->|stage| RC["RC"]
    RC -->|provision pinned revision| QA["Prerelease · QA"]
    QA -->|request and verify signatures| Gate["Verified quorum"]
    Gate -->|commit| Prod["Production"]
    Prod -->|seed and replicate| Users["Installed apps"]
```

| Step | Grocer’s behavior |
| --- | --- |
| Set up a target | Import known links or use `pear touch` to create writable stage and provision destinations on the publishing machine. Start with development alone if desired. For production, collect public signing keys, set the namespace and quorum, derive the multisig link through Pear, and review the intended `upgrade` value before building. |
| Build and iterate | Bump the package version. Run a selected recipe or import completed CI artifacts. For desktop, assemble the available OS/architecture packages with `pear build`. Inspect the payload in its own deployment directory. Preview additions, changes and deletions with a dry run before staging that same artifact. Record the **resulting** versioned link and seed it. |
| Prepare prerelease | Select a pinned RC source, a writable provision target and the expected versioned production baseline. Preview the provision diff, apply it, record the resulting provision revision, and seed it for QA. Current provision requires a numeric `X.Y.Z` package version. If the baseline or artifact changes during review, refresh the preview. |
| Collect approvals | Prepare a request for the seeded provision revision. Export the request with the source link and policy. Each signer can inspect the build, verify the request against it, and sign locally. Import responses bound to that exact request. Count distinct signers in the policy and run Pear verification on the collected responses. |
| Publish | Show the destination key, candidate, verified quorum and previous production revision together. The release coordinator can commit on any capable machine with the verified request and responses. Keep the job alive while remote peers replicate. Record Pear’s completed production revision and the timestamp of the last independent availability check. |

On a fresh prerelease setup, Pear documents `pear://0.0.<provision-target-key>` as the bootstrap baseline. Once the multisig link has been derived, build with that production upgrade link and provision against `pear://0.0.<multisig-key>` for its first release. Subsequent candidates reference the current versioned multisig head. Keep the stable drive key, immutable revision (`fork.length.key`) and human package version visibly distinct. [Deployment guide](https://docs.pears.com/pear/how-to/operate-an-app/manual-deployment/deployment/) · [Multisig setup](https://docs.pears.com/pear/how-to/operate-an-app/multisig/set-up-multisig/) · [Signing and commit](https://docs.pears.com/pear/how-to/operate-an-app/multisig/sign-with-multisig/)

### Snake as the first import

| | Desktop · `snake` | Mobile · `snake-mobile` |
| --- | --- | --- |
| Run locally | Electron Forge through `npm start` | Build the Bare worker, then launch the project’s iOS or Android script |
| Payload | Platform-specific desktop builds assembled for distribution. Snake’s CI already handles vendor signing. | `npm run update` bundles the worker, creates the React Native bundles and assembles `dist/`. Native iOS and Android releases follow their own signing and store flow. |
| Production policy | `holepunchto/snake`, 3 of 5 | `holepunchto/snake-mobile`, the same five keys, 3 required |

These checkouts share a product name and signers while carrying different production links. Mobile also has `updates.minver` set to `1.0.0`. Show the minimum compatible native version next to each mobile OTA candidate. A native module change or a change to the embedded update link needs a new native build. Importing existing CI output lets the first release flow work without moving vendor credentials onto a developer’s laptop. [Desktop config](https://github.com/holepunchto/snake/blob/a0658497d64b63df3a21f58689cd19684c3cfb2b/pear.json) · [Mobile build scripts](https://github.com/holepunchto/snake-mobile/blob/42ea3f1db47ff3f3d892bbe5c6d79f1fc754ed44/package.json) · [Mobile config](https://github.com/holepunchto/snake-mobile/blob/42ea3f1db47ff3f3d892bbe5c6d79f1fc754ed44/pear.json) · [Mobile release guide](https://docs.pears.com/pear/how-to/operate-an-app/manual-deployment/mobile/)

## Proposed architecture

The desktop prototype follows the Electron boilerplate’s main process, restricted renderer and preload bridge. An atomically saved local file holds its app library and development release records. The proposed production architecture moves that state into SQLite to support a transactional job journal. Team sync and hosting integrations can be added independently.

```mermaid
flowchart TB
    UI["Desktop window"] -->|typed actions and events| Host["Grocer desktop host"]
    Host --> DB[("Local SQLite workspace")]
    Host --> Jobs["Job supervisor"]
    Jobs -->|reviewed recipe| Builds["Local build tools or imported artifacts"]
    Jobs -->|arguments and event stream| CLI["Installed Pear executable"]
    CLI --> Sidecar["Pear sidecar and local store"]
    Sidecar <-->|replication| Peers["Seeds, mirrors and other peers"]
    Host -.-> Team["Later · project membership and signed messages"]
```

**Process boundary.** The renderer asks for operations such as `previewStage(targetId, artifactId)`. The host resolves the approved paths, validates inputs, and spawns the chosen binary with an argument array and explicit working directory. Detect Pear on launch and allow locating it manually. The installed version here is **3.7.0**. The local source checkout is **3.8.0-rc.0**. Probe the installed command’s help and parse its own structured output. Project scripts run only when selected. Pear owns its sidecar, writable drives and signing keys. Key creation and signing use Pear’s interactive terminal prompt. The first signing milestone uses a local terminal handoff and imports the public response. [CLI integration details](docs/pear-commands.md)

**Jobs and recovery.** Save the intended action, candidate, expected destination head and operation ID before launch. Serialize writes to the same destination on this device. Recheck actual heads immediately before a write and reconcile them after it since another device or CLI can publish independently. A supervisor owns ongoing processes across window closes. On restart, reconcile journaled jobs against the drive and Pear’s results before offering a retry. When a commit is interrupted, recover with the same request and responses. For `INCOMPATIBLE_SOURCE_AND_TARGET`, follow Pear’s fresh-provision recovery. [Pear recovery guide](https://docs.pears.com/pear/how-to/operate-an-app/multisig/troubleshoot-multisig/)

### Data ownership

| Record | Ownership and identity |
| --- | --- |
| App → target → checkout | App and target IDs are shareable. A target’s absolute source and artifact folders belong to each device. A missing folder can be reattached without losing release history. |
| Track → release | Each track records its purpose and drive key. Each release records the target, package version, build reference, artifact digest, stage and provision revisions, expected production baseline and committed revision. |
| Policy → signing request → responses | Snapshot namespace, ordered public keys, quorum and derived destination with the candidate. Bind each response to one request. Retain the portable recovery bundle under the release coordinator’s control. |
| Profile → membership | A profile identifies a person in Grocer. A project role controls workspace actions. Pear separately determines who owns a writable drive and which signer keys satisfy a policy. |
| Distribution node → observation | Key and role identify the endpoint. Observations record which machine saw which drive revision, when, and whether it saw a connection, a sync, or a successful independent fetch. |

**Configuration.** Import existing `pear.json` and preserve unrecognized fields. A target can use its repository config or a Grocer-generated config passed through `--config` to supported commands. A build recipe that expects `./pear.json`, as Snake Mobile does, needs that file materialized at the expected path or a reviewed recipe change. Show file diffs before writing, detect concurrent edits, and preserve compatibility with CI. Derive the production link with Pear whenever the policy changes. A new signer set or quorum yields a new production identity and requires an explicit migration for existing installations. [Pear multisig implementation](https://github.com/holepunchto/pear/blob/fca475b996ebddeda4c03d38e9ce0d664dd838f8/cmd/multisig.js)

**Collaboration.** Start with local profiles and portable signing requests. For shared workspaces, propose a project-scoped encrypted group using Holepunch’s pairing and replication libraries. An owner issues a single-use, expiring invite bound to a role. The recipient accepts on their device, the owner confirms the member, and the member links their checkout. A viewer can inspect releases, a maintainer can coordinate them, and an owner manages membership. Replicas validate the author and role when applying shared changes, including queued changes received after revocation. Enrolling a signer is a separate target-policy change with a reviewed public-key fingerprint. Cryptographic signing authority follows the existing drive policy until migration. Sync project metadata and release evidence to authorized members. Keep local paths, passphrases, private keys and provider credentials on their owning device. [Holepunch pairing example](https://docs.pears.com/p2p/explanation/autobase-backed-chat-room/)

## Distribution and hosting

| Developer need | Operation | Evidence in Grocer |
| --- | --- | --- |
| Serve from this device | Seed the selected drive locally. | Session running, observed peers and transfers. |
| Keep a release available after the laptop closes | Connect an always-on blind peer. The host trusts the publisher’s `blind-peer-client` identity. Use the host’s `blind-peer` key to request mirroring and track replication of the metadata and content cores. | Per mirror, show request and last observed sync. Per release, show when an independent peer last fetched the pinned revision. |
| Reach peers behind restrictive networks | Configure a shared blind relay on the participating sidecars. It forwards live encrypted connections. | Configured relay key, last observed pairing and traffic when available. Successful mirror checks are tracked separately. |

Implement mirrors through Pear’s `blind-peer` commands and the underlying `blind-peering` client. `pear seed --blind-peer <server-key> <link>` provides a named peer-sync result. A mirror request alone establishes less than a successful fetch. The four identities for seed, mirror host, mirror client and relay have dedicated fields. [Network identities](https://docs.pears.com/pear/how-to/look-up-network-keys/) · [Mirror client](https://github.com/holepunchto/blind-peering) · [Seed implementation](https://github.com/holepunchto/pear/blob/fca475b996ebddeda4c03d38e9ce0d664dd838f8/sidecar/ops/seed.js) · [Relay setup](https://docs.pears.com/p2p/how-to/connect-to-peers/relay-connections-through-a-blind-relay/)

**Add an existing host** first. A later provider adapter can provision a service, persist its identity and storage, restart it, and report reachability. Railway documents public HTTP and TCP ingress. Public UDP ingress is under review. Keep “Deploy relay on Railway” experimental until two external peers can actually use that relay with direct connectivity unavailable, and its key survives redeployment. A running container is only the first of those checks. [Railway networking](https://docs.railway.com/networking) · [UDP support status](https://station.railway.com/feedback/udp-inboud-connections-9f036ffc)

## Delivery order

| Milestone | Acceptance test |
| --- | --- |
| 1 · Local development release | Import Snake and Snake Mobile under one app. Using a disposable development drive and an assembled desktop artifact, preview the diff, stage, seed, and fetch the exact revision on another machine. Reopen Grocer and recover the release record. |
| 2 · Repeatable candidates | Import CI artifacts and run selected local recipes. Stage an RC, dry-run and apply provision against a captured baseline. A changed baseline triggers a fresh review. A compatible mobile OTA installs on a test native build and an incompatible one reports the required native version. |
| 3 · Quorum production | Rehearse with disposable drives and keys on separate machines. Show that two responses cannot satisfy a 3-of-5 policy, reject duplicate and unrelated responses, then verify and commit with three. Interrupt the coordinator, recover the same release, and confirm remote replication. |
| 4 · Shared projects | Two profiles pair, attach different local paths, and see the same release evidence. Exercise an expired invite, a revoked member and a signer who lacks a local stage writer key. |
| 5 · Operated distribution | A clean peer fetches the pinned release while the publisher is offline. Independently exercise relay fallback between restricted networks. Enable a provider only after reachability and restart persistence pass. |
