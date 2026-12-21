# functl

CLI for managing Fundament platform resources using an API key.

## Installation

### Download a prebuilt binary

Every push to master publishes binaries for Linux (amd64, arm64), macOS (Apple Silicon, Intel) and Windows (amd64) to the rolling [`functl-latest`](https://github.com/fundament-oss/fundament/releases/tag/functl-latest) release:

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

Checksums are published alongside the archives as `SHA256SUMS`. Check the installed build with `functl version`.

### Build from source

```bash
go build -o functl ./functl/cmd/functl
```

### Using Just

```bash
just functl --help
```

Or run commands directly:

```bash
just functl auth status
```

## Configuration

Configuration files are stored in `~/.config/fundament/` by default, following the [XDG Base Directory Specification](https://specifications.freedesktop.org/basedir/latest/):

| File | Description |
|------|-------------|
| `config.yaml` | One context per installation (organization, endpoint overrides), the current context and the output format |
| `credentials` | One API key per installation (created by `functl auth login`) |

The config directory is resolved in this order:

1. `FUNCTL_CONFIG_DIR` environment variable (explicit override)
2. `XDG_CONFIG_HOME/fundament` (XDG spec)
3. `%APPDATA%/fundament` (Windows default)
4. `~/.config/fundament` (Linux/macOS fallback)

Use `functl config dir` to see the resolved directory, or `functl config path` for the config file path.

### Configuration file

functl keeps a context per installation, keyed by its root URL. A command uses
`--url`, else `FUNCTL_URL`, else the current context; with none of them, a
command that uses an installation stops and names the login command. `functl
auth login --url <URL>` creates the context and makes it current; `functl
context list|use|remove` manages them. For `https://fundament-poc.nl`, functl
falls back to its former endpoints (`https://organization-api.fundament-poc.nl`
and `https://authn.fundament-poc.nl`) while it serves no discovery document.
functl writes the files itself, through a symlink if the file is one:

```yaml
version: 2
current: https://my-own-fundament.example
output: table
contexts:
  https://my-own-fundament.example:
    organization: 0193f6a2-...
  https://other-fundament.example:
    api_endpoint: https://organization.other-fundament.example
    authn_url: https://authn.other-fundament.example
    registry_url: https://marketplace-registry-api.other-fundament.example
```

The key is the root URL in canonical form (lower case, no default port, no
trailing slash); functl canonicalises keys written by hand when it reads them. functl reads the installation's discovery document at
`<URL>/.well-known/fundament.json` to find its APIs, so a context needs no
endpoints. The document is only accepted over HTTPS (or from localhost), from
that host itself. `api_endpoint`, `authn_url` and `registry_url` in a context
override the discovered values; with the first two set, functl skips discovery,
for an installation that serves no discovery document. Only
`functl plugin publish` needs `registry_url`. The endpoint variables only apply
to the installation `FUNCTL_URL` names; with another installation selected they
are refused, so they never receive its key. Kubeconfigs clear them.

Files without `version: 2` come from a functl before contexts: functl moves them
to `config.yaml.old` and `credentials.old` (`.old.2` and on if those exist), with a notice on stderr naming the
login for the installation the old config named.

For local development the repo's `mise.toml` sets `FUNCTL_URL` to the local
skaffold installation, which overrides the current context. Its test data has an
API key for Alice in `acme-corp`:
`functl auth login fun_LocalDevAliceAcmeCorpKey0000004KyU0e`.

### Environment variables

| Variable | Description |
|----------|-------------|
| `FUNCTL_CONFIG_DIR` | Override the configuration directory path (must be absolute) |
| `FUNCTL_URL` | Root URL of the installation to use (takes precedence over the current context) |
| `FUNCTL_API_ENDPOINT` | Override the organization API endpoint of the `FUNCTL_URL` installation |
| `FUNCTL_AUTHN_URL` | Override the authn API endpoint of the `FUNCTL_URL` installation |
| `FUNCTL_REGISTRY_URL` | Override the marketplace registry API endpoint of the `FUNCTL_URL` installation, used by `plugin publish` |
| `FUNCTL_DEBUG` | Enable debug logging (same as `--debug`) |
| `FUNDAMENT_API_KEY` | API key for authentication (takes precedence over credentials file, which is then not read) |

## Authentication

Before using most commands, you need to authenticate with an API key.

### Login

```bash
# Interactive prompt for API key
functl auth login --url https://fundament-poc.nl

# Or provide the API key directly, for the selected installation
functl auth login <API_KEY>
```

The key is stored under that installation's URL, which becomes the current
context.

## Commands

Run `functl <command> --help` for the arguments and flags of any command. The
[functl page](../docs/user/functl.md) in the user documentation lists the
commands and what to know before running them. This section covers the global
flags and `plugin create`.

### Global flags

| Flag | Short | Description |
|------|-------|-------------|
| `--debug` | `-d` | Enable debug logging |
| `--output` | `-o` | Output format: `table` (default) or `json` |
| `--url` | | Root URL of the installation to use (or a unique part of a stored context's URL) |
| `--org` | | Organization ID to use instead of the active one set with `functl org set` |
| `--help` | `-h` | Show help |

### `functl plugin create`

Scaffolds a new, standalone Fundament plugin project. It writes files and nothing
else -- no network, no API key, no organization -- so it works before you have an
account.

```shell
functl plugin create my-plugin
```

Prompts for anything not passed as a flag when stdin is a terminal; otherwise
takes the defaults, so it is safe to script.

| Flag | Description | Default |
|------|-------------|---------|
| `<name>` | Plugin name: a lowercase DNS label, at most 56 characters | required |
| `--display-name` | Human-readable name shown in the console | title-cased name |
| `--description` | One-line description | `A Fundament plugin.` |
| `--author` | Plugin author | `git config user.name` |
| `--license` | SPDX license identifier | `Apache-2.0` |
| `--module` | Go module path | derived from the git remote |
| `--template` | `minimal` or `helm` | `minimal` |
| `--console` | `none`, `vanilla` or `vite` | `none` |
| `--crd` | Custom resource as `<plural>.<group>` | `<name>s.example.com` |
| `--kind` | Kind of that custom resource | UpperCamelCase name |
| `--dir` | Where to write the project | `./<name>` |
| `--sdk-version` | fundament version to pin for the plugin SDK | the version baked into functl |
| `--[no-]git` | Run `git init` | on |
| `--[no-]tidy` | Run `go mod tidy` | on |
| `--force` | Write into a non-empty directory | off |
| `--yes`, `-y` | Accept all defaults without prompting | off |

The 56-character limit is not arbitrary: the plugin controller prefixes `plugin-`
to derive the plugin's namespace and other resource names, and those must fit
Kubernetes' 63-character DNS-label limit.

## Output formats

### Table (default)

Human-readable tabular format:

```bash
functl project list <CLUSTER_ID>
```

```
ID                                    NAME        ALIAS       CLUSTER ID                            CREATED
019424a8-1234-7000-8000-000000000001  my-project  My project  019424a8-0000-7000-8000-000000000001  2026-01-15T10:30:00Z
```

### JSON

Machine-readable JSON format for scripting. Field names follow the API, in
snake_case, and every field is present even when it is empty:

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
