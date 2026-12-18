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

// DefaultURL is the installation functl talks to when nothing selects another.
const DefaultURL = "https://fundament-poc.nl"

// The default installation's endpoints from before it served a discovery
// document. To be removed once it serves one:
// https://gitlab.com/digilab.overheid.nl/miscellaneous/issues/-/work_items/1480
const (
	legacyDefaultAPIEndpoint = "https://organization-api.fundament-poc.nl"
	legacyDefaultAuthnURL    = "https://authn.fundament-poc.nl"
)

// defaultURL is DefaultURL, replaceable in tests.
var defaultURL = DefaultURL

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
	SourceDefault = "default"
)

// Config is the selected installation: its context from the files, with the
// environment overrides applied. Commands read it; they change the files with
// Update.
type Config struct {
	// URL is the canonical root URL of the selected installation. Its
	// discovery document (/.well-known/fundament.json) names the endpoints
	// below, so those only need setting to override it.
	URL string
	// Source says what selected URL: SourceFlag, SourceEnv, SourceCurrent or
	// SourceDefault.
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
// --url flag), else FUNCTL_URL, else the current context, else DefaultURL; it
// is canonicalised with discovery.CanonicalURL. The organization and API key
// come from that URL's context; FUNDAMENT_API_KEY and the endpoint variables
// override the context. Endpoints set in the environment without any URL are
// refused, because the context they belong to cannot be named.
func Load(flagURL string) (*Config, error) {
	file, creds, err := Read()
	if err != nil {
		return nil, err
	}
	return selectContext(flagURL, file, creds)
}

func selectContext(flagURL string, file *File, creds *Credentials) (*Config, error) {
	raw, source := flagURL, SourceFlag
	if raw == "" {
		raw, source = os.Getenv(EnvURL), SourceEnv
	}
	if raw == "" {
		raw, source = file.Current, SourceCurrent
	}
	if raw == "" {
		if os.Getenv(EnvAPIEndpoint) != "" || os.Getenv(EnvAuthnURL) != "" || os.Getenv(EnvRegistryURL) != "" {
			return nil, errors.New("set FUNCTL_URL or --url to name the installation these endpoints belong to, or select one with functl context use")
		}
		raw, source = defaultURL, SourceDefault
	}

	var url string
	var err error
	if source == SourceFlag {
		url, err = MatchContext(raw, file.ContextURLs())
	} else {
		url, err = discovery.CanonicalURL(raw)
	}
	if err != nil && source == SourceFlag {
		return nil, err //nolint:wrapcheck // the match errors quote the --url value
	}
	if err != nil {
		return nil, fmt.Errorf("%s: %w", source, err)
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
		if c.URL != defaultURL || !errors.Is(err, discovery.ErrNotFound) {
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
