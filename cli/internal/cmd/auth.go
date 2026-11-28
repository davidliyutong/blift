package cmd

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"github.com/davidliyutong/blift/cli/internal/api"
	"github.com/davidliyutong/blift/cli/internal/config"
	"github.com/davidliyutong/blift/cli/internal/i18n"
	"github.com/davidliyutong/blift/cli/internal/ui"
)

func loginCmd() *cobra.Command {
	var noBrowser bool
	var token, apiKey string
	c := &cobra.Command{
		Use:   "login",
		Short: i18n.T("cmd.login"),
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			cfg, err := config.Load()
			if err != nil {
				return err
			}
			server := currentServer(cfg)
			if server == "" {
				return errors.New(i18n.T("no_server"))
			}
			ctx, cl := cmd.Context(), api.New(server, token)
			if apiKey == "" && token == "" {
				apiKey = os.Getenv("BLIFT_API_KEY")
			}
			var user *api.User
			var scope *api.TokenScope
			switch {
			case token != "":
				if user, scope, err = cl.WhoAmI(ctx); err != nil {
					return err
				}
			case apiKey != "":
				res, err := cl.LoginWithAPIKey(ctx, apiKey, clientName())
				if err != nil {
					return err
				}
				token, user, scope = res.Token, &res.User, res.Scope
			default:
				res, err := deviceLogin(ctx, cl, !noBrowser)
				if err != nil {
					return err
				}
				token, user, scope = res.Token, &res.User, res.Scope
			}
			cfg.Server, cfg.Token, cfg.User = server, token, user
			if err := cfg.Save(); err != nil {
				return err
			}
			if jsonOut {
				return printJSON(user)
			}
			info("login.ok", user.Username, server)
			if scope != nil {
				info("login.scope", scopeText(scope))
			}
			return nil
		},
	}
	c.Flags().BoolVar(&noBrowser, "no-browser", false, i18n.T("flag.no_browser"))
	c.Flags().StringVar(&token, "token", "", i18n.T("flag.token"))
	c.Flags().StringVar(&apiKey, "api-key", "", i18n.T("flag.api_key"))
	c.MarkFlagsMutuallyExclusive("token", "api-key")
	return c
}

// clientName names this machine in the sessions list of the web UI.
func clientName() string {
	host, _ := os.Hostname()
	return "blift-cli on " + host
}

func deviceLogin(ctx context.Context, cl *api.Client, browser bool) (*api.LoginResult, error) {
	dl, err := cl.StartCLILogin(ctx, clientName())
	if err != nil {
		return nil, err
	}
	// Always shown, even with --quiet: the user needs the code.
	fmt.Fprintln(os.Stderr, i18n.T("login.code", dl.UserCode))
	fmt.Fprintln(os.Stderr, i18n.T("login.url", dl.VerificationURLComplete))
	if browser {
		openBrowser(dl.VerificationURLComplete)
	}
	fmt.Fprintln(os.Stderr, i18n.T("login.waiting"))
	return cl.WaitCLILogin(ctx, dl.DeviceCode,
		time.Duration(max(dl.Interval, 1))*time.Second, time.Duration(dl.ExpiresIn)*time.Second)
}

func openBrowser(url string) {
	name := "xdg-open"
	if runtime.GOOS == "darwin" {
		name = "open"
	}
	if c := exec.Command(name, url); c.Start() == nil {
		go c.Wait()
	}
}

func logoutCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "logout",
		Short: i18n.T("cmd.logout"),
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			cfg, err := config.Load()
			if err != nil {
				return err
			}
			if cfg.Token == "" {
				info("logout.none")
				return nil
			}
			ctx, cancel := context.WithTimeout(cmd.Context(), 10*time.Second)
			defer cancel()
			_ = api.New(cfg.Server, cfg.Token).Logout(ctx) // best effort
			cfg.Token, cfg.User = "", nil
			if err := cfg.Save(); err != nil {
				return err
			}
			info("logout.ok", cfg.Server)
			return nil
		},
	}
}

func whoamiCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "whoami",
		Short: i18n.T("cmd.whoami"),
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			cl, err := client()
			if err != nil {
				return err
			}
			u, scope, err := cl.WhoAmI(cmd.Context())
			if err != nil {
				return err
			}
			if jsonOut {
				// The user, plus the login's scope (null = full access).
				return printJSON(struct {
					*api.User
					Scope *api.TokenScope `json:"scope"`
				}{u, scope})
			}
			quota := i18n.T("unlimited")
			if u.QuotaBytes >= 0 {
				quota = ui.Size(u.QuotaBytes)
			}
			kv("col.username", u.Username,
				"col.display_name", strOr(u.DisplayName, "-"),
				"col.email", strOr(u.Email, "-"),
				"col.role", u.Role,
				"col.usage", ui.Size(u.UsedBytes)+" / "+quota,
				"col.access", scopeText(scope),
				"col.server", cl.Server)
			return nil
		},
	}
}

// scopeText describes what a login may do: "full access", or its projects and levels, e.g.
// "alice/docs read, bob/site read-write; other projects: none".
func scopeText(s *api.TokenScope) string {
	if s == nil {
		return i18n.T("scope.full")
	}
	var parts []string
	for _, g := range s.Projects {
		name := i18n.T("scope.gone")
		if g.ProjectName != nil {
			name = strOr(g.OwnerUsername, "?") + "/" + *g.ProjectName
		}
		parts = append(parts, name+" "+i18n.T("scope."+g.Access))
	}
	others := i18n.T("scope.others", i18n.T("scope."+s.Others))
	if len(parts) == 0 {
		return others
	}
	return strings.Join(parts, ", ") + "; " + others
}

func versionCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "version",
		Short: i18n.T("cmd.version"),
		Args:  cobra.NoArgs,
		RunE: func(*cobra.Command, []string) error {
			if jsonOut {
				return printJSON(map[string]string{"version": version, "go": runtime.Version(), "os": runtime.GOOS, "arch": runtime.GOARCH})
			}
			fmt.Printf("blift %s (%s %s/%s)\n", version, runtime.Version(), runtime.GOOS, runtime.GOARCH)
			return nil
		},
	}
}
