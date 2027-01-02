// Package crablet creates Linux sandboxes in the cloud for your agents, runs
// commands in them and moves files in and out.
//
// Create an API key at https://crablet.dev/dashboard/api-keys and set it as
// CRABLET_API_KEY. The guides are at https://docs.crablet.dev.
//
// Every method that takes options also takes nil for them. A [Client], and
// everything you get from it but a [Terminal], can be used by several goroutines
// at once.
package crablet

import (
	"cmp"
	"context"
	"errors"
	"iter"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

// Never is the IdleTimeout of a sandbox that doesn't pause when nobody uses it.
// On the Free plan, it still pauses after 24 hours.
const Never time.Duration = -1

// ClientOptions changes how a [Client] talks to the API.
type ClientOptions struct {
	// APIKey is a workspace API key. Default: the environment variable
	// CRABLET_API_KEY.
	APIKey string
	// BaseURL is where the API is. Default: the environment variable
	// CRABLET_API_URL, or production.
	BaseURL string
	// MaxRetries is how often to repeat a request that failed on the way or on
	// the server. Requests that aren't safe to repeat, such as creating a sandbox
	// or running a command, are never repeated. Default: 2. Negative: never.
	MaxRetries int
	// UserAgent names your program, in front of the package's own User-Agent.
	UserAgent string
	// Header is added to every request.
	Header http.Header
	// HTTPClient is used instead of the package's own. Leave its Timeout at 0,
	// which would also cut off the output of long commands. Use a context.
	HTTPClient *http.Client
}

// Client is the Crablet API, in the workspace that the API key belongs to.
type Client struct {
	Sandboxes *Sandboxes
	Snapshots *Snapshots
	api       *api
}

// NewClient makes a client. It doesn't send a request.
func NewClient(opts *ClientOptions) (*Client, error) {
	o := value(opts)
	key := cmp.Or(o.APIKey, os.Getenv("CRABLET_API_KEY"))
	if key == "" {
		return nil, errors.New("crablet: no API key: set CRABLET_API_KEY or ClientOptions.APIKey. Create one at https://crablet.dev/dashboard/api-keys")
	}
	header := o.Header.Clone()
	if header == nil {
		header = http.Header{}
	}
	header.Set("Authorization", "Bearer "+key)
	header.Set("User-Agent", strings.TrimSpace(o.UserAgent+" crablet-sdk-go/"+Version))

	client := o.HTTPClient
	if client == nil {
		client = &http.Client{}
	}
	a := &api{
		baseURL:      strings.TrimRight(cmp.Or(o.BaseURL, os.Getenv("CRABLET_API_URL"), "https://api.crablet.dev"), "/"),
		header:       header.Clone,
		client:       client,
		maxRetries:   max(cmp.Or(o.MaxRetries, 2), 0),
		retryDelay:   500 * time.Millisecond,
		pollInterval: time.Second,
		silence:      45 * time.Second,
		stopTimeout:  10 * time.Second,
	}
	return &Client{Sandboxes: &Sandboxes{a}, Snapshots: &Snapshots{a}, api: a}, nil
}

// Sandbox is a sandbox whose ID you know. It doesn't ask the API about it, so
// its [Sandbox.Info] is nil until you do.
func (c *Client) Sandbox(id string) *Sandbox {
	return newSandbox(c.api, id)
}

// UsageOptions are the options of [Client.Usage].
type UsageOptions struct {
	// Page is which 25 sandboxes to list, from 1.
	Page int
}

// Usage is what the workspace used this calendar month (UTC).
func (c *Client) Usage(ctx context.Context, opts *UsageOptions) (*Usage, error) {
	return get[Usage](ctx, c.api, "/usage", pageQuery(value(opts).Page))
}

// Sandboxes creates and finds sandboxes. It is [Client].Sandboxes.
type Sandboxes struct{ api *api }

// CreateSandboxOptions are the options of [Sandboxes.Create].
type CreateSandboxOptions struct {
	// Image is what it starts with. Default: [ImageBase].
	Image Image
	// SnapshotID starts it from this snapshot's files instead of an image.
	SnapshotID string
	// Repo is the HTTPS address of a Git repository to start with. A command clones
	// it and runs its .crablet/setup.sh and .crablet/start.sh: wait for the one with
	// the ID SetupExecID in [SandboxRepo]. Not together with SnapshotID, and not for
	// [ImageCI].
	Repo string
	// Size is how much CPU, memory and disk it gets. Default: [SizeSmall], or the
	// snapshot's size, or the smallest one that the repository was set up with.
	Size Size
	// User runs its commands and owns its files. [UserUbuntu] has sudo, for
	// programs that refuse to run as root. Default: [UserRoot]. Not together with
	// SnapshotID, which keeps the user it was taken with, and not for [ImageCI].
	User User
	// IdleTimeout is how long nobody uses it before it pauses, from a minute to a
	// day, or [Never]. Using it again resumes it. Default: 10 minutes. Not for
	// [ImageCI].
	IdleTimeout time.Duration
	// Timeout deletes it after this long, at most a day. It doesn't pause before
	// that, unless you also set IdleTimeout. Like every duration, it counts in
	// whole seconds.
	Timeout time.Duration
	// Name is for telling sandboxes apart. It doesn't have to be unique.
	Name string
	// Labels are your own names and values, at most 50. [Sandboxes.List] can filter
	// by them.
	Labels map[string]string
	// Env are environment variables of everything that runs in it. Programs in it
	// can read them, so a token for a host is safer as a [Secret]. The API never
	// returns them. Forks have them, snapshots don't.
	Env map[string]string
	// Network is which hosts it can reach, and which secrets are added to its
	// requests on their way out. Left out, it can reach the whole Internet.
	Network *Network
}

// Create starts a sandbox, and returns when it is running.
func (s *Sandboxes) Create(ctx context.Context, opts *CreateSandboxOptions) (*Sandbox, error) {
	o := value(opts)
	if o.SnapshotID == "" && o.Repo == "" {
		o.Image = cmp.Or(o.Image, ImageBase)
		o.Size = cmp.Or(o.Size, SizeSmall)
	}
	input := struct {
		Image              Image             `json:"image,omitempty"`
		SnapshotID         string            `json:"snapshotId,omitempty"`
		Repo               string            `json:"repo,omitempty"`
		Size               Size              `json:"size,omitempty"`
		User               User              `json:"user,omitempty"`
		IdleTimeoutSeconds *int              `json:"idleTimeoutSeconds,omitempty"`
		TimeoutSeconds     *int              `json:"timeoutSeconds,omitempty"`
		Name               string            `json:"name,omitempty"`
		Labels             map[string]string `json:"labels,omitempty"`
		Env                map[string]string `json:"env,omitempty"`
		Network            *Network          `json:"network,omitempty"`
	}{o.Image, o.SnapshotID, o.Repo, o.Size, o.User, seconds(o.IdleTimeout), seconds(o.Timeout), o.Name, o.Labels, o.Env, o.Network}
	var info SandboxInfo
	if err := s.api.json(ctx, http.MethodPost, "/sandboxes", request{json: input}, &info); err != nil {
		return nil, err
	}
	return knownSandbox(s.api, &info), nil
}

// Get asks for a sandbox by its ID. It also finds one that stopped.
func (s *Sandboxes) Get(ctx context.Context, id string) (*Sandbox, error) {
	sandbox := newSandbox(s.api, id)
	if _, err := sandbox.Get(ctx); err != nil {
		return nil, err
	}
	return sandbox, nil
}

// SandboxSort is what to sort sandboxes by.
type SandboxSort string

// What sandboxes can be sorted by. SortEnds is when they stopped or will be
// deleted.
const (
	SortCreated SandboxSort = "created"
	SortEnds    SandboxSort = "ends"
	SortStatus  SandboxSort = "status"
	SortSize    SandboxSort = "size"
)

// Order is a direction to sort in.
type Order string

// The two directions.
const (
	OrderAscending  Order = "asc"
	OrderDescending Order = "desc"
)

// ListSandboxesOptions are the options of [Sandboxes.List] and [Sandboxes.All].
type ListSandboxesOptions struct {
	// Page is which 25 sandboxes to list, from 1. All starts there.
	Page int
	// Sort is what to sort by. Default: [SortCreated].
	Sort SandboxSort
	// Order is the direction. Default: [OrderDescending].
	Order Order
	// Status leaves only the ones with one of these. Default: all, also stopped ones.
	Status []Status
	// Labels leaves only the ones that have all of these.
	Labels map[string]string
}

// SandboxPage is one page of sandboxes.
type SandboxPage struct {
	Sandboxes []*Sandbox
	PageSize  int
	// Total is how many there are on all pages.
	Total int
	// Live is how many are live now, and LiveLimit how many may be at once.
	Live      int
	LiveLimit int
}

// List gives one page of sandboxes, the newest first unless you choose otherwise.
// Stopped ones are included unless Status leaves them out.
func (s *Sandboxes) List(ctx context.Context, opts *ListSandboxesOptions) (*SandboxPage, error) {
	o := value(opts)
	query := pageQuery(o.Page)
	if o.Sort != "" {
		query.Set("sort", string(o.Sort))
	}
	if o.Order != "" {
		query.Set("order", string(o.Order))
	}
	for _, status := range o.Status {
		query.Add("status", string(status))
	}
	for key, text := range o.Labels {
		query.Add("label", key+"="+text)
	}
	answer, err := get[sandboxList](ctx, s.api, "/sandboxes", query)
	if err != nil {
		return nil, err
	}
	return &SandboxPage{
		Sandboxes: knownSandboxes(s.api, answer.Sandboxes),
		PageSize:  answer.PageSize,
		Total:     answer.Total,
		Live:      answer.Live,
		LiveLimit: answer.LiveLimit,
	}, nil
}

// All goes through every sandbox that [Sandboxes.List] gives, and gets the pages as
// you go. An error ends the loop.
func (s *Sandboxes) All(ctx context.Context, opts *ListSandboxesOptions) iter.Seq2[*Sandbox, error] {
	o := value(opts)
	return everyPage(o.Page, func(page int) ([]*Sandbox, int, error) {
		o := o
		o.Page = page
		found, err := s.List(ctx, &o)
		if err != nil {
			return nil, 0, err
		}
		return found.Sandboxes, found.PageSize, nil
	}, func(s *Sandbox) string { return s.ID })
}

// Snapshots makes, finds and deletes snapshots. It is [Client].Snapshots. To take
// one of a sandbox, use [Sandbox.Snapshot].
type Snapshots struct{ api *api }

// CreateFromImageOptions are the options of [Snapshots.CreateFromImage].
type CreateFromImageOptions struct {
	// Name is for telling snapshots apart. It doesn't have to be unique.
	Name string
	// Registry is how to sign in to the registry of a private image.
	Registry *RegistryLogin
}

// RegistryLogin signs in to a Docker registry. The password can be an access
// token. Crablet uses it once and doesn't store it.
type RegistryLogin struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

// String leaves out the password.
func (l RegistryLogin) String() string { return "{" + l.Username + " ...}" }

// GoString leaves out the password.
func (l RegistryLogin) GoString() string {
	return "crablet.RegistryLogin{Username:" + strconv.Quote(l.Username) + ", Password:...}"
}

// CreateFromImage starts to make a snapshot from a Docker image that is based on
// Debian, Ubuntu or Alpine: with its files and environment variables. That takes
// some seconds to some minutes, so [Snapshots.WaitUntilReady] comes next. A large
// sandbox does the work, which counts and costs like any other.
func (s *Snapshots) CreateFromImage(ctx context.Context, image string, opts *CreateFromImageOptions) (*SnapshotInfo, error) {
	o := value(opts)
	input := struct {
		FromImage string         `json:"fromImage"`
		Name      string         `json:"name,omitempty"`
		Registry  *RegistryLogin `json:"registry,omitempty"`
	}{image, o.Name, o.Registry}
	return post[SnapshotInfo](ctx, s.api, "/snapshots", request{json: input})
}

// WaitUntilReady waits until sandboxes can start from a snapshot. If it can't be
// made, the error is a [*SnapshotFailedError].
func (s *Snapshots) WaitUntilReady(ctx context.Context, id string) (*SnapshotInfo, error) {
	for {
		info, err := s.Get(ctx, id)
		if err != nil {
			return nil, err
		}
		switch info.Status {
		case SnapshotReady:
			return info, nil
		case SnapshotFailed:
			return nil, &SnapshotFailedError{id, info.Failure}
		}
		if err := sleep(ctx, s.api.pollInterval); err != nil {
			return nil, err
		}
	}
}

// Get asks for a snapshot by its ID.
func (s *Snapshots) Get(ctx context.Context, id string) (*SnapshotInfo, error) {
	return get[SnapshotInfo](ctx, s.api, "/snapshots/"+url.PathEscape(id), nil)
}

// ListSnapshotsOptions are the options of [Snapshots.List] and [Snapshots.All].
type ListSnapshotsOptions struct {
	// Page is which 25 snapshots to list, from 1. All starts there.
	Page int
}

// List gives one page of snapshots, the newest first.
func (s *Snapshots) List(ctx context.Context, opts *ListSnapshotsOptions) (*SnapshotPage, error) {
	return get[SnapshotPage](ctx, s.api, "/snapshots", pageQuery(value(opts).Page))
}

// All goes through every snapshot, and gets the pages as you go. An error ends
// the loop.
func (s *Snapshots) All(ctx context.Context, opts *ListSnapshotsOptions) iter.Seq2[*SnapshotInfo, error] {
	return everyPage(value(opts).Page, func(page int) ([]*SnapshotInfo, int, error) {
		found, err := s.List(ctx, &ListSnapshotsOptions{Page: page})
		if err != nil {
			return nil, 0, err
		}
		return found.Snapshots, found.PageSize, nil
	}, func(s *SnapshotInfo) string { return s.ID })
}

// Delete deletes a snapshot. Sandboxes that started from it keep running.
func (s *Snapshots) Delete(ctx context.Context, id string) error {
	return s.api.json(ctx, http.MethodDelete, "/snapshots/"+url.PathEscape(id), request{}, nil)
}

// everyPage goes through all pages from the first one on. New entries can move
// one to the next page, so it leaves out those it already gave.
func everyPage[T any](first int, page func(int) ([]T, int, error), id func(T) string) iter.Seq2[T, error] {
	return func(yield func(T, error) bool) {
		seen := map[string]bool{}
		for number := max(first, 1); ; number++ {
			items, pageSize, err := page(number)
			if err != nil {
				var none T
				yield(none, err)
				return
			}
			for _, item := range items {
				if seen[id(item)] {
					continue
				}
				seen[id(item)] = true
				if !yield(item, nil) {
					return
				}
			}
			if len(items) < pageSize || len(items) == 0 {
				return
			}
		}
	}
}

func pageQuery(page int) url.Values {
	query := url.Values{}
	if page != 0 {
		query.Set("page", strconv.Itoa(page))
	}
	return query
}

// value is what opts points to, or the defaults.
func value[T any](opts *T) T {
	if opts == nil {
		return *new(T)
	}
	return *opts
}

func get[T any](ctx context.Context, a *api, path string, query url.Values) (*T, error) {
	answer := new(T)
	if err := a.json(ctx, http.MethodGet, path, request{query: query}, answer); err != nil {
		return nil, err
	}
	return answer, nil
}

func post[T any](ctx context.Context, a *api, path string, r request) (*T, error) {
	answer := new(T)
	if err := a.json(ctx, http.MethodPost, path, r, answer); err != nil {
		return nil, err
	}
	return answer, nil
}
