// Package cli provides the command-line interface for the Fundament CLI.
package cli

import (
	"context"
	"errors"
	"log/slog"
	"slices"
	"strings"

	"github.com/alecthomas/kong"

	"github.com/fundament-oss/fundament/functl/pkg/client"
	"github.com/fundament-oss/fundament/functl/pkg/config"
)

// ErrNoActiveOrganization is returned when a command requires an active
// organization but none is configured.
var ErrNoActiveOrganization = errors.New("no active organization: run 'functl org list' to see your organizations, then pass --org=<org-id> or run 'functl org set <org-id>' to select one")

// NoOrganizationsHint explains to a user who is not a member of any
// organization what to do next. Users cannot create organizations themselves:
// a Fundament operator assigns them to one, so the only thing to do is ask.
const NoOrganizationsHint = "You are not a member of any organization yet.\n" +
	"Organizations are set up by the Fundament operators. Ask your operator to add you to one,\n" +
	"then sign in again (or run 'functl auth status' to check)."

// CLI defines the root command-line interface structure.
type CLI struct {
	Debug       bool         `help:"Enable debug logging." short:"d" env:"FUNCTL_DEBUG"`
	Output      OutputFormat `help:"Output format: table or json." short:"o" default:"table" enum:"table,json"`
	OrgOverride string       `name:"org" help:"Organization ID (overrides the active organization configured via 'functl org set')."`
	URL         URLFlag      `name:"url" placeholder:"URL" help:"Root URL of the installation to use for this command (overrides FUNCTL_URL and the current context); a unique part of a stored context's URL will do, except for auth login, which takes the URL or its host."`

	Auth      AuthCmd      `cmd:"" help:"Authentication commands."`
	Cluster   ClusterCmd   `cmd:"" help:"Manage clusters."`
	Config    ConfigCmd    `cmd:"" help:"Configuration introspection."`
	Context   ContextCmd   `cmd:"" help:"List and switch the installations functl knows."`
	Org       OrgCmd       `cmd:"" help:"Manage organization."`
	Project   ProjectCmd   `cmd:"" help:"Manage projects."`
	Namespace NamespaceCmd `cmd:"" help:"Manage namespaces."`
	Plugin    PluginCmd    `cmd:"" help:"Develop and publish Fundament plugins."`
	APIKey    APIKeyCmd    `cmd:"" name:"apikey" help:"Manage API keys."`
	Version   VersionCmd   `cmd:"" help:"Print the functl version."`
}

// URLFlag is the --url flag. It refuses an empty value, which would leave
// FUNCTL_URL or the current context to select the installation unnoticed.
type URLFlag string

// Decode implements kong.MapperValue.
func (u *URLFlag) Decode(ctx *kong.DecodeContext) error {
	var s string
	err := ctx.Scan.PopValueInto("url", &s)
	if err != nil {
		return err //nolint:wrapcheck // kong names the flag
	}
	if strings.TrimSpace(s) == "" {
		return errors.New("must not be empty")
	}
	*u = URLFlag(s)
	return nil
}

// installationFree are the commands, as kong names them, that do not use the
// selected installation, so they run when none is selected or the files
// cannot be read.
var installationFree = []string{"version", "config", "context", "plugin create"}

// NeedsInstallation reports whether command uses the selected installation.
func NeedsInstallation(command string) bool {
	words := strings.Fields(command)
	for _, free := range installationFree {
		freeWords := strings.Fields(free)
		if len(words) >= len(freeWords) && slices.Equal(words[:len(freeWords)], freeWords) {
			return false
		}
	}
	return true
}

// Context holds shared dependencies for command execution.
type Context struct {
	Debug  bool
	Output OutputFormat
	Org    string
	Logger *slog.Logger
	// Config is the installation selected for this command.
	Config *config.Config
	Client *client.Client
}

// ClientOpt configures a client created by NewClientFromConfig.
type ClientOpt func(*clientOpts)

type clientOpts struct {
	organizationID string
}

// WithOrg sets the organization ID on the client.
func WithOrg(id string) ClientOpt {
	return func(o *clientOpts) {
		o.organizationID = id
	}
}

// NewClientFromConfig creates a new API client for the selected installation.
// Returns an error if not authenticated.
func NewClientFromConfig(ctx *Context, opts ...ClientOpt) (*client.Client, error) {
	var o clientOpts
	for _, opt := range opts {
		opt(&o)
	}

	cfg := ctx.Config
	apiKey, err := cfg.RequireAPIKey()
	if err != nil {
		return nil, err //nolint:wrapcheck // names the installation and the login command
	}

	err = cfg.Resolve(context.Background())
	if err != nil {
		return nil, err //nolint:wrapcheck // already names the installation and the cause
	}

	orgID := o.organizationID
	if orgID == "" {
		orgID = cfg.Organization
	}

	return client.New(apiKey, cfg.APIEndpoint, cfg.AuthnURL, orgID), nil
}

// NewClientFromConfigWithOrg creates a new API client scoped to the active organization.
// The org is resolved in this order:
//  1. ctx.Org (set from the --org flag)
//  2. ctx.Config.Organization (set via 'functl org set')
//
// Returns ErrNoActiveOrganization if neither is set.
func NewClientFromConfigWithOrg(ctx *Context) (*client.Client, error) {
	orgID, err := activeOrg(ctx)
	if err != nil {
		return nil, err
	}
	return NewClientFromConfig(ctx, WithOrg(orgID))
}

// activeOrg resolves the organization ID as NewClientFromConfigWithOrg does.
func activeOrg(ctx *Context) (string, error) {
	orgID := ctx.Org
	if orgID == "" && ctx.Config != nil {
		orgID = ctx.Config.Organization
	}
	if orgID == "" {
		return "", ErrNoActiveOrganization
	}
	return orgID, nil
}
