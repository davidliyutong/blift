package cmd

import (
	"context"
	"errors"
	"strings"

	"github.com/davidliyutong/blift/cli/internal/api"
	"github.com/davidliyutong/blift/cli/internal/i18n"
)

// resolveProject maps a project argument to a project. Accepted forms: id, name,
// or owner/name. An exact id match wins; otherwise names are matched, preferring
// projects owned by the current user.
//
// A login limited to some projects (scope with others "none") lists only those, so a bare
// name there only means one of the user's own projects: otherwise "demo" could silently
// become bob/demo when the user's own demo is outside the login's scope.
func resolveProject(ctx context.Context, c *api.Client, arg string) (*api.Project, error) {
	projects, err := c.Projects(ctx)
	if err != nil {
		return nil, err
	}
	var matches []api.Project
	for _, p := range projects {
		if p.ID == arg {
			return &p, nil
		}
		if p.Name == arg || p.Owner.Username+"/"+p.Name == arg {
			matches = append(matches, p)
		}
	}
	if len(matches) == 0 {
		return nil, errors.New(i18n.T("project.not_found", arg))
	}
	bare := !strings.Contains(arg, "/")
	if len(matches) == 1 && !bare {
		return &matches[0], nil
	}
	me, scope, err := c.WhoAmI(ctx)
	if err != nil {
		return nil, err
	}
	limited := scope != nil && scope.Others == "none"
	if len(matches) == 1 && !limited {
		return &matches[0], nil
	}
	var mine []api.Project
	for _, p := range matches {
		if p.Owner.ID == me.ID {
			mine = append(mine, p)
		}
	}
	if len(mine) == 1 {
		return &mine[0], nil
	}
	var cands []string
	for _, p := range matches {
		cands = append(cands, "  "+p.Owner.Username+"/"+p.Name+" ("+p.ID+")")
	}
	if limited {
		return nil, errors.New(i18n.T("project.limited_name", arg, strings.Join(cands, "\n")))
	}
	return nil, errors.New(i18n.T("project.ambiguous", arg, strings.Join(cands, "\n")))
}

// projectWithClient is the common prologue: authenticated client + resolved project.
func projectWithClient(ctx context.Context, arg string) (*api.Client, *api.Project, error) {
	c, err := client()
	if err != nil {
		return nil, nil, err
	}
	p, err := resolveProject(ctx, c, arg)
	return c, p, err
}
