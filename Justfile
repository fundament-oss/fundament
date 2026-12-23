mod terraform-provider
mod e2e
mod test-env
mod plugins

# "true" when `docker` is Podman, e.g. deploy/podman/bin/docker on PATH (see
# docs/developer/fundament/getting-started.md). Podman needs a few runtime differences handled.
podman := if `docker --version 2>/dev/null || true` =~ '(?i)podman' { "true" } else { "false" }

# Kubeconfig of the local k3d clusters, inside the checkout: recipes add and switch their
# contexts there, so ~/.kube/config and its current context stay as they are. Inside the
# test-env VM the default kubeconfig stays in use; its scripts write ~/.kube/config. The
# VM test matches in_vm in test-env/mod.just and KUBECONFIG in mise.toml; keep the three
# the same.
export KUBECONFIG := if path_exists("/etc/fundament-test-env") == "true" { env("KUBECONFIG", "") } else if env("FUNDAMENT_TEST_ENV", "") == "1" { env("KUBECONFIG", "") } else { justfile_directory() / ".dev" / "kubeconfig" }

_default:
    @just --list

# Format all code and text in this repo
fmt:
    @find . -type f \( -name "*.md" -o -name "*.adoc" -o -name "*.drawio.svg" \) -exec perl -pi -e 's/enterprise/𝑒𝑛𝑡𝑒𝑟𝑝𝑟𝑖𝑠𝑒/g' {} +
    go fmt ./...
    # TODO md fmt

# --- Cluster commands ---

# Subnet of the k3d-fundament docker network. The default keeps it off 172.18.0.0/16,
# which Gardener's kind cluster reserves where both run, in the test-env VM
# (auto-allocation would grab it).
k3d_subnet := env("FUNDAMENT_K3D_SUBNET", "172.19.0.0/16")

# Ensure the k3d docker network exists with the k3d_subnet subnet; an existing network
# keeps the subnet it was created with.
_ensure-k3d-network:
    @docker network inspect k3d-fundament > /dev/null 2>&1 || docker network create --subnet={{ k3d_subnet }} k3d-fundament > /dev/null \
        || { echo "Could not create the k3d-fundament network on {{ k3d_subnet }}. If another network uses that range, set FUNDAMENT_K3D_SUBNET to a free subnet, e.g. 172.29.0.0/16." >&2; exit 1; }

# k3d starts a registry it creates on the runtime's `bridge` network, which Podman lacks
# (and reserves as a name). With Podman the registry runs as a plain container instead,
# under the name and on the network the config's registries.config mirror points at.
k3d_registry_image := "docker.io/library/registry:2"

# The local registries serve plain HTTP, which Docker allows for localhost and Podman only
# for registries listed as insecure. Podman also caps each container at 2048 processes,
# which a k3s node with all of Fundament's pods exceeds (Docker sets no cap). Restart the
# machine afterwards; the process cap applies to containers created after that, so the
# recipe fails when it changes anything, before cluster-create creates a container.
# The machine is the one behind the default connection, which k3d and the stand-in use.
# Configure the Podman machine for the local clusters
podman-machine-setup:
    #!/usr/bin/env bash
    set -euo pipefail
    {{ podman }} || { echo "docker is not Podman; nothing to set up." >&2; exit 0; }
    # Connections are named after their machine; a rootful one gets a -root suffix.
    machine=$(docker system connection list --format '{{{{ if .Default }}{{{{ .Name }}{{{{ end }}' | grep . | head -1 || true)
    machine=${machine%-root}
    docker machine inspect "$machine" > /dev/null 2>&1 \
        || { echo "No Podman machine behind the default connection; only Podman machines (macOS, Windows) are supported." >&2; exit 1; }
    run() { docker machine ssh "$machine" "$*"; }
    # write FILE CONTENT: write CONTENT to FILE when it differs.
    write() {
        if [ "$(run "cat $1 2>/dev/null" || true)" != "$2" ]; then
            echo "Writing $1"
            printf '%s\n' "$2" | run "sudo mkdir -p $(dirname "$1") && sudo tee $1 > /dev/null"
            changed=1
        fi
    }
    changed=0
    write /etc/containers/registries.conf.d/50-fundament-local.conf \
        "$(printf '[[registry]]\nlocation = "localhost:5111"\ninsecure = true\n\n[[registry]]\nlocation = "localhost:5112"\ninsecure = true')"
    write /etc/containers/containers.conf.d/50-fundament-local.conf \
        "$(printf '[containers]\npids_limit = 0')"
    if [ "$changed" = 1 ]; then
        echo "Restart Podman (podman machine stop $machine && podman machine start $machine) to apply this, then run the recipe again." >&2
        exit 1
    fi

# Create a local k3d cluster for development with local registry
cluster-create:
    #!/usr/bin/env bash
    set -e
    just _ensure-k3d-network
    # PowerShell never exports PWD, and Git Bash exports a POSIX path (/c/...) that Docker cannot mount.
    # To fix this we we pin an absolute forward-slash path `pwd -W` is a Git Bash extension; elsewhere it falls back to plain pwd.
    export PWD="$(pwd -W 2>/dev/null || pwd)"
    mkdir -p "$(dirname "${KUBECONFIG:-.}")"
    if {{ podman }}; then
        just podman-machine-setup
        # Podman does not restart unless-stopped containers after a machine restart.
        docker container exists registry.localhost \
            || docker run -d --name registry.localhost --network k3d-fundament \
                -p 127.0.0.1:5111:5000 --restart unless-stopped {{ k3d_registry_image }} > /dev/null
        docker start registry.localhost > /dev/null
        config=$(mktemp "${TMPDIR:-/tmp}/k3d-fundament.XXXXXX")
        trap 'rm -f "$config"' EXIT
        yq 'del(.registries.create)' deploy/k3d/config.yaml > "$config"
        k3d cluster create --config="$config"
    else
        k3d cluster create --config=deploy/k3d/config.yaml
    fi
    just setup-certs
    just setup-gateway

# Start the cluster (creates if it doesn't exist). On an existing cluster the certs and
# gateway are re-applied, so a cluster-create that failed halfway, or a change to
# deploy/k3d/gateway/, catches up.
cluster-start:
    #!/usr/bin/env bash
    set -e
    just _ensure-k3d-network
    if ! k3d cluster list fundament > /dev/null 2>&1; then
        just cluster-create
        exit 0
    fi
    # k3d fixes a cluster's volume mounts at create time. A cluster created before the
    # move to Envoy Gateway still mounts ingress-nginx and has no Gateway API CRDs, so
    # the chart's HTTPRoutes cannot deploy to it.
    if ! docker inspect k3d-fundament-server-0 | grep -q '/manifests/envoy-gateway.yaml'; then
        echo "This cluster predates the Envoy Gateway edge. Recreate it: just cluster-delete && just cluster-create" >&2
        exit 1
    fi
    # Port bindings are fixed at create time. A cluster created while its ports were
    # published on every address keeps them there until it is recreated.
    if docker inspect k3d-fundament-serverlb registry.localhost \
        --format '{{{{ range $p, $b := .HostConfig.PortBindings }}{{{{ range $b }}[{{{{ .HostIp }}]{{{{ end }}{{{{ end }}' 2>/dev/null \
        | grep -qE '\[(0\.0\.0\.0|::)?\]'; then
        echo "This cluster publishes its ports on every network address. Recreate it to bind them to loopback: just cluster-delete && just cluster-create; with a plugin sandbox, then just plugin-sandbox-kubeconfig && just plugins sandbox-catalog" >&2
        exit 1
    fi
    # k3d starts only the containers it created; with Podman the registry is not one of them.
    if {{ podman }} && docker container exists registry.localhost; then
        docker start registry.localhost > /dev/null
    fi
    k3d cluster start fundament
    # k3d writes the context only at create; merge adds a missing entry and refreshes the
    # API port, which changes on restart.
    mkdir -p "$(dirname "${KUBECONFIG:-.}")"
    k3d kubeconfig merge fundament --kubeconfig-merge-default --kubeconfig-switch-context > /dev/null
    kubectl --context k3d-fundament get clusterissuer mkcert-local > /dev/null 2>&1 || just setup-certs
    just setup-gateway

# Stop the cluster without deleting it
cluster-stop:
    k3d cluster stop fundament

# The sandbox-catalog relays and the plugin serverlb (attached by plugin-sandbox-kubeconfig) stay on
# k3d-fundament and block its removal.
# Delete the local k3d cluster and registry
cluster-delete:
    k3d cluster delete fundament
    @k3d registry delete registry.localhost 2>/dev/null || true
    @docker rm -f registry.localhost > /dev/null 2>&1 || true
    @docker rm -f fun-catalog-relay fun-authn-relay > /dev/null 2>&1 || true
    @docker network disconnect -f k3d-fundament k3d-fundament-plugin-serverlb > /dev/null 2>&1 || true
    @docker network rm k3d-fundament 2>/dev/null || true

# Install mkcert CA as a cert-manager ClusterIssuer for local HTTPS
setup-certs:
    #!/usr/bin/env bash
    set -e
    which mkcert > /dev/null 2>&1 || { echo "mkcert not installed. Run: mise install"; exit 1; }
    which certutil > /dev/null 2>&1 || { echo "certutil not installed. See docs/developer/fundament/getting-started.md for installation instructions."; exit 1; }
    TRUST_STORES=system,nss mkcert -install
    echo "Waiting for cert-manager to become available..."
    just _wait-helm-deployments cert-manager cert-manager cert-manager-webhook
    echo "Waiting for cert-manager webhook to be ready..."
    # On Windows the path mkcert returns is mangled and the file cannot be opened.
    # Normalise to forward slashes for Windows; a no-op on Linux and macOS.
    CAROOT="$(mkcert -CAROOT | tr '\\' '/')"
    for i in $(seq 1 12); do
        helm upgrade --install mkcert-setup charts/mkcert-setup \
            --kube-context k3d-fundament \
            --namespace cert-manager \
            --set-file ca.cert="$CAROOT/rootCA.pem" \
            --set-file ca.key="$CAROOT/rootCA-key.pem" && break
        [ "$i" -eq 12 ] && { echo "cert-manager webhook did not become ready in time"; exit 1; }
        echo "Webhook not ready yet, retrying in 5s... ($i/12)"
        sleep 5
    done

# Apply the local Envoy Gateway edge (GatewayClass, Gateway, wildcard Certificate)
setup-gateway:
    #!/usr/bin/env bash
    set -e
    echo "Waiting for Envoy Gateway to become available..."
    # The chart installs its CRDs before the Deployment, so they exist once it does.
    just _wait-helm-deployments envoy-gateway-system envoy-gateway
    kubectl --context k3d-fundament wait --for=condition=Established --timeout=60s \
        crd/gateways.gateway.networking.k8s.io \
        crd/backendtrafficpolicies.gateway.envoyproxy.io \
        crd/clienttrafficpolicies.gateway.envoyproxy.io
    kubectl --context k3d-fundament apply -k deploy/k3d/gateway
    echo "Waiting for the wildcard certificate and the Gateway..."
    kubectl --context k3d-fundament wait --for=condition=Ready certificate/fundament-local -n gateway --timeout=120s
    kubectl --context k3d-fundament wait --for=condition=Programmed gateway/fundament-local -n gateway --timeout=300s

# Wait until k3s's helm-install Job has created the given Deployments, then until they are
# Available. `kubectl wait` errors at once on a resource that does not exist yet instead of
# polling, and k3s creates the namespace well before the Deployments.
_wait-helm-deployments namespace +deployments:
    #!/usr/bin/env bash
    set -e
    deadline=$(( $(date +%s) + 120 ))
    until kubectl --context k3d-fundament get deployment {{ deployments }} -n {{ namespace }} > /dev/null 2>&1; do
        [ "$(date +%s)" -ge "$deadline" ] && { echo "Timed out waiting for deployments in {{ namespace }}: {{ deployments }}"; exit 1; }
        sleep 5
    done
    kubectl --context k3d-fundament wait --for=condition=Available -n {{ namespace }} --timeout=300s \
        $(printf 'deployment/%s ' {{ deployments }})

# --- Deployment commands ---

# Deploy to local k3d cluster and redeploy on every file change; each deploy resets the databases
dev *flags:
    skaffold dev --kube-context k3d-fundament --profile env-local --default-repo=localhost:5111 --cleanup=false {{ flags }}

# Like dev, but hot-reloads everything, or only the given projects: console, marketplace, dcim (FUNDAMENT_DEV_DISABLED_HOTRELOAD=<deployments> excludes some)
[positional-arguments]
dev-hotreload *projects_and_flags:
    #!/usr/bin/env bash
    set -euo pipefail

    # Projects come first; everything from the first flag on goes to skaffold
    selected=""
    while [ $# -gt 0 ] && [[ "$1" != -* ]]; do
        case "$1" in
            # dcim-authn-api: --watch-image matches substrings, so authn-api watches it too, and
            # without hot reload an edit to common/ would redeploy and reset the databases
            console) selected+=" console-frontend organization-api authn-api dcim-authn-api authz-worker cluster-worker
                kube-api-proxy plugin-proxy marketplace-catalog-api platform-public-api" ;;
            marketplace) selected+=" marketplace-frontend marketplace-registry-frontend marketplace-admin-frontend
                marketplace-catalog-api marketplace-registry-api marketplace-admin-api
                authn-api dcim-authn-api organization-api" ;;
            dcim) selected+=" dcim-frontend dcim-api dcim-authn-api platform-admin-api" ;;
            *) echo "dev-hotreload: unknown project '$1'; use console, marketplace or dcim" >&2; exit 1 ;;
        esac
        shift
    done

    # The images the hotreload profile patches, named by the artifact index in each patch path
    images=$(yq '.build.artifacts as $a | [.profiles[] | select(.name == "hotreload").patches[].path
        | select(test("^/build/artifacts/")) | sub("^/build/artifacts/([0-9]+)/.*"; "${1}") | to_number]
        | unique | .[] as $i | $a[$i].image' skaffold.yaml)

    # Split on commas and whitespace, so "a, b" and a trailing comma work too;
    # set -f keeps a "*" from expanding to file names
    set -f
    disabled=" "
    disabled_list=${FUNDAMENT_DEV_DISABLED_HOTRELOAD:-}
    for name in ${disabled_list//,/ }; do
        disabled+="$name "
    done
    for name in $selected $disabled; do
        if ! grep -qxF -- "$name" <<< "$images"; then
            printf 'dev-hotreload: %s is not hot-reloaded; use one of:\n%s\n' "$name" "$images" >&2
            exit 1
        fi
    done

    selected=" $(echo $selected) "
    on="" off=""
    for name in $images; do
        if [[ "$disabled" == *" $name "* ]] || [[ "$selected" != "  " && "$selected" != *" $name "* ]]; then
            off="${off:+$off,}$name"
        else
            on="${on:+$on,}$name"
        fi
    done

    if [ "$selected" != "  " ]; then
        # Ignore edits to the other images: each would redeploy, which resets the databases
        set -- --watch-image "db-migrations${on:+,$on}" "$@"
        # --watch-image matches substrings, so authn-api also watches dcim-authn-api
        for o in ${off//,/ }; do
            for w in db-migrations ${on//,/ }; do
                if [[ "$o" == *"$w"* ]]; then
                    echo "dev-hotreload: warning: $o stays watched through $w; its edits redeploy and reset the databases" >&2
                    break
                fi
            done
        done
    fi

    config=skaffold.yaml
    if [ -n "$off" ]; then
        # Drop the hotreload patches of the images that are off
        config=skaffold.dev-hotreload.yaml
        OFF="$off" yq '.build.artifacts as $a | (strenv(OFF) | split(",")) as $off
            | (.profiles[] | select(.name == "hotreload").patches) |= map(select(((.path | capture("^/build/artifacts/(?P<i>[0-9]+)/")
            | $a[.i | to_number].image) // "") as $img | $off | any_c(. == $img) | not))' \
            skaffold.yaml > "$config"
        if [[ ",$off," == *,kube-api-proxy,* ]]; then
            # Its production image keeps the read-only filesystem that values-hotreload.yaml turns off
            yq -i '.deploy.helm.releases[0].setValues["kubeApiProxy.readOnlyRootFilesystem"] = "true"' "$config"
        fi
    fi
    just dev --filename "$config" --profile hotreload "$@"

# Deploy with hot-reload and kube-api-proxy debugger (dlv on localhost:2345)
dev-debug:
    #!/usr/bin/env bash
    set -e
    # Wait for the deployment to be ready, then keep port-forwarding 2345 in the background.
    # Restart the forward if the pod restarts (air rebuild).
    (while true; do
        kubectl --context k3d-fundament wait --for=condition=available --timeout=120s deployment/kube-api-proxy -n fundament >/dev/null 2>&1 || true
        kubectl --context k3d-fundament port-forward -n fundament deployment/kube-api-proxy 2345:2345 >/dev/null 2>&1 || true
        sleep 2
    done) &
    PF_PID=$!
    trap "kill $PF_PID 2>/dev/null" EXIT
    just dev --profile hotreload --profile debug

# Deploy to an environment (e.g. local, production)
deploy env:
    skaffold run --profile env-{{ env }}

# --- Docs commands ---

# Run the docs dev server; edits under docs/ show up while it runs
docs-dev: _docs-not-running
    #!/usr/bin/env bash
    set -e
    cd docs-frontend
    bun install
    node scripts/sync-docs.mjs
    node scripts/sync-docs.mjs --watch &
    trap 'kill $! 2>/dev/null' EXIT
    bun start

# Sync docs/ and build the docs site; fails on broken links
docs-build: _docs-not-running
    cd docs-frontend && bun install --frozen-lockfile && node scripts/sync-docs.mjs && bun run build

# Build the docs site and additionally verify external http(s) links
docs-build-external: _docs-not-running
    cd docs-frontend && bun install --frozen-lockfile && node scripts/sync-docs.mjs && DOCS_CHECK_EXTERNAL=1 bun run build

# The docs recipes rewrite docs-frontend's content, which breaks a dev server that
# is already running from it. Skipped where lsof is missing (Git Bash on Windows).
_docs-not-running:
    #!/usr/bin/env bash
    command -v lsof > /dev/null || exit 0
    pid=$(lsof -nP -t -iTCP:4321 -sTCP:LISTEN 2>/dev/null | head -1)
    if [ -n "$pid" ]; then
        echo "A docs server is already running on http://localhost:4321 (pid $pid)."
        echo "Use that one, or stop it first: kill $pid"
        exit 1
    fi

# Create/update the Secret plugin-proxy uses to reach the k3d-fundament-plugin
# sandbox cluster. Bridges the two k3d Docker networks (each cluster runs on
# its own by default) by connecting the plugin cluster's serverlb container to
# the main cluster's network, then rewrites the kubeconfig's server URL to
# that in-network IP so plugin-proxy pods can dial it. Idempotent.
plugin-sandbox-kubeconfig:
    #!/usr/bin/env bash
    set -euo pipefail
    KUBECONFIG_TMP=$(mktemp)
    trap 'rm -f "$KUBECONFIG_TMP"' EXIT
    k3d kubeconfig get fundament-plugin > "$KUBECONFIG_TMP"

    # Attach the plugin cluster's serverlb to the main cluster's Docker
    # network (no-op if already connected) so its container IP is reachable
    # from plugin-proxy pods.
    docker network connect k3d-fundament k3d-fundament-plugin-serverlb 2>/dev/null || true

    # Get the IP the plugin serverlb now holds on k3d-fundament. The k3s API
    # server listens on port 6443 inside the container regardless of any host
    # port mapping.
    ip=$(docker inspect k3d-fundament-plugin-serverlb \
        --format '{{{{ (index .NetworkSettings.Networks "k3d-fundament").IPAddress }}')
    if [ -z "$ip" ]; then
        echo "Error: could not resolve k3d-fundament-plugin-serverlb IP on k3d-fundament network"
        exit 1
    fi
    echo "- plugin sandbox reachable at https://${ip}:6443 from k3d-fundament pods"

    # Replace the host-side server URL (https://HOST:PORT) with the
    # in-network address (https://IP:6443).
    sed -i.bak -E "s|server: https://[^/:]+:[0-9]+|server: https://${ip}:6443|" "$KUBECONFIG_TMP"
    rm -f "${KUBECONFIG_TMP}.bak"
    grep -q "server: https://${ip}:6443" "$KUBECONFIG_TMP" \
        || { echo "Error: the sandbox kubeconfig has no server URL to rewrite" >&2; exit 1; }

    # Skip TLS verification — k3d's server cert doesn't cover the in-network
    # IP. Local-dev shortcut; production uses proper cluster CAs via Gardener.
    # Delete any certificate-authority-data line and add insecure-skip-tls-verify
    # right after the server line (a stable anchor regardless of yaml indent).
    sed -i.bak -E '/^[[:space:]]*certificate-authority-data:/d' "$KUBECONFIG_TMP"
    sed -i.bak -E 's|^([[:space:]]*)server: (.*)|\1server: \2\n\1insecure-skip-tls-verify: true|' "$KUBECONFIG_TMP"
    rm -f "${KUBECONFIG_TMP}.bak"
    kubectl --context k3d-fundament -n fundament create secret generic plugin-sandbox-kubeconfig \
        --from-file=kubeconfig="$KUBECONFIG_TMP" \
        --dry-run=client -o yaml | \
        kubectl --context k3d-fundament apply -f -

    # The FUN-17 "user half" runs a SubjectAccessReview on the sandbox for the
    # caller's per-user SA (system:serviceaccount:fundament-system:fundament-<id>).
    # On real clusters cluster-worker provisions those SAs and their RBAC, but
    # it is disabled in the sandbox — so grant the whole fundament-system SA
    # group cluster-admin here, otherwise every plugin request 403s. Sandbox
    # only; production relies on Gardener + per-user RBAC.
    kubectl --context k3d-fundament-plugin create clusterrolebinding fundament-sandbox-user-access \
        --clusterrole=cluster-admin \
        --group=system:serviceaccounts:fundament-system \
        --dry-run=client -o yaml | \
        kubectl --context k3d-fundament-plugin apply -f -

    # kube-api-proxy lists a user's namespaces as their SA plus this group (project
    # lists, namespace pickers); cluster-worker grants it on real clusters.
    kubectl --context k3d-fundament-plugin create clusterrole fundament:namespace-lister \
        --verb=get,list,watch --resource=namespaces \
        --dry-run=client -o yaml | \
        kubectl --context k3d-fundament-plugin apply -f -
    kubectl --context k3d-fundament-plugin create clusterrolebinding fundament:namespace-lister \
        --clusterrole=fundament:namespace-lister \
        --group=fundament:namespace-listers \
        --dry-run=client -o yaml | \
        kubectl --context k3d-fundament-plugin apply -f -

    # All four consumers read the Secret only at startup, and Reloader does not reliably pick
    # this one up, so restart them here rather than leave a Secret that has no effect.
    echo "- restarting plugin-proxy, kube-api-proxy, authn-api and cluster-worker to pick the Secret up"
    kubectl --context k3d-fundament -n fundament rollout restart \
        deployment/plugin-proxy deployment/kube-api-proxy deployment/authn-api deployment/cluster-worker > /dev/null
    kubectl --context k3d-fundament -n fundament rollout status deployment/cluster-worker --timeout=180s > /dev/null
    kubectl --context k3d-fundament -n fundament rollout status deployment/kube-api-proxy --timeout=180s > /dev/null

    # The console refuses a plugin install unless the cluster reports RUNNING, which
    # organization-api derives from tenant.clusters.shoot_status = 'ready'. Locally there is
    # no Gardener to set it, so the seeded row stays NULL and the cluster shows as
    # provisioning forever. Every cluster id routes to the sandbox here (see
    # kube-api-proxy/pkg/kube/sandbox_proxy.go), so the sandbox just wired up is what those
    # rows stand for — which makes this the point where "ready" becomes true. A db.reset
    # clears it again, and re-running this recipe is already the documented step after one.
    #
    # After the restart: cluster-worker's startup status sweep finds no shoot for the seeded
    # cluster in mock Gardener and sets it back to pending. Its pod is Ready once the sweep
    # has queued the checks, not once they ran, so mark it ready until it stays that way on
    # two reads 5 seconds apart; the mock answers a queued check right away.
    # The next sweep (30 minutes) still flips it back; mock Gardener has no shoot for it.
    echo "- marking the local cluster(s) ready so the console allows plugin installs"
    psql_fundament() {
        kubectl --context k3d-fundament -n fundament exec db-1 -c postgres -- \
            psql -U postgres -d fundament -qtAc "$1"
    }
    not_ready() {
        psql_fundament "SELECT count(*) FROM tenant.clusters \
            WHERE deleted IS NULL AND shoot_status IS DISTINCT FROM 'ready';"
    }
    marked=false
    for i in $(seq 1 6); do
        psql_fundament "UPDATE tenant.clusters SET shoot_status = 'ready', shoot_status_updated = now() \
            WHERE deleted IS NULL AND shoot_status IS DISTINCT FROM 'ready';" > /dev/null || break
        sleep 5
        [ "$(not_ready)" = "0" ] || continue
        sleep 5
        if [ "$(not_ready)" = "0" ]; then
            marked=true
            break
        fi
    done
    if [ "$marked" != true ]; then
        echo "  (could not mark the cluster(s) ready — the console will still show provisioning)" >&2
    fi

    # Confirm the new pod actually switched off the in-memory mock. `rollout status`
    # returns slightly before the logs are attached, so poll rather than read once.
    for i in $(seq 1 30); do
        if kubectl --context k3d-fundament -n fundament logs deployment/kube-api-proxy 2>/dev/null \
            | grep -q "plugin sandbox cluster"; then
            echo "- kube-api-proxy is proxying to the sandbox (mock disabled)"
            exit 0
        fi
        sleep 2
    done
    echo "kube-api-proxy did not report the sandbox proxy; check: kubectl -n fundament logs deployment/kube-api-proxy" >&2
    exit 1

# Delete deployment, can also be used to remove the deployment created by `just dev`.
undeploy env:
    skaffold delete --profile env-{{ env }}

# View logs from all pods
logs:
    kubectl --context k3d-fundament logs -n fundament -l app.kubernetes.io/instance=fundament --all-containers -f

# Open a shell to the PostgreSQL database
db-shell:
    #!/usr/bin/env bash
    set -euo pipefail
    PASSWORD=$(kubectl --context k3d-fundament get secret -n fundament db-fun-operator -o jsonpath='{.data.password}' |  {{ if os() == "macos" { "base64 -D" } else { "base64 -d" } }})
    kubectl --context k3d-fundament exec -it -n fundament db-1 -- env PGPASSWORD="$PASSWORD" psql -h localhost -U fun_operator -d fundament

generate:
    cd db && trek generate --stdout
    go generate -x ./...
    cd console-frontend && buf generate
    cd console-frontend && bunx openapi-ts
    cd e2e && buf generate
    cd dcim-frontend && buf generate
    cd marketplace-frontend && buf generate
    just terraform-provider::docs
    just fmt

# Lint all Go code
lint:
    golangci-lint run --new-from-rev $(git rev-parse origin/master) ./...

# buf workspaces that hold the protobuf contracts. The buf.yaml files in the
# frontends only drive code generation from these same modules.
buf_workspaces := ". authn-api/pkg/proto dcim-api/pkg/proto dcim-authn-api/pkg/proto organization-api/pkg/proto platform-api/pkg/proto plugin-proxy/pkg/proto plugin-sdk/pluginruntime/metadata/proto"

# Lint the protobuf contracts
buf-lint:
    #!/usr/bin/env bash
    set -euo pipefail
    status=0
    for dir in {{ buf_workspaces }}; do
        echo "buf lint: $dir"
        (cd "$dir" && buf lint) || status=1
    done
    exit $status

# Check the protobuf contracts for breaking changes against a git revision
buf-breaking against="origin/master":
    #!/usr/bin/env bash
    set -euo pipefail
    base=$(mktemp -d)
    trap 'rm -rf "$base"' EXIT
    against={{ quote(against) }}
    git archive "$against" | tar -x -C "$base"
    status=0
    for dir in {{ buf_workspaces }}; do
        if [ ! -f "$base/$dir/buf.yaml" ]; then
            echo "buf breaking: $dir is new since $against, nothing to compare"
            continue
        fi
        echo "buf breaking: $dir"
        (cd "$dir" && buf breaking --against "$base/$dir") || status=1
    done
    exit $status

# Apply the go fix modernizers; CI runs the same command with -diff
fix:
    go fix -omitzero=false -embedlit=false ./...

# Run funops against the local development instance/database
funops *args:
    #!/usr/bin/env bash
    set -euo pipefail
    PASSWORD=$(kubectl --context k3d-fundament get secret -n fundament db-fun-operator -o jsonpath='{.data.password}' | {{ if os() == "macos" { "base64 -D" } else { "base64 -d" } }})
    DATABASE_URL="postgresql://fun_operator:${PASSWORD}@localhost:54328/fundament" go run ./funops/cmd/funops {{ args }}

# Run functl CLI
[positional-arguments]
functl *args:
    #!/usr/bin/env bash
    exec go run ./functl/cmd/functl "$@"
