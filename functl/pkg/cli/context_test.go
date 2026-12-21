package cli

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	authnv1 "github.com/fundament-oss/fundament/authn-api/pkg/proto/gen/authn/v1"
	"github.com/fundament-oss/fundament/authn-api/pkg/proto/gen/authn/v1/authnv1connect"
	"github.com/fundament-oss/fundament/common/discovery"
	"github.com/fundament-oss/fundament/functl/pkg/config"
	organizationv1 "github.com/fundament-oss/fundament/organization-api/pkg/proto/gen/v1"
	"github.com/fundament-oss/fundament/organization-api/pkg/proto/gen/v1/organizationv1connect"
)

// fakeInstallation is a Fundament installation on a loopback URL: it serves
// its discovery document, exchanges only its own API key, and names itself as
// the user and the organization, so a test can tell which installation a
// command reached and with which key.
type fakeInstallation struct {
	name, key, url string
}

type fakeAuthn struct {
	authnv1connect.UnimplementedAuthnServiceHandler
	name string
}

func (f fakeAuthn) GetUserInfo(context.Context, *authnv1.GetUserInfoRequest) (*authnv1.GetUserInfoResponse, error) {
	return authnv1.GetUserInfoResponse_builder{User: authnv1.User_builder{
		Id: "user-" + f.name, Name: f.name, OrganizationIds: []string{"org-" + f.name},
	}.Build()}.Build(), nil
}

type fakeOrganizations struct {
	organizationv1connect.UnimplementedOrganizationServiceHandler
	name string
}

func (f fakeOrganizations) ListOrganizations(context.Context, *organizationv1.ListOrganizationsRequest) (*organizationv1.ListOrganizationsResponse, error) {
	return organizationv1.ListOrganizationsResponse_builder{Organizations: []*organizationv1.Organization{
		organizationv1.Organization_builder{Id: "org-" + f.name, Name: f.name}.Build(),
	}}.Build(), nil
}

func newFakeInstallation(t *testing.T, name string) *fakeInstallation {
	t.Helper()
	inst := &fakeInstallation{name: name, key: "fun_" + name}

	mux := http.NewServeMux()
	mux.HandleFunc(discovery.Path, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"issuer": %q, "organization_api": %q, "authn_api": %q}`, inst.url, inst.url, inst.url)
	})
	tokenPath, tokenHandler := authnv1connect.NewTokenServiceHandler(fakeTokenService{})
	mux.Handle(tokenPath, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+inst.key {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		tokenHandler.ServeHTTP(w, r)
	}))
	mux.Handle(authnv1connect.NewAuthnServiceHandler(fakeAuthn{name: name}))
	mux.Handle(organizationv1connect.NewOrganizationServiceHandler(fakeOrganizations{name: name}))

	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	inst.url = server.URL
	return inst
}

// load selects the installation as main does, from flagURL and the
// environment.
func load(t *testing.T, flagURL string) *Context {
	t.Helper()
	cfg, err := config.Load(flagURL)
	require.NoError(t, err)
	return &Context{Output: OutputTable, Config: cfg}
}

func login(t *testing.T, flagURL, key string) {
	t.Helper()
	require.NoError(t, (&AuthLoginCmd{APIKey: key}).Run(load(t, flagURL)))
}

func readFiles(t *testing.T) (*config.File, *config.Credentials) {
	t.Helper()
	file, creds, err := config.Read()
	require.NoError(t, err)
	return file, creds
}

// twoInstallations logs in to two fake installations, b last (so b is current).
// Their URLs have random ports, so either may sort first in a context list.
func twoInstallations(t *testing.T) (a, b *fakeInstallation) {
	t.Helper()
	isolateConfig(t)
	a = newFakeInstallation(t, "a")
	b = newFakeInstallation(t, "b")
	login(t, a.url, a.key)
	login(t, b.url, b.key)
	return a, b
}

func TestAuthLogin_NewURLCreatesTheContextAndMakesItCurrent(t *testing.T) {
	a, b := twoInstallations(t)

	file, creds := readFiles(t)
	assert.ElementsMatch(t, []string{a.url, b.url}, file.ContextURLs())
	assert.Equal(t, b.url, file.Current)
	assert.Equal(t, a.key, creds.APIKeys[a.url])
	assert.Equal(t, b.key, creds.APIKeys[b.url])
}

func TestAuthLogin_PlainLoginUsesTheSelectedContext(t *testing.T) {
	a, b := twoInstallations(t)

	// No --url: the current context, b, gets the new key.
	b.key = "fun_b2"
	login(t, "", b.key)
	// FUNCTL_URL selects a, which gets the key; it lasts only as long as the
	// environment, so b stays current.
	t.Setenv(config.EnvURL, a.url)
	a.key = "fun_a2"
	login(t, "", a.key)

	file, creds := readFiles(t)
	assert.Equal(t, b.url, file.Current)
	assert.Equal(t, "fun_a2", creds.APIKeys[a.url])
	assert.Equal(t, "fun_b2", creds.APIKeys[b.url])
}

func TestAuthLogin_RejectedKeyIsNotStored(t *testing.T) {
	isolateConfig(t)
	a := newFakeInstallation(t, "a")

	err := (&AuthLoginCmd{APIKey: "fun_wrong"}).Run(load(t, a.url))
	require.ErrorContains(t, err, "invalid API key")

	file, creds := readFiles(t)
	assert.Empty(t, file.Contexts)
	assert.Empty(t, creds.APIKeys)
}

func TestAuthLogout_LeavesOtherKeys(t *testing.T) {
	a, b := twoInstallations(t)

	require.NoError(t, (&AuthLogoutCmd{}).Run(load(t, "")))

	file, creds := readFiles(t)
	assert.NotContains(t, creds.APIKeys, b.url, "the selected context's key is gone")
	assert.Equal(t, a.key, creds.APIKeys[a.url])
	assert.Contains(t, file.Contexts, b.url, "the context itself stays")
}

func TestAuthStatus_NamesTheInstallation(t *testing.T) {
	a, _ := twoInstallations(t)

	var out bytes.Buffer
	ctx := load(t, a.url)
	ctx.Output = OutputJSON
	require.NoError(t, (&AuthStatusCmd{}).run(ctx, &out))
	got := decode(t, out.String())
	assert.Equal(t, true, got["authenticated"])
	assert.Equal(t, a.url, got["url"])
	assert.Equal(t, "a", got["user_name"])

	out.Reset()
	ctx.Output = OutputTable
	require.NoError(t, (&AuthStatusCmd{}).run(ctx, &out))
	assert.Contains(t, out.String(), "Installation:      "+a.url+"\n")
}

func TestOneCommandAgainstAnotherInstallation(t *testing.T) {
	a, b := twoInstallations(t)

	ctx := load(t, a.url)
	apiClient, err := NewClientFromConfig(ctx)
	require.NoError(t, err)
	resp, err := apiClient.Organizations().ListOrganizations(t.Context(), organizationv1.ListOrganizationsRequest_builder{}.Build())
	require.NoError(t, err, "a's key is accepted by a")
	assert.Equal(t, "org-a", resp.GetOrganizations()[0].GetId())

	file, _ := readFiles(t)
	assert.Equal(t, b.url, file.Current, "--url does not change the current context")
}

func TestOrgSet_SavesUnderTheSelectedContext(t *testing.T) {
	a, b := twoInstallations(t)
	require.NoError(t, (&OrgSetCmd{OrgID: "org-b"}).Run(load(t, "")))

	t.Setenv(config.EnvURL, a.url)
	require.NoError(t, (&OrgSetCmd{OrgID: "org-a"}).Run(load(t, "")))

	file, _ := readFiles(t)
	assert.Equal(t, "org-a", file.Contexts[a.url].Organization, "FUNCTL_URL's context gets the organization")
	assert.Equal(t, "org-b", file.Contexts[b.url].Organization, "the other context keeps its own")

	require.NoError(t, (&OrgUnsetCmd{}).Run(load(t, "")))
	file, _ = readFiles(t)
	assert.Empty(t, file.Contexts[a.url].Organization)
	assert.Equal(t, "org-b", file.Contexts[b.url].Organization)
}

func TestContextList(t *testing.T) {
	a, b := twoInstallations(t)
	require.NoError(t, (&OrgSetCmd{OrgID: "org-a"}).Run(load(t, a.url)))
	require.NoError(t, (&AuthLogoutCmd{}).Run(load(t, a.url)))

	// The list is sorted by URL; the ports decide which comes first.
	rowA := fmt.Sprintf("         %s  org-a         no\n", a.url)
	rowB := fmt.Sprintf("*        %s                yes\n", b.url)
	jsonA := fmt.Sprintf(`{"url": %q, "current": false, "organization": "org-a", "api_key_stored": false}`, a.url)
	jsonB := fmt.Sprintf(`{"url": %q, "current": true, "organization": "", "api_key_stored": true}`, b.url)
	if b.url < a.url {
		rowA, rowB = rowB, rowA
		jsonA, jsonB = jsonB, jsonA
	}

	var stdout, stderr bytes.Buffer
	require.NoError(t, (&ContextListCmd{}).run(load(t, ""), &stdout, &stderr))
	assert.Equal(t, "CURRENT  URL"+pad(len(a.url)-len("URL"))+"  ORGANIZATION  API KEY\n"+rowA+rowB, stdout.String())
	assert.Empty(t, stderr.String())

	stdout.Reset()
	ctx := load(t, "")
	ctx.Output = OutputJSON
	require.NoError(t, (&ContextListCmd{}).run(ctx, &stdout, &stderr))
	assert.JSONEq(t, "["+jsonA+","+jsonB+"]", stdout.String())
}

func pad(n int) string { return fmt.Sprintf("%*s", n, "") }

func TestContextUse(t *testing.T) {
	a, _ := twoInstallations(t)

	var stdout, stderr bytes.Buffer
	require.NoError(t, (&ContextUseCmd{URL: a.url + "/"}).run(load(t, ""), &stdout, &stderr))
	file, _ := readFiles(t)
	assert.Equal(t, a.url, file.Current, "the URL is matched in canonical form")
	assert.Empty(t, stderr.String())
}

func TestContextUse_UnknownURLIsRefused(t *testing.T) {
	_, b := twoInstallations(t)

	var stdout, stderr bytes.Buffer
	err := (&ContextUseCmd{URL: "https://other.example"}).run(load(t, ""), &stdout, &stderr)
	require.EqualError(t, err, "no context for https://other.example: run functl auth login --url https://other.example")
	file, _ := readFiles(t)
	assert.Equal(t, b.url, file.Current)
}

func TestContextRemove_CurrentClearsCurrent(t *testing.T) {
	a, b := twoInstallations(t)

	var stdout bytes.Buffer
	require.NoError(t, (&ContextRemoveCmd{URL: b.url}).run(load(t, ""), &stdout))
	file, creds := readFiles(t)
	assert.Empty(t, file.Current)
	assert.Equal(t, []string{a.url}, file.ContextURLs())
	assert.NotContains(t, creds.APIKeys, b.url)
	assert.Contains(t, stdout.String(), "Selected installation: none")
}

func TestContextRemove_OtherKeepsCurrent(t *testing.T) {
	a, b := twoInstallations(t)

	var stdout bytes.Buffer
	require.NoError(t, (&ContextRemoveCmd{URL: a.url}).run(load(t, ""), &stdout))
	file, _ := readFiles(t)
	assert.Equal(t, b.url, file.Current)
	assert.Contains(t, stdout.String(), "Selected installation: "+b.url)
}

func TestContext_OverrideWarnings(t *testing.T) {
	a, b := twoInstallations(t)

	tests := map[string]struct {
		flag, env string
		wantWarn  string
	}{
		"FUNCTL_URL":      {env: a.url, wantWarn: "Warning: FUNCTL_URL selects " + a.url + ", so commands here do not use the current context " + b.url + ".\n"},
		"--url":           {flag: a.url, wantWarn: "Warning: --url selects " + a.url + ", so commands here do not use the current context " + b.url + ".\n"},
		"same as current": {env: b.url},
		"no override":     {},
	}
	for name, tc := range tests {
		t.Run(name, func(t *testing.T) {
			t.Setenv(config.EnvURL, tc.env)

			var stdout, stderr bytes.Buffer
			require.NoError(t, (&ContextListCmd{}).run(load(t, tc.flag), &stdout, &stderr))
			assert.Equal(t, tc.wantWarn, stderr.String(), "list")

			stderr.Reset()
			require.NoError(t, (&ContextUseCmd{URL: b.url}).run(load(t, tc.flag), &stdout, &stderr))
			assert.Equal(t, tc.wantWarn, stderr.String(), "use")
		})
	}
}

// review finding 11: a full URL never matches a stored context by part.
func TestFullURLsMatchExactly(t *testing.T) {
	isolateConfig(t)
	require.NoError(t, config.Update(func(file *config.File, creds *config.Credentials) error {
		file.Context("https://fundament.localhost:8443")
		creds.APIKeys["https://fundament.localhost:8443"] = "fun_local"
		return nil
	}))

	tests := map[string]struct {
		input      string
		wantURL    string
		hasContext bool
	}{
		"other port":    {"https://fundament.localhost", "https://fundament.localhost", false},
		"same URL":      {"https://fundament.localhost:8443", "https://fundament.localhost:8443", true},
		"written apart": {"HTTPS://Fundament.Localhost:8443/", "https://fundament.localhost:8443", true},
	}
	for name, tc := range tests {
		t.Run(name, func(t *testing.T) {
			ctx := load(t, tc.input)
			assert.Equal(t, tc.wantURL, ctx.Config.URL)
			assert.Equal(t, tc.hasContext, ctx.Config.HasContext)
			if !tc.hasContext {
				assert.Empty(t, ctx.Config.APIKey, "the :8443 key is not used")
			}
		})
	}
}

// review finding 7: kubectl shows the stderr of `cluster token`, so a missing
// context names the login command for the kubeconfig's URL.
func TestClusterToken_MissingContextNamesTheLogin(t *testing.T) {
	_, _ = twoInstallations(t)
	t.Setenv(config.EnvURL, "https://fundament-poc.nl")

	err := (&ClusterTokenCmd{ClusterID: "c"}).Run(load(t, ""))
	require.EqualError(t, err, "no context for https://fundament-poc.nl: run functl auth login --url https://fundament-poc.nl")
}

func TestContextList_ContextWrittenByHandWithNothingUnderIt(t *testing.T) {
	dir := isolateConfig(t)
	require.NoError(t, os.WriteFile(filepath.Join(dir, "config.yaml"), []byte("version: 2\ncontexts:\n  https://a.example:\n"), 0o600))

	_, err := config.Load("")
	require.ErrorIs(t, err, config.ErrNoInstallation)

	// What main passes to a command that needs no installation.
	noneSelected := &Context{Output: OutputTable, Config: &config.Config{}}
	var stdout, stderr bytes.Buffer
	require.NoError(t, (&ContextListCmd{}).run(noneSelected, &stdout, &stderr))
	assert.Equal(t, ""+
		"CURRENT  URL                ORGANIZATION  API KEY\n"+
		"         https://a.example                no\n", stdout.String())

	stdout.Reset()
	require.NoError(t, (&ContextUseCmd{URL: "https://a.example"}).run(noneSelected, &stdout, &stderr))
	assert.Equal(t, "Current context: https://a.example\n", stdout.String())
	assert.Empty(t, stderr.String())
}

// port is the short form of a fake installation: its URL's port, which no
// other loopback URL in the test shares.
func port(inst *fakeInstallation) string {
	return inst.url[strings.LastIndex(inst.url, ":")+1:]
}

func TestShortForms_OneMatch(t *testing.T) {
	a, b := twoInstallations(t)

	var stdout, stderr bytes.Buffer
	require.NoError(t, (&ContextUseCmd{URL: port(a)}).run(load(t, ""), &stdout, &stderr))
	file, _ := readFiles(t)
	assert.Equal(t, a.url, file.Current, "context use")

	ctx := load(t, port(b))
	assert.Equal(t, b.url, ctx.Config.URL, "--url")
	assert.Equal(t, b.key, ctx.Config.APIKey)

	b.key = "fun_b2"
	login(t, port(b), b.key)
	_, creds := readFiles(t)
	assert.Equal(t, "fun_b2", creds.APIKeys[b.url], "auth login --url for a known context")

	require.NoError(t, (&ContextRemoveCmd{URL: port(a)}).run(load(t, ""), &stdout))
	file, _ = readFiles(t)
	assert.Equal(t, []string{b.url}, file.ContextURLs(), "context remove")
}

func TestShortForms_SeveralMatchesChangeNothing(t *testing.T) {
	a, b := twoInstallations(t)

	var stdout, stderr bytes.Buffer
	err := (&ContextUseCmd{URL: "127.0.0.1"}).run(load(t, ""), &stdout, &stderr)
	require.ErrorContains(t, err, "matches several contexts")
	require.ErrorContains(t, err, a.url)
	require.ErrorContains(t, err, b.url)

	err = (&ContextRemoveCmd{URL: "127.0.0.1"}).run(load(t, ""), &stdout)
	require.ErrorContains(t, err, "matches several contexts")

	_, err = config.Load("127.0.0.1")
	require.ErrorContains(t, err, "matches several contexts")

	file, creds := readFiles(t)
	assert.Equal(t, b.url, file.Current)
	assert.Len(t, file.Contexts, 2)
	assert.Len(t, creds.APIKeys, 2)
}

func TestShortForms_NoMatch(t *testing.T) {
	twoInstallations(t)

	var stdout, stderr bytes.Buffer
	err := (&ContextUseCmd{URL: "sandbox"}).run(load(t, ""), &stdout, &stderr)
	require.ErrorContains(t, err, `no context matches "sandbox": give the full URL`)

	// auth login --url with an unknown short form needs the full URL.
	_, err = config.Load("sandbox")
	require.EqualError(t, err, `no context matches "sandbox": give the full URL, such as https://sandbox`)
}
