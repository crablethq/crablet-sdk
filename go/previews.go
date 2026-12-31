package crablet

import (
	"context"
	"net/http"
	"strconv"
)

// Previews is the preview URLs of one sandbox. It is [Sandbox].Previews.
type Previews struct {
	api  *api
	path string
}

// OpenPreviewOptions are the options of [Previews.Open]. What you leave out has
// its default for a new preview, and stays as it is for an open one.
type OpenPreviewOptions struct {
	// Access is who can open the URL. Default: [AccessWorkspace].
	Access PreviewAccess
	// Host is what your server gets as the Host header. Default: [HostLocalhost].
	Host PreviewHost
	// Background is for an app that stays connected all day. An open WebSocket
	// keeps the sandbox from pausing. With new(true) it does so only while
	// something happens in it, not by its heartbeats alone. Default: new(false).
	Background *bool
}

// Open gives a port a URL for the browser. The server must listen on 0.0.0.0. A
// port that is already open keeps its URL.
func (p *Previews) Open(ctx context.Context, port int, opts *OpenPreviewOptions) (*Preview, error) {
	o := value(opts)
	input := struct {
		Port       int           `json:"port"`
		Access     PreviewAccess `json:"access,omitempty"`
		Host       PreviewHost   `json:"host,omitempty"`
		Background *bool         `json:"background,omitempty"`
	}{port, o.Access, o.Host, o.Background}
	return post[Preview](ctx, p.api, p.path, request{json: input, repeatable: true})
}

// List gives the open previews, lowest port first.
func (p *Previews) List(ctx context.Context) ([]Preview, error) {
	answer, err := get[struct{ Previews []Preview }](ctx, p.api, p.path, nil)
	if err != nil {
		return nil, err
	}
	return answer.Previews, nil
}

// Close closes a port's preview, so its URL stops working. Opening the port again
// makes a new one.
func (p *Previews) Close(ctx context.Context, port int) error {
	return p.api.json(ctx, http.MethodDelete, p.path+"/"+strconv.Itoa(port), request{}, nil)
}
