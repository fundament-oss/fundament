---
title: functl CLI
sidebar:
  order: 11
---

`functl` is the command-line client for the Fundament platform API. It does what
the console does (organizations, projects, namespaces, clusters, members and
API keys) from a terminal or a CI pipeline.

`functl <command> --help` is the reference for every command's arguments and
flags; this page covers setup and the things `--help` does not tell you. The
[functl README](https://github.com/fundament-oss/fundament/blob/master/functl/README.md)
has the full option list of `functl plugin create`.

## Install

Prebuilt binaries for Linux (amd64, arm64), macOS (Apple Silicon, Intel) and
Windows (amd64) are published to the rolling `functl-latest` release:

```bash
# Pick your platform: linux_amd64, linux_arm64, darwin_arm64 (Apple Silicon), or darwin_amd64 (Intel Mac)
curl -fsSL https://github.com/fundament-oss/fundament/releases/download/functl-latest/functl_linux_amd64.tar.gz \
  | tar -xzf - functl
sudo mv functl /usr/local/bin/
```

On Windows, download the `.zip` instead:

```powershell
Invoke-WebRequest -Uri https://github.com/fundament-oss/fundament/releases/download/functl-latest/functl_windows_amd64.zip -OutFile functl.zip
Expand-Archive functl.zip -DestinationPath .
```

Checksums are published alongside the archives as `SHA256SUMS`. Verify the
install with `functl version`.

## Installations and contexts

An API key only works on the installation it was created on. `functl` keeps a
*context* per installation, named by the installation's root URL: its API key,
its active organization and, if needed, its endpoints. Logging in creates the
context:

```bash
functl auth login --url https://fundament-poc.nl
functl auth login --url https://fundament.localhost:8443
```

Each command uses one installation, chosen in this order:

1. `--url <URL>` on the command, for that command only;
2. the `FUNCTL_URL` environment variable;
3. the current context, set by `functl context use` or by the last
   `functl auth login` that did not get its installation from `FUNCTL_URL`.

With none of these, a command that uses an installation stops and asks you to
log in, for example with `functl auth login --url https://fundament-poc.nl`;
`functl` picks no installation for you. `version`, `config`, `context` and
`plugin create` run without one.

```bash
functl context list               # URL, current marker, organization, key stored
functl context use <URL>          # make it the current context
functl context remove <URL>       # forget it, with its key
functl --url <URL> cluster list   # one command against another installation
```

Where `functl` takes a context URL you type (`context use`, `context remove`,
`--url`), a part of a stored URL that matches only one context will do, such as
`functl context use poc`. Several matches are listed and nothing changes. A full
URL (with `https://`) only ever matches exactly: `https://fundament.localhost`
and `https://fundament.localhost:8443` are different installations.
`auth login --url` takes only the full URL or a stored context's host
(`fundament-poc.nl`), since it sends the new key to the installation it selects.

When `FUNCTL_URL` or `--url` selects another installation than the current
context, `context list` and `context use` warn: the current context does not
apply where `FUNCTL_URL` is set, such as inside the fundament repository, whose
`mise.toml` sets it.

Kubeconfigs name their installation themselves, so `kubectl` uses the right
context whichever one is current; see [Cluster credentials](#cluster-credentials).

### The sandbox

The sandbox serves no discovery document yet, so its context needs its endpoints.
Create `config.yaml` in the [config directory](#configuration)
(`~/.config/fundament/config.yaml`, or `%APPDATA%\fundament\config.yaml` on
Windows), or add the context to the one you have:

```yaml
version: 2
contexts:
  https://fundament.projects.digilab.network:
    api_endpoint: https://organization.fundament.projects.digilab.network
    authn_url: https://authn.fundament.projects.digilab.network
    registry_url: https://marketplace-registry-api.fundament.projects.digilab.network
```

Then log in with a key from the sandbox console
(`console.fundament.projects.digilab.network/api-keys`):

```bash
functl auth login --url https://fundament.projects.digilab.network
```

### After upgrading from a single-installation functl

Earlier versions of `functl` kept one key and one organization. Their files are
not carried over: the first run of the new `functl` moves them aside to
`config.yaml.old` and `credentials.old` (`.old.2` and on if those exist; with
`FUNDAMENT_API_KEY` set, `credentials` is left until a run without it), and
prints on stderr how to log in
again to the installation the old `config.yaml` named
(`functl auth login --url <URL>`) and which organization to set
(`functl org set`). Endpoints that were in the old `config.yaml` go under the
context, as shown for [the sandbox](#the-sandbox). An older `functl` that writes
the files (`auth login`, `org set`) replaces them in the old format, and every
context is gone; the new one moves them aside again, and you log in again.

## Authenticate

`functl` authenticates with an [API key](./api-keys.md):

```bash
functl auth login --url <URL>  # prompts for the key
functl auth login <API_KEY>    # or pass it; without --url: the selected installation
functl auth status             # show who you are, and on which installation
functl auth logout             # remove the selected installation's key
```

`auth login` checks the key against the installation, stores it in `credentials`
in the config directory under that installation's URL, and makes it the current
context, unless `FUNCTL_URL` chose the installation. Setting `FUNDAMENT_API_KEY` in the environment takes precedence over the
stored key, which is what you want in CI; `functl` then does not read the
credentials file. It is sent to whichever installation the command selects,
including the one a kubeconfig names, so name that installation with
`FUNCTL_URL` too.

`functl auth status` exits 0 whenever it could check the key, also when you are not
authenticated: that is its answer, not a failure. With `-o json`, `authenticated`
holds the answer, and when it is `false`, `reason` is `not_logged_in` or `rejected`
(an invalid or expired key). A script checks it with
`functl auth status -o json | jq -e .authenticated`. The command exits non-zero only
when it cannot check, for example when the platform does not answer or a config
file cannot be read; the message then goes to stderr.

## Select an organization

Most commands work within one organization. Select it by its ID, which
`functl org list` shows; each installation remembers its own:

```bash
functl org list
functl org set <ORG_ID>   # remembered for subsequent commands
functl org unset
```

To use another organization for a single command, pass `--org=<ORG_ID>`
instead, for example in CI.

## Commands

| Group | Subcommands |
| --- | --- |
| `functl auth` | `login`, `status`, `logout` |
| `functl org` | `list`, `set`, `unset`, `member list\|invite\|update-permission\|remove` |
| `functl project` | `list`, `get`, `create`, `update`, `member list\|add\|update-role\|remove` |
| `functl namespace` | `list`, `create`, `delete` |
| `functl cluster` | `list`, `get`, `kubeconfig`, `token` |
| `functl apikey` | `list`, `create`, `revoke`, `delete` |
| `functl config` | `dir`, `path` |
| `functl context` | `list`, `use`, `remove` |
| `functl plugin` | `create`, `publish` |
| `functl version` | none |

Things to know before you run them:

- Commands take IDs, not names: organization, cluster, project, namespace, API
  key and user IDs. The `list` commands show them.
- Projects belong to a cluster: `functl project list <CLUSTER_ID>` and
  `functl project create <CLUSTER_ID> <NAME>`.
- `functl namespace list` needs `--cluster=<CLUSTER_ID>` or
  `--project=<PROJECT_ID>`.
- `functl org member invite` takes the new member's `--email`. The other member
  commands identify the member with `--user-id=<USER_ID>`, from
  `functl org member list` or `functl project member list <PROJECT_ID>`.
  Project members also take `--role`, organization members `--permission`.
- `org member remove` and `project member remove` ask for confirmation; pass
  `--yes` to skip it in scripts.

### Plugin development

`functl plugin create <name>` scaffolds a new Fundament plugin project: a
buildable Go project with its manifest, Dockerfile and optionally a console UI.
It runs entirely locally, so unlike every other command it needs no API key and
no organization.

```shell
functl plugin create my-plugin
```

It prompts for the details it needs; pass `--yes` to accept the defaults, or set
each one with a flag (`--template=minimal|helm`, `--console=none|vanilla|vite`,
`--module`, `--crd`, `--kind`, ...) for unattended use. See
[Writing a plugin](../developer/plugins/writing-a-plugin.md).

`functl plugin publish <definition.yaml> --image=<IMAGE>` pushes a plugin
version to the marketplace registry, for the active organization:

- It needs the registry's address in `registry_url` or `FUNCTL_REGISTRY_URL`,
  and refuses to run without it.
- `--image` must be a digest reference (`registry/repo@sha256:...`); a tag such
  as `:1.0` is refused.
- `--create` reserves the listing first if it does not exist yet, and
  `--submit` opens a review round for the pushed version.

### Cluster credentials

`functl cluster kubeconfig` writes a kubeconfig for a cluster, the usual way to
point `kubectl` at a Fundament cluster. `functl cluster token` is the exec
credential plugin that kubeconfig calls: it exchanges your API key for a
short-lived platform token and prints it as an `ExecCredential`. You rarely run
it yourself, but `functl` has to stay installed and logged in for the kubeconfig
to keep working. The kubeconfig sets `FUNCTL_URL` to its installation, so
`functl` uses that installation's context whichever one is current; when there
is none, `kubectl` shows `no context for <URL>: run functl auth login --url <URL>`.
See [Cluster access](./clusters.md#cluster-access).

## Configuration

`functl` writes `config.yaml` and `credentials` in the config directory itself
(`auth login`, `org set`, `context use`). `config.yaml` looks like this:

```yaml
version: 2
current: https://fundament.localhost:8443
output: table
contexts:
  https://fundament-poc.nl:
    organization: 0193f6a2-...
  https://fundament.localhost:8443:
    organization: 0193e001-...
  https://fundament.projects.digilab.network:
    api_endpoint: https://organization.fundament.projects.digilab.network
    authn_url: https://authn.fundament.projects.digilab.network
    registry_url: https://marketplace-registry-api.fundament.projects.digilab.network
```

An installation's root URL serves a discovery document
(`<URL>/.well-known/fundament.json`) that names its APIs, so a context needs no
endpoints. `api_endpoint`, `authn_url` and `registry_url` override what it names,
for an installation without one, such as [the sandbox](#the-sandbox).
`registry_url` is only needed for `functl plugin publish`. A context's URL may be
written in any case and with a trailing slash; two that name the same
installation are refused.

Environment variables override the config file. The endpoint variables belong
to the installation `FUNCTL_URL` names: with `--url` or the current context
selecting another one, `functl` refuses them, so they never receive another
installation's key.

| Variable | Description |
| --- | --- |
| `FUNCTL_URL` | Root URL of the installation to use, ahead of the current context |
| `FUNDAMENT_API_KEY` | API key, takes precedence over the credentials file |
| `FUNCTL_API_ENDPOINT` | Organization API endpoint of the `FUNCTL_URL` installation |
| `FUNCTL_AUTHN_URL` | Authentication API endpoint of the `FUNCTL_URL` installation |
| `FUNCTL_REGISTRY_URL` | Marketplace registry API endpoint of the `FUNCTL_URL` installation, for `plugin publish` |
| `FUNCTL_CONFIG_DIR` | Configuration directory (must be absolute) |
| `FUNCTL_DEBUG` | Enable debug logging (same as `--debug`) |

These flags work on every command:

| Flag | Description |
| --- | --- |
| `--url=<URL>` | Use this installation instead of `FUNCTL_URL` or the current context |
| `--org=<ORG_ID>` | Use this organization instead of the one from `functl org set` |
| `-o`, `--output` | `table` (default) or `json` |
| `-d`, `--debug` | Enable debug logging |

The config directory is the first of these that applies:

1. `$FUNCTL_CONFIG_DIR`
2. `$XDG_CONFIG_HOME/fundament`
3. `%APPDATA%\fundament` on Windows
4. `~/.config/fundament`

Use `functl config dir` and `functl config path` to see what actually resolved.

## Output formats

The default is a human-readable table. For scripting, ask for JSON:

```bash
functl project list <CLUSTER_ID> -o json
```

```json
[
  {
    "id": "019424a8-1234-7000-8000-000000000001",
    "cluster_id": "019424a8-0000-7000-8000-000000000001",
    "name": "my-project",
    "alias": "My project",
    "created": "2026-01-15T10:30:00Z",
    "namespace_count": 2,
    "member_count": 1
  }
]
```

Field names follow the API, in snake_case, and every field is present even when
it is empty.

## See also

- [API keys](./api-keys.md): creating and rotating the key `functl` uses.
- [OpenTofu provider](./opentofu-provider.md): for declarative management
  instead of imperative commands.
