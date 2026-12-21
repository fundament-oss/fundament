// Package config provides configuration and credentials management for the Fundament CLI.
//
// functl keeps one context per installation, keyed by the installation's
// canonical root URL: the organization and endpoint overrides in config.yaml,
// the API key in credentials. One rule selects the installation for a command;
// see Load.
package config

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"sync"

	"github.com/fundament-oss/fundament/common/discovery"
)

// PoCURL is the root URL of the PoC installation, which the hints suggest.
const PoCURL = "https://fundament-poc.nl"

// The default installation's endpoints from before it served a discovery
// document. To be removed once it serves one:
// https://gitlab.com/digilab.overheid.nl/miscellaneous/issues/-/work_items/1480
const (
	legacyDefaultAPIEndpoint = "https://organization-api.fundament-poc.nl"
	legacyDefaultAuthnURL    = "https://authn.fundament-poc.nl"
)

// legacyURL is the installation from before discovery, PoCURL; tests replace it.
var legacyURL = PoCURL

// documents holds the discovery documents fetched by this process, by
// installation URL, so one command fetches each at most once.
var documents struct {
	sync.Mutex
	byURL map[string]*discovery.Document
}

// Environment variables that select the installation or override its
// endpoints and key.
const (
	EnvURL         = "FUNCTL_URL"
	EnvAPIEndpoint = "FUNCTL_API_ENDPOINT"
	EnvAuthnURL    = "FUNCTL_AUTHN_URL"
	EnvRegistryURL = "FUNCTL_REGISTRY_URL"
	EnvAPIKey      = "FUNDAMENT_API_KEY" //nolint:gosec // the name of the variable, not a key
)

// Where the selected URL came from, in the words a message to the user needs.
const (
	SourceFlag    = "--url"
	SourceEnv     = EnvURL
	SourceCurrent = "current"
)

// Config is the selected installation: its context from the files, with the
// environment overrides applied. Commands read it; they change the files with
// Update.
type Config struct {
	// URL is the canonical root URL of the selected installation. Its
	// discovery document (/.well-known/fundament.json) names the endpoints
	// below, so those only need setting to override it.
	URL string
	// Source says what selected URL: SourceFlag, SourceEnv or SourceCurrent.
	Source string
	// Current is the current context stored in config.yaml, empty if none.
	Current string
	// HasContext is true when the files hold a context for URL.
	HasContext bool

	APIEndpoint string
	AuthnURL    string
	// Base URL of marketplace-registry-api, the plugin publishing surface
	// (FUN-20). Empty after Resolve means publishing commands refuse to run.
	RegistryURL  string
	Organization string
	// APIKey is FUNDAMENT_API_KEY, else the context's stored key.
	APIKey string
}

// ErrNoInstallation is returned when nothing selects an installation.
var ErrNoInstallation = errors.New("no installation selected: run functl auth login --url <root URL>, such as --url " + PoCURL + ", or functl context use <URL>, or set FUNCTL_URL")

// ErrNotAuthenticated is returned when no API key is configured.
var ErrNotAuthenticated = errors.New("not authenticated: run 'functl auth login' to authenticate")

// NotAuthenticatedError names the installation that has no API key. It
// matches ErrNotAuthenticated with errors.Is.
type NotAuthenticatedError struct {
	URL       string
	NoContext bool
}

func (e *NotAuthenticatedError) Error() string {
	if e.NoContext {
		return fmt.Sprintf("no context for %s: run functl auth login --url %s", e.URL, e.URL)
	}
	return fmt.Sprintf("not authenticated for %s: run functl auth login --url %s", e.URL, e.URL)
}

// Is reports whether target is ErrNotAuthenticated.
func (e *NotAuthenticatedError) Is(target error) bool {
	return target == ErrNotAuthenticated
}

// RequireAPIKey returns the API key, or a NotAuthenticatedError naming the
// selected installation.
func (c *Config) RequireAPIKey() (string, error) {
	if c.APIKey == "" {
		return "", &NotAuthenticatedError{URL: c.URL, NoContext: !c.HasContext}
	}
	return c.APIKey, nil
}

// Load reads the files and selects the installation. The URL is flagURL (the
// --url flag), else FUNCTL_URL, else the current context; with none of them it
// returns ErrNoInstallation. The URL is canonicalised with
// discovery.CanonicalURL. The organization and API key come from that URL's
// context; FUNDAMENT_API_KEY overrides the key. The endpoint variables override
// the context's endpoints only for the installation FUNCTL_URL names: for any
// other they would receive its key, so they are refused.
func Load(flagURL string) (*Config, error) {
	// FUNDAMENT_API_KEY replaces the stored key, so the credentials file is
	// not read and cannot stop the command.
	l, err := readFiles(os.Getenv(EnvAPIKey) == "")
	if err != nil {
		return nil, err
	}
	return selectContext(flagURL, MatchContext, l.file, l.creds)
}

// LoadForLogin is Load for auth login, which sends the key it is given to the
// installation it selects: --url names a stored context by its URL or host,
// never by a part that could match another installation.
func LoadForLogin(flagURL string) (*Config, error) {
	l, err := readFiles(os.Getenv(EnvAPIKey) == "")
	if err != nil {
		return nil, err
	}
	return selectContext(flagURL, MatchContextExact, l.file, l.creds)
}

func selectContext(flagURL string, match func(string, []string) (string, error), file *File, creds *Credentials) (*Config, error) {
	raw, source := flagURL, SourceFlag
	if raw == "" {
		raw, source = os.Getenv(EnvURL), SourceEnv
	}
	if raw == "" {
		raw, source = file.Current, SourceCurrent
	}
	if raw == "" {
		return nil, ErrNoInstallation
	}

	var url string
	var err error
	if source == SourceFlag {
		url, err = match(raw, file.ContextURLs())
	} else {
		url, err = discovery.CanonicalURL(raw)
	}
	if err != nil && source == SourceFlag {
		return nil, err //nolint:wrapcheck // the match errors quote the --url value
	}
	if err != nil {
		return nil, fmt.Errorf("%s: %w", source, err)
	}

	err = checkEndpointsBelongTo(url, source)
	if err != nil {
		return nil, err
	}

	cfg := &Config{URL: url, Source: source, Current: file.Current}
	if entry, ok := file.Contexts[url]; ok && entry != nil {
		cfg.HasContext = true
		cfg.Organization = entry.Organization
		cfg.APIEndpoint = entry.APIEndpoint
		cfg.AuthnURL = entry.AuthnURL
		cfg.RegistryURL = entry.RegistryURL
	}
	cfg.APIKey = creds.APIKeys[url]

	if v := os.Getenv(EnvAPIEndpoint); v != "" {
		cfg.APIEndpoint = v
	}
	if v := os.Getenv(EnvAuthnURL); v != "" {
		cfg.AuthnURL = v
	}
	if v := os.Getenv(EnvRegistryURL); v != "" {
		cfg.RegistryURL = v
	}
	if v := os.Getenv(EnvAPIKey); v != "" {
		cfg.APIKey = v
	}
	return cfg, nil
}

// checkEndpointsBelongTo refuses the endpoint variables unless FUNCTL_URL
// names url: they belong to that installation, and another would send its key
// to them.
func checkEndpointsBelongTo(url, source string) error {
	if os.Getenv(EnvAPIEndpoint) == "" && os.Getenv(EnvAuthnURL) == "" && os.Getenv(EnvRegistryURL) == "" {
		return nil
	}
	envURL, err := discovery.CanonicalURL(os.Getenv(EnvURL))
	if err == nil && envURL == url {
		return nil
	}
	return fmt.Errorf("%s, %s and %s belong to the installation %s names, but %s selects %s: unset them, or set %s to %s",
		EnvAPIEndpoint, EnvAuthnURL, EnvRegistryURL, EnvURL, source, url, EnvURL, url)
}

// Resolve fills the API and authn endpoints that are not set explicitly from
// the installation's discovery document. It makes no request when both are set.
func (c *Config) Resolve(ctx context.Context) error {
	if c.APIEndpoint != "" && c.AuthnURL != "" {
		return nil
	}

	doc, err := c.discover(ctx)
	if err != nil {
		return err
	}

	if c.APIEndpoint == "" {
		c.APIEndpoint = doc.OrganizationAPI
	}
	if c.AuthnURL == "" {
		c.AuthnURL = doc.AuthnAPI
	}
	if c.RegistryURL == "" {
		c.RegistryURL = doc.MarketplaceRegistryAPI
	}

	if c.APIEndpoint == "" || c.AuthnURL == "" {
		return fmt.Errorf("the discovery document of %s names no organization or authn API", c.URL)
	}
	return nil
}

// ResolveRegistry fills RegistryURL from the discovery document when it is not
// set explicitly. It stays empty when the installation has no registry.
func (c *Config) ResolveRegistry(ctx context.Context) error {
	if c.RegistryURL != "" {
		return nil
	}

	doc, err := c.discover(ctx)
	if err != nil {
		if c.APIEndpoint != "" || c.AuthnURL != "" {
			return fmt.Errorf("no registry endpoint: set registry_url in the context of %s or FUNCTL_REGISTRY_URL: %w", c.URL, err)
		}
		return err
	}
	c.RegistryURL = doc.MarketplaceRegistryAPI
	return nil
}

func (c *Config) discover(ctx context.Context) (*discovery.Document, error) {
	documents.Lock()
	defer documents.Unlock()
	if doc, ok := documents.byURL[c.URL]; ok {
		return doc, nil
	}

	doc, err := discovery.Fetch(ctx, nil, c.URL)
	if err != nil {
		// Only a missing document means the default installation predates
		// discovery; a failing or invalid one must not be papered over.
		if c.URL != legacyURL || !errors.Is(err, discovery.ErrNotFound) {
			return nil, fmt.Errorf("discovering the endpoints of %s: %w", c.URL, err)
		}
		doc = &discovery.Document{
			OrganizationAPI: legacyDefaultAPIEndpoint,
			AuthnAPI:        legacyDefaultAuthnURL,
		}
	}

	if documents.byURL == nil {
		documents.byURL = make(map[string]*discovery.Document)
	}
	documents.byURL[c.URL] = doc
	return doc, nil
}

// ContextURLs returns the URLs of the stored contexts, sorted.
func (f *File) ContextURLs() []string {
	urls := make([]string, 0, len(f.Contexts))
	for url := range f.Contexts {
		urls = append(urls, url)
	}
	sort.Strings(urls)
	return urls
}

// ConfigDir returns the path to the configuration directory.
//
// Resolution order:
//  1. FUNCTL_CONFIG_DIR environment variable (explicit override)
//  2. XDG_CONFIG_HOME/fundament (XDG spec)
//  3. %APPDATA%/fundament (Windows default)
//  4. ~/.config/fundament (Linux/macOS CLI convention)
func ConfigDir() (string, error) {
	if v := os.Getenv("FUNCTL_CONFIG_DIR"); v != "" {
		if !filepath.IsAbs(v) {
			return "", fmt.Errorf("FUNCTL_CONFIG_DIR must be an absolute path, got: %s", v)
		}
		return v, nil
	}
	if v := os.Getenv("XDG_CONFIG_HOME"); v != "" && filepath.IsAbs(v) {
		return filepath.Join(v, "fundament"), nil
	}
	if runtime.GOOS == "windows" {
		if v := os.Getenv("APPDATA"); v != "" {
			return filepath.Join(v, "fundament"), nil
		}
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("failed to get home directory: %w", err)
	}
	return filepath.Join(home, ".config", "fundament"), nil
}

// ConfigPath returns the path to the configuration file.
func ConfigPath() (string, error) {
	return pathIn("config.yaml")
}

// CredentialsPath returns the path to the credentials file.
func CredentialsPath() (string, error) {
	return pathIn("credentials")
}

func lockPath() (string, error) {
	return pathIn("config.lock")
}

func pathIn(name string) (string, error) {
	dir, err := ConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, name), nil
}

// EnsureConfigDir creates the configuration directory if it doesn't exist.
func EnsureConfigDir() error {
	dir, err := ConfigDir()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("failed to create config directory: %w", err)
	}
	return nil
}
