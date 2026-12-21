package config

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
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
	t.Cleanup(func() { NoticeOutput = os.Stderr })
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

func TestLoad_NothingSelectedIsAnError(t *testing.T) {
	dir, _ := isolate(t)
	writeFiles(t, dir, "version: 2\ncontexts:\n  "+pocURL+": {}\n", "")

	_, err := Load("")
	require.ErrorIs(t, err, ErrNoInstallation, "no installation is chosen for the user")
	assert.EqualError(t, err, "no installation selected: run functl auth login --url <root URL>, such as --url https://fundament-poc.nl, or functl context use <URL>, or set FUNCTL_URL")
}

// The endpoint variables belong to the installation FUNCTL_URL names; any
// other installation would send its key to them.
func TestLoad_EndpointsOnlyApplyToTheInstallationOfFUNCTL_URL(t *testing.T) {
	tests := map[string]struct {
		flag, env, current string
		wantErr            string
	}{
		"no URL":                     {wantErr: ErrNoInstallation.Error()},
		"current":                    {current: localURL, wantErr: "but current selects https://fundament.localhost:8443"},
		"flag over FUNCTL_URL":       {flag: localURL, env: pocURL, wantErr: "but --url selects https://fundament.localhost:8443"},
		"FUNCTL_URL":                 {env: pocURL, current: localURL},
		"flag naming FUNCTL_URL too": {flag: pocURL, env: "https://Fundament-PoC.nl/"},
	}
	for name, tc := range tests {
		t.Run(name, func(t *testing.T) {
			dir, _ := isolate(t)
			cfg := "version: 2\n"
			if tc.current != "" {
				cfg += "current: " + tc.current + "\n"
			}
			writeFiles(t, dir, cfg, "")
			t.Setenv(EnvURL, tc.env)
			t.Setenv(EnvAuthnURL, "https://authn.env.example")

			got, err := Load(tc.flag)
			if tc.wantErr != "" {
				require.ErrorContains(t, err, tc.wantErr)
				return
			}
			require.NoError(t, err)
			assert.Equal(t, pocURL, got.URL)
			assert.Equal(t, "https://authn.env.example", got.AuthnURL)
		})
	}
}

// FUNDAMENT_API_KEY replaces the stored key, so a credentials file that
// cannot be read does not stop the command.
func TestLoad_APIKeyInTheEnvironmentSkipsTheCredentials(t *testing.T) {
	dir, _ := isolate(t)
	writeFiles(t, dir, "", "api_keys: [unparsable\n")
	t.Setenv(EnvURL, pocURL)

	_, err := Load("")
	require.ErrorContains(t, err, "failed to parse", "without FUNDAMENT_API_KEY the file is read")

	t.Setenv(EnvAPIKey, "fun_env")
	cfg, err := Load("")
	require.NoError(t, err)
	assert.Equal(t, "fun_env", cfg.APIKey)
}

// Contexts are written by hand, so their URLs are canonicalised on reading.
func TestRead_HandWrittenURLsAreCanonicalised(t *testing.T) {
	dir, _ := isolate(t)
	writeFiles(t, dir,
		"version: 2\ncurrent: HTTPS://My.Example\ncontexts:\n  https://My.example/:\n    organization: org-mine\n",
		"version: 2\napi_keys:\n  https://my.example:443: fun_mine\n")

	cfg, err := Load("")
	require.NoError(t, err)
	assert.Equal(t, "https://my.example", cfg.URL)
	assert.True(t, cfg.HasContext)
	assert.Equal(t, "org-mine", cfg.Organization)
	assert.Equal(t, "fun_mine", cfg.APIKey)
}

func TestRead_TwoKeysForOneInstallationAreRefused(t *testing.T) {
	dir, _ := isolate(t)
	writeFiles(t, dir, "version: 2\ncontexts:\n  https://my.example: {}\n  https://My.example/: {}\n", "")

	_, _, err := Read()
	require.EqualError(t, err, filepath.Join(dir, "config.yaml")+` names https://my.example twice, as "https://My.example/" and "https://my.example": remove one`)
}

func TestRead_InvalidContextURLIsRefused(t *testing.T) {
	dir, _ := isolate(t)
	writeFiles(t, dir, "", "version: 2\napi_keys:\n  https://my.example/path: fun_mine\n")

	_, _, err := Read()
	require.ErrorContains(t, err, filepath.Join(dir, "credentials")+": ")
	require.ErrorContains(t, err, "must not have a path")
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
	oldConfig      = "url: https://my.example\noutput: table\norganization: org-old\n"
	oldCredentials = "api_key: fun_old\n"
)

// Old files are moved aside, not used: their URL would select an
// installation the user did not choose in this version, and nothing else is
// chosen for them either.
func TestLoad_OldFilesAreMovedAsideWithANotice(t *testing.T) {
	dir, notice := isolate(t)
	writeFiles(t, dir, oldConfig, oldCredentials)
	configPath := filepath.Join(dir, "config.yaml")
	credentialsPath := filepath.Join(dir, "credentials")

	_, err := Load("")
	require.ErrorIs(t, err, ErrNoInstallation, "the old url is not used")

	assert.Equal(t, oldConfig, readString(t, configPath+".old"))
	assert.Equal(t, oldCredentials, readString(t, credentialsPath+".old"))
	assert.NoFileExists(t, configPath)
	assert.NoFileExists(t, credentialsPath)
	assert.Equal(t, "functl now keeps one login per installation. Your files from before were moved aside:\n"+
		"  "+configPath+" -> "+configPath+".old\n"+
		"  "+credentialsPath+" -> "+credentialsPath+".old\n"+
		"Log in again: functl auth login --url https://my.example\n"+
		"         then: functl org set org-old\n", notice.String())

	notice.Reset()
	_, err = Load("")
	require.ErrorIs(t, err, ErrNoInstallation)
	assert.Empty(t, notice.String(), "printed once")
}

func TestLoad_OldConfigWithoutURLWasThePoC(t *testing.T) {
	dir, notice := isolate(t)
	writeFiles(t, dir, "output: table\n", "")

	_, err := Load("")
	require.ErrorIs(t, err, ErrNoInstallation)
	assert.Contains(t, notice.String(), "Log in again: functl auth login --url https://fundament-poc.nl\n")
	assert.NotContains(t, notice.String(), "then:")
}

// A write leaves nothing of the old files in the new ones, and the old ones
// as they were.
func TestUpdate_MovesOldFilesAside(t *testing.T) {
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
	assert.Equal(t, oldConfig, readString(t, filepath.Join(dir, "config.yaml.old")))
	assert.Equal(t, oldCredentials, readString(t, filepath.Join(dir, "credentials.old")))
	assert.Contains(t, notice.String(), "moved aside")

	notice.Reset()
	cfg, err := Load("")
	require.NoError(t, err)
	assert.Equal(t, "fun_new", cfg.APIKey)
	assert.Empty(t, notice.String())
}

// A write that changes nothing still moves old files aside, so no later
// write can lose what they hold.
func TestUpdate_NothingChangedStillKeepsOldFiles(t *testing.T) {
	dir, _ := isolate(t)
	writeFiles(t, dir, oldConfig, "")

	require.NoError(t, Update(func(*File, *Credentials) error { return nil }))
	assert.Equal(t, oldConfig, readString(t, filepath.Join(dir, "config.yaml.old")))
	assert.NoFileExists(t, filepath.Join(dir, "config.yaml"))
}

// A config.yaml linked from a dotfiles repository stays a link.
func TestUpdate_WritesThroughASymlink(t *testing.T) {
	dir, _ := isolate(t)
	target := filepath.Join(t.TempDir(), "dotfiles-config.yaml")
	require.NoError(t, os.WriteFile(target, []byte("version: 2\n"), 0o600))
	link := filepath.Join(dir, "config.yaml")
	symlink(t, target, link)

	require.NoError(t, Update(func(f *File, _ *Credentials) error {
		f.Current = pocURL
		return nil
	}))

	info, err := os.Lstat(link)
	require.NoError(t, err)
	assert.Equal(t, os.ModeSymlink, info.Mode().Type(), "still a link")
	assert.Contains(t, readString(t, target), "current: "+pocURL)
}

func TestUpdate_NothingToWriteCreatesNoFiles(t *testing.T) {
	dir, _ := isolate(t)

	require.NoError(t, Update(func(*File, *Credentials) error { return nil }))

	_, err := os.Stat(filepath.Join(dir, "config.yaml"))
	require.ErrorIs(t, err, os.ErrNotExist)
	_, err = os.Stat(filepath.Join(dir, "credentials"))
	require.ErrorIs(t, err, os.ErrNotExist)
}

// The target of a link from a dotfiles repository may not exist yet.
func TestUpdate_WritesThroughADanglingSymlink(t *testing.T) {
	dir, _ := isolate(t)
	dotfiles := t.TempDir()
	link := filepath.Join(dir, "config.yaml")
	rel, err := filepath.Rel(dir, filepath.Join(dotfiles, "config.yaml"))
	require.NoError(t, err)
	symlink(t, rel, link)

	require.NoError(t, Update(func(f *File, _ *Credentials) error {
		f.Current = pocURL
		return nil
	}))

	info, err := os.Lstat(link)
	require.NoError(t, err)
	assert.Equal(t, os.ModeSymlink, info.Mode().Type(), "still a link")
	assert.Contains(t, readString(t, filepath.Join(dotfiles, "config.yaml")), "current: "+pocURL)
}

// An earlier .old may be the only copy of an earlier file, such as one an
// older functl wrote after the first move.
func TestLoad_OldFilesKeepAnEarlierOld(t *testing.T) {
	dir, notice := isolate(t)
	configPath := filepath.Join(dir, "config.yaml")
	writeFiles(t, dir, oldConfig, "")
	require.NoError(t, os.WriteFile(configPath+".old", []byte("url: https://first.example\n"), 0o600))

	_, err := Load("")
	require.ErrorIs(t, err, ErrNoInstallation)
	assert.Equal(t, "url: https://first.example\n", readString(t, configPath+".old"), "kept")
	assert.Equal(t, oldConfig, readString(t, configPath+".old.2"))
	assert.Contains(t, notice.String(), configPath+" -> "+configPath+".old.2\n")
}

// symlink creates a link, skipping the test on Windows without the right to.
func symlink(t *testing.T, target, link string) {
	t.Helper()
	err := os.Symlink(target, link)
	if err != nil && runtime.GOOS == "windows" {
		t.Skipf("no symlinks here: %v", err)
	}
	require.NoError(t, err)
}
