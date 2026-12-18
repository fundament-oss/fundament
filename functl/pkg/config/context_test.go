package config

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// The example files of the design (plan functl-contexts-by-url, part 1).
//
//nolint:gosec // test keys
const (
	exampleConfig = `version: 2
current: https://fundament.localhost:8443
output: table
contexts:
  https://fundament-poc.nl:
    organization: 0193f6a2-0000-7000-8000-000000000001
  https://fundament.localhost:8443:
    organization: 0193e001-0000-7000-8000-000000000002
  https://fundament.projects.digilab.network:
    api_endpoint: https://organization.fundament.projects.digilab.network
    authn_url: https://authn.fundament.projects.digilab.network
    registry_url: https://marketplace-registry-api.fundament.projects.digilab.network
`
	exampleCredentials = `version: 2
api_keys:
  https://fundament-poc.nl: fun_poc
  https://fundament.localhost:8443: fun_local
`
)

const (
	pocURL   = "https://fundament-poc.nl"
	localURL = "https://fundament.localhost:8443"
)

// isolate gives the test its own config directory and an environment without
// functl's variables (the repo's mise sets FUNCTL_URL), and captures the
// old-format notice. It returns the directory and the notice output.
func isolate(t *testing.T) (string, *bytes.Buffer) {
	t.Helper()
	dir := t.TempDir()
	t.Setenv("FUNCTL_CONFIG_DIR", dir)
	for _, name := range []string{EnvURL, EnvAPIEndpoint, EnvAuthnURL, EnvRegistryURL, EnvAPIKey} {
		t.Setenv(name, "")
	}
	var buf bytes.Buffer
	NoticeOutput = &buf
	notice = sync.Once{}
	t.Cleanup(func() {
		NoticeOutput = os.Stderr
		notice = sync.Once{}
	})
	return dir, &buf
}

func writeFiles(t *testing.T, dir, cfg, creds string) {
	t.Helper()
	if cfg != "" {
		require.NoError(t, os.WriteFile(filepath.Join(dir, "config.yaml"), []byte(cfg), 0o600))
	}
	if creds != "" {
		require.NoError(t, os.WriteFile(filepath.Join(dir, "credentials"), []byte(creds), 0o600))
	}
}

func readString(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path) //nolint:gosec // a file in the test's own temp dir
	require.NoError(t, err)
	return string(data)
}

func TestFiles_RoundTripIsByteStable(t *testing.T) {
	dir, notice := isolate(t)
	writeFiles(t, dir, exampleConfig, exampleCredentials)

	file, creds, err := Read()
	require.NoError(t, err)
	assert.Equal(t, localURL, file.Current)
	assert.Equal(t, "0193f6a2-0000-7000-8000-000000000001", file.Contexts[pocURL].Organization)
	assert.Equal(t, "fun_local", creds.APIKeys[localURL])

	// Rewrite both files from what was read.
	require.NoError(t, os.Remove(filepath.Join(dir, "config.yaml")))
	require.NoError(t, os.Remove(filepath.Join(dir, "credentials")))
	require.NoError(t, Update(func(f *File, c *Credentials) error {
		*f = *file
		*c = *creds
		return nil
	}))

	assert.Equal(t, exampleConfig, readString(t, filepath.Join(dir, "config.yaml")))
	assert.Equal(t, exampleCredentials, readString(t, filepath.Join(dir, "credentials")))
	assert.Empty(t, notice.String())
}

func TestFiles_WrittenWithVersionAndPrivate(t *testing.T) {
	dir, _ := isolate(t)

	require.NoError(t, Update(func(f *File, c *Credentials) error {
		f.Current = pocURL
		c.APIKeys[pocURL] = "fun_poc"
		return nil
	}))

	for _, name := range []string{"config.yaml", "credentials"} {
		path := filepath.Join(dir, name)
		assert.Contains(t, readString(t, path), "version: 2\n", name)
		info, err := os.Stat(path)
		require.NoError(t, err)
		assert.Equal(t, os.FileMode(0o600), info.Mode().Perm(), name)
	}
}

func TestFiles_NewerVersionIsRefused(t *testing.T) {
	for _, name := range []string{"config.yaml", "credentials"} {
		t.Run(name, func(t *testing.T) {
			dir, _ := isolate(t)
			require.NoError(t, os.WriteFile(filepath.Join(dir, name), []byte("version: 3\n"), 0o600))

			_, err := Load("")
			require.ErrorContains(t, err, "version 3")
			require.ErrorContains(t, err, "upgrade functl")

			err = Update(func(*File, *Credentials) error { return nil })
			require.ErrorContains(t, err, "upgrade functl")
			assert.Equal(t, "version: 3\n", readString(t, filepath.Join(dir, name)), "a newer file is left alone")
		})
	}
}

func TestFiles_ConcurrentWritersKeepBothUpdates(t *testing.T) {
	isolate(t)
	const rounds = 25

	var wg sync.WaitGroup
	for _, url := range []string{pocURL, localURL} {
		wg.Go(func() {
			for i := range rounds {
				err := Update(func(f *File, c *Credentials) error {
					f.Context(url).Organization = fmt.Sprintf("org-%d", i)
					c.APIKeys[url] = fmt.Sprintf("key-%d", i)
					return nil
				})
				assert.NoError(t, err)
			}
		})
	}
	wg.Wait()

	file, creds, err := Read()
	require.NoError(t, err)
	for _, url := range []string{pocURL, localURL} {
		assert.Equal(t, fmt.Sprintf("org-%d", rounds-1), file.Contexts[url].Organization, url)
		assert.Equal(t, fmt.Sprintf("key-%d", rounds-1), creds.APIKeys[url], url)
	}
}

func TestLoad_Selection(t *testing.T) {
	tests := map[string]struct {
		flag, env, current string
		wantURL, wantSrc   string
	}{
		"flag wins":             {flag: pocURL, env: localURL, current: localURL, wantURL: pocURL, wantSrc: SourceFlag},
		"env over current":      {env: pocURL, current: localURL, wantURL: pocURL, wantSrc: SourceEnv},
		"current":               {current: localURL, wantURL: localURL, wantSrc: SourceCurrent},
		"default":               {wantURL: DefaultURL, wantSrc: SourceDefault},
		"flag is canonicalised": {flag: "https://Fundament-PoC.nl:443/", current: localURL, wantURL: pocURL, wantSrc: SourceFlag},
		"env is canonicalised":  {env: "HTTPS://fundament.localhost:8443/", wantURL: localURL, wantSrc: SourceEnv},
	}
	for name, tc := range tests {
		t.Run(name, func(t *testing.T) {
			dir, _ := isolate(t)
			cfg := "version: 2\ncontexts:\n  " + pocURL + ":\n    organization: org-poc\n  " + localURL + ":\n    organization: org-local\n"
			if tc.current != "" {
				cfg += "current: " + tc.current + "\n"
			}
			writeFiles(t, dir, cfg, "version: 2\napi_keys:\n  "+pocURL+": key-poc\n  "+localURL+": key-local\n")
			t.Setenv(EnvURL, tc.env)

			got, err := Load(tc.flag)
			require.NoError(t, err)
			assert.Equal(t, tc.wantURL, got.URL)
			assert.Equal(t, tc.wantSrc, got.Source)
			assert.Equal(t, tc.current, got.Current)

			wantOrg := map[string]string{pocURL: "org-poc", localURL: "org-local"}[tc.wantURL]
			wantKey := map[string]string{pocURL: "key-poc", localURL: "key-local"}[tc.wantURL]
			assert.Equal(t, wantOrg, got.Organization, "the organization follows the URL")
			assert.Equal(t, wantKey, got.APIKey, "the key follows the URL")
			assert.Equal(t, wantKey != "", got.HasContext)
		})
	}
}

func TestLoad_EnvOverridesApplyOnTopOfTheContext(t *testing.T) {
	dir, _ := isolate(t)
	writeFiles(t, dir, exampleConfig, exampleCredentials)
	t.Setenv(EnvURL, "https://fundament.projects.digilab.network")
	t.Setenv(EnvAPIEndpoint, "https://api.env.example")
	t.Setenv(EnvAPIKey, "fun_env")

	got, err := Load("")
	require.NoError(t, err)
	assert.Equal(t, "https://api.env.example", got.APIEndpoint, "the environment wins")
	assert.Equal(t, "https://authn.fundament.projects.digilab.network", got.AuthnURL, "the context's own endpoint stays")
	assert.Equal(t, "https://marketplace-registry-api.fundament.projects.digilab.network", got.RegistryURL)
	assert.Equal(t, "fun_env", got.APIKey)
}

func TestLoad_EndpointsWithoutURLAreRefused(t *testing.T) {
	isolate(t)
	t.Setenv(EnvAPIEndpoint, "https://api.env.example")
	t.Setenv(EnvAuthnURL, "https://authn.env.example")

	_, err := Load("")
	require.ErrorContains(t, err, "set FUNCTL_URL or --url to name the installation these endpoints belong to, or select one with functl context use")
}

func TestLoad_InvalidURL(t *testing.T) {
	isolate(t)
	t.Setenv(EnvURL, "https://fundament-poc.nl/path")

	_, err := Load("")
	require.ErrorContains(t, err, "FUNCTL_URL")
	require.ErrorContains(t, err, "must not have a path")
}

func TestLoad_NoContextNamesTheLoginCommand(t *testing.T) {
	isolate(t)

	cfg, err := Load("https://other.example")
	require.NoError(t, err)
	_, err = cfg.RequireAPIKey()
	require.ErrorIs(t, err, ErrNotAuthenticated)
	assert.EqualError(t, err, "no context for https://other.example: run functl auth login --url https://other.example")
}

// The old single-installation files: a flat config and a flat API key.
//
//nolint:gosec // test keys
const (
	oldConfig      = "url: https://fundament-poc.nl\noutput: table\norganization: org-old\n"
	oldCredentials = "api_key: fun_old\n"
)

func TestLoad_OldFilesAreEmptyWithANotice(t *testing.T) {
	dir, notice := isolate(t)
	writeFiles(t, dir, oldConfig, oldCredentials)

	cfg, err := Load("")
	require.NoError(t, err)
	assert.Equal(t, DefaultURL, cfg.URL)
	assert.Equal(t, SourceDefault, cfg.Source, "the old url is not used")
	assert.False(t, cfg.HasContext)
	assert.Empty(t, cfg.Organization, "the old organization is not used")
	assert.Empty(t, cfg.APIKey, "the old key is not used")
	assert.Equal(t, oldFormatNotice, notice.String(), "printed once for both files")

	_, err = Load("")
	require.NoError(t, err)
	assert.Equal(t, oldFormatNotice, notice.String(), "printed once per run")
}

func TestLoad_NoticeStopsAfterALogin(t *testing.T) {
	dir, notice := isolate(t)
	writeFiles(t, dir, oldConfig, oldCredentials)

	// What auth login saves.
	require.NoError(t, Update(func(f *File, c *Credentials) error {
		f.Context(pocURL)
		f.Current = pocURL
		c.APIKeys[pocURL] = "fun_new"
		return nil
	}))
	assert.NotContains(t, readString(t, filepath.Join(dir, "credentials")), "fun_old")
	assert.NotContains(t, readString(t, filepath.Join(dir, "config.yaml")), "org-old")

	// A new run.
	notice.Reset()
	resetNotice()
	cfg, err := Load("")
	require.NoError(t, err)
	assert.Equal(t, "fun_new", cfg.APIKey)
	assert.Empty(t, notice.String())
}

func resetNotice() { notice = sync.Once{} }

func TestUpdate_NothingToWriteCreatesNoFiles(t *testing.T) {
	dir, _ := isolate(t)

	require.NoError(t, Update(func(*File, *Credentials) error { return nil }))

	_, err := os.Stat(filepath.Join(dir, "config.yaml"))
	require.ErrorIs(t, err, os.ErrNotExist)
	_, err = os.Stat(filepath.Join(dir, "credentials"))
	require.ErrorIs(t, err, os.ErrNotExist)
}
