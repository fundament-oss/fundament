package cli

import (
	"fmt"
	"io"
	"os"
	"text/tabwriter"

	"github.com/fundament-oss/fundament/functl/pkg/config"
)

// ContextCmd contains the context subcommands. A context is what functl keeps
// about one installation, keyed by its root URL.
type ContextCmd struct {
	List   ContextListCmd   `cmd:"" help:"List the installations functl has a context for."`
	Use    ContextUseCmd    `cmd:"" help:"Make an installation the current context."`
	Remove ContextRemoveCmd `cmd:"" help:"Remove an installation's context and its API key."`
}

// ContextListCmd lists the stored contexts.
type ContextListCmd struct{}

// Run executes the context list command.
func (c *ContextListCmd) Run(ctx *Context) error {
	return c.run(ctx, os.Stdout, os.Stderr)
}

func (c *ContextListCmd) run(ctx *Context, stdout, stderr io.Writer) error {
	file, creds, err := config.Read()
	if err != nil {
		return fmt.Errorf("failed to load config: %w", err)
	}

	type entry struct {
		URL          string `json:"url"`
		Current      bool   `json:"current"`
		Organization string `json:"organization"`
		APIKeyStored bool   `json:"api_key_stored"`
	}
	entries := make([]entry, 0, len(file.Contexts))
	for _, url := range file.ContextURLs() {
		e := entry{URL: url, Current: url == file.Current, APIKeyStored: creds.APIKeys[url] != ""}
		// A context written by hand may have nothing under its URL.
		stored := file.Contexts[url]
		if stored != nil {
			e.Organization = stored.Organization
		}
		entries = append(entries, e)
	}

	warnOverride(stderr, ctx.Config, file.Current)

	if ctx.Output == OutputJSON {
		return writeJSON(stdout, entries)
	}

	if len(entries) == 0 {
		_, err = fmt.Fprintln(stdout, "No contexts. Run 'functl auth login --url <URL>' to add one.")
		return err //nolint:wrapcheck // a failed write to stdout needs no context
	}
	tw := tabwriter.NewWriter(stdout, 0, 0, 2, ' ', 0)
	_, _ = fmt.Fprintln(tw, "CURRENT\tURL\tORGANIZATION\tAPI KEY")
	for _, e := range entries {
		current := ""
		if e.Current {
			current = "*"
		}
		key := "no"
		if e.APIKeyStored {
			key = "yes"
		}
		_, _ = fmt.Fprintf(tw, "%s\t%s\t%s\t%s\n", current, e.URL, e.Organization, key)
	}
	if err := tw.Flush(); err != nil {
		return fmt.Errorf("flushing output: %w", err)
	}
	return nil
}

// ContextUseCmd sets the current context.
type ContextUseCmd struct {
	URL string `arg:"" help:"Root URL of the installation, or a unique part of it." name:"url"`
}

// Run executes the context use command.
func (c *ContextUseCmd) Run(ctx *Context) error {
	return c.run(ctx, os.Stdout, os.Stderr)
}

func (c *ContextUseCmd) run(ctx *Context, stdout, stderr io.Writer) error {
	var url string
	err := config.Update(func(file *config.File, _ *config.Credentials) error {
		var err error
		url, err = matchStoredContext(c.URL, file)
		if err != nil {
			return err
		}
		file.Current = url
		return nil
	})
	if err != nil {
		return err //nolint:wrapcheck // names the URL and the login command
	}

	_, err = fmt.Fprintf(stdout, "Current context: %s\n", url)
	if err != nil {
		return err //nolint:wrapcheck // a failed write to stdout needs no context
	}
	warnOverride(stderr, ctx.Config, url)
	return nil
}

// ContextRemoveCmd removes a context and its API key.
type ContextRemoveCmd struct {
	URL string `arg:"" help:"Root URL of the installation, or a unique part of it." name:"url"`
}

// Run executes the context remove command.
func (c *ContextRemoveCmd) Run(ctx *Context) error {
	return c.run(ctx, os.Stdout)
}

func (c *ContextRemoveCmd) run(ctx *Context, stdout io.Writer) error {
	var url, current string
	err := config.Update(func(file *config.File, creds *config.Credentials) error {
		var err error
		url, err = matchStoredContext(c.URL, file)
		if err != nil {
			return err
		}
		delete(file.Contexts, url)
		delete(creds.APIKeys, url)
		if file.Current == url {
			file.Current = ""
		}
		current = file.Current
		return nil
	})
	if err != nil {
		return err //nolint:wrapcheck // names the URL and the login command
	}

	// What the next command selects, by the rule config.Load applies.
	selected := ctx.Config.URL
	if ctx.Config.Source != config.SourceFlag && ctx.Config.Source != config.SourceEnv {
		selected = current
		if selected == "" {
			selected = config.DefaultURL
		}
	}
	_, err = fmt.Fprintf(stdout, "Removed the context %s.\nSelected installation: %s\n", url, selected)
	return err //nolint:wrapcheck // a failed write to stdout needs no context
}

// matchStoredContext returns the stored context URL that input names, or an
// error naming the login command when there is none.
func matchStoredContext(input string, file *config.File) (string, error) {
	url, err := config.MatchContext(input, file.ContextURLs())
	if err != nil {
		return "", err //nolint:wrapcheck // names the input and the candidates
	}
	if _, ok := file.Contexts[url]; !ok {
		return "", fmt.Errorf("no context for %s: run functl auth login --url %s", url, url)
	}
	return url, nil
}

// warnOverride warns when --url or FUNCTL_URL selects another installation
// than the current context, which then does not apply in this shell.
func warnOverride(w io.Writer, cfg *config.Config, current string) {
	if current == "" || cfg.URL == current {
		return
	}
	if cfg.Source != config.SourceFlag && cfg.Source != config.SourceEnv {
		return
	}
	_, _ = fmt.Fprintf(w, "Warning: %s selects %s, so commands here do not use the current context %s.\n", cfg.Source, cfg.URL, current)
}
