package crablet_test

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync"
	"testing"
	"time"

	crablet "github.com/crablethq/crablet-sdk/go"
)

// received is a request that the stand-in for the API got.
type received struct {
	what   string // Such as "GET /v1/usage".
	header http.Header
	body   string
}

type standIn struct {
	*httptest.Server
	mu       sync.Mutex
	requests []received
}

func (s *standIn) seen() []received {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.requests)
}

func (s *standIn) expect(t *testing.T, want ...string) {
	t.Helper()
	var got []string
	for _, request := range s.seen() {
		got = append(got, request.what)
	}
	if !slices.Equal(got, want) {
		t.Errorf("got the requests %q instead of %q", got, want)
	}
}

// serve gives the nth request the nth answer.
func serve(t *testing.T, opts *crablet.ClientOptions, answers ...http.HandlerFunc) (*crablet.Client, *standIn) {
	t.Helper()
	s := &standIn{}
	s.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		s.mu.Lock()
		n := len(s.requests)
		s.requests = append(s.requests, received{r.Method + " " + r.RequestURI, r.Header, string(body)})
		s.mu.Unlock()
		if n >= len(answers) {
			t.Errorf("unexpected request: %s %s", r.Method, r.RequestURI)
			w.WriteHeader(http.StatusTeapot)
			return
		}
		answers[n](w, r)
	}))
	t.Cleanup(func() {
		s.CloseClientConnections()
		s.Close()
	})
	o := crablet.ClientOptions{}
	if opts != nil {
		o = *opts
	}
	o.APIKey = "crb_test"
	o.BaseURL = s.URL
	client, err := crablet.NewClient(&o)
	if err != nil {
		t.Fatal(err)
	}
	crablet.Quick(client, 0)
	return client, s
}

func answer(status int, body string) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	}
}

func failure(status int, code string) http.HandlerFunc {
	return answer(status, fmt.Sprintf(`{"error": {"code": %q, "message": "It is %s"}}`, code, code))
}

func sandbox(status string) http.HandlerFunc {
	return answer(200, fmt.Sprintf(`{"id": "sbx_1", "name": null, "status": %q, "kept": "memory",
		"createdAt": "2026-12-28T08:00:00.000Z", "expiresAt": null, "network": null}`, status))
}

func hangUp(http.ResponseWriter, *http.Request) { panic(http.ErrAbortHandler) }

var started = answer(202, `{"execId": "exec_1"}`)

// events sends a part of a stream, and ends it cleanly.
func events(parts ...string) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		for _, part := range parts {
			_, _ = io.WriteString(w, part)
		}
		w.(http.Flusher).Flush()
	}
}

// then does one thing after the other for one request.
func then(first http.HandlerFunc, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		first(w, r)
		next(w, r)
	}
}

// hangs until the client is gone.
func hangs(_ http.ResponseWriter, r *http.Request) { <-r.Context().Done() }

func piece(name, id, text string) string {
	data, _ := json.Marshal(map[string]string{"text": text})
	return fmt.Sprintf("id: %s\nevent: %s\ndata: %s\n\n", id, name, data)
}

func out(id, text string) string { return piece("stdout", id, text) }

const (
	start = "event: start\ndata: {\"execId\":\"exec_1\"}\n\n"
	end   = "event: end\ndata: {\"execId\":\"exec_1\",\"status\":\"exited\",\"exitCode\":3}\n\n"
	lost  = "event: end\ndata: {\"execId\":\"exec_1\",\"status\":\"lost\",\"exitCode\":null}\n\n"
)

// eventually waits until something is so.
func eventually(t *testing.T, what string, is func() bool) {
	t.Helper()
	for range 400 {
		if is() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("never happened: %s", what)
}

func must[T any](t *testing.T) func(T, error) T {
	return func(value T, err error) T {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
		return value
	}
}
