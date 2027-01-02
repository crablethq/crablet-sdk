package crablet_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	crablet "github.com/crablethq/crablet-sdk/go"
)

func TestSendsTheKeyAndWhoIsAsking(t *testing.T) {
	client, api := serve(t, &crablet.ClientOptions{
		UserAgent: "my-agent/1.2",
		Header:    http.Header{"X-Extra": {"yes"}},
	}, sandbox("running"))
	must[*crablet.Sandbox](t)(client.Sandboxes.Get(t.Context(), "sbx_1"))
	api.expect(t, "GET /v1/sandboxes/sbx_1")
	for name, want := range map[string]string{
		"Authorization": "Bearer crb_test",
		"User-Agent":    "my-agent/1.2 crablet-sdk-go/" + crablet.Version,
		"X-Extra":       "yes",
	} {
		if got := api.seen()[0].header.Get(name); got != want {
			t.Errorf("%s is %q instead of %q", name, got, want)
		}
	}
}

func TestAnOddIDCantSendItElsewhere(t *testing.T) {
	client, api := serve(t, nil, sandbox("running"))
	must[*crablet.SandboxInfo](t)(client.Sandbox("../usage?x=").Get(t.Context()))
	api.expect(t, "GET /v1/sandboxes/..%2Fusage%3Fx=")
}

func TestReadsTheEnvironmentAndWantsAKey(t *testing.T) {
	t.Setenv("CRABLET_API_KEY", "")
	if _, err := crablet.NewClient(nil); err == nil || !strings.Contains(err.Error(), "CRABLET_API_KEY") {
		t.Errorf("got %v", err)
	}
	_, api := serve(t, nil, sandbox("running"))
	t.Setenv("CRABLET_API_KEY", "crb_env")
	t.Setenv("CRABLET_API_URL", api.URL+"/")
	client := must[*crablet.Client](t)(crablet.NewClient(nil))
	must[*crablet.Sandbox](t)(client.Sandboxes.Get(t.Context(), "sbx_1"))
	api.expect(t, "GET /v1/sandboxes/sbx_1")
	if got := api.seen()[0].header.Get("Authorization"); got != "Bearer crb_env" {
		t.Errorf("got %q", got)
	}
}

func TestNeverPrintsSecrets(t *testing.T) {
	client, _ := serve(t, nil, sandbox("running"))
	made := must[*crablet.Sandbox](t)(client.Sandboxes.Get(t.Context(), "sbx_1"))
	network := crablet.Network{Secrets: []crablet.Secret{{Host: "api.test", Header: "X-Key", Value: "crb_test"}}}
	login := crablet.RegistryLogin{Username: "me", Password: "crb_test"}
	things := []any{client, *client, made, made.Command("exec_1"), made.Files, network, &network, login, &login}
	for _, format := range []string{"%v", "%+v", "%#v", "%s"} {
		if shown := fmt.Sprintf(format, things); strings.Contains(shown, "crb_test") {
			t.Errorf("%s shows it: %s", format, shown)
		}
		for _, thing := range things {
			if shown := fmt.Sprintf(format, thing); strings.Contains(shown, "crb_test") {
				t.Errorf("%s shows it: %s", format, shown)
			}
		}
	}
}

func TestRepeatsWhatIsSafeToRepeat(t *testing.T) {
	client, api := serve(t, nil, hangUp, failure(502, "provider_error"), sandbox("running"))
	must[*crablet.Sandbox](t)(client.Sandboxes.Get(t.Context(), "sbx_1"))
	if n := len(api.seen()); n != 3 {
		t.Errorf("sent %d requests", n)
	}
}

func TestGivesUpAfterMaxRetries(t *testing.T) {
	for retries, want := range map[int]int{1: 2, -1: 1} {
		client, api := serve(t, &crablet.ClientOptions{MaxRetries: retries},
			failure(500, "internal_error"), failure(500, "internal_error"))
		_, err := client.Usage(t.Context(), nil)
		var refusal *crablet.APIError
		if !errors.As(err, &refusal) || refusal.StatusCode != 500 || refusal.Code != crablet.CodeInternalError {
			t.Errorf("got %v", err)
		}
		if n := len(api.seen()); n != want {
			t.Errorf("sent %d requests with %d retries", n, retries)
		}
	}
}

func TestNeverRepeatsWhatIsnt(t *testing.T) {
	for name, call := range map[string]func(context.Context, *crablet.Client) error{
		"create": func(ctx context.Context, c *crablet.Client) error {
			_, err := c.Sandboxes.Create(ctx, nil)
			return err
		},
		"start": func(ctx context.Context, c *crablet.Client) error {
			_, err := c.Sandbox("sbx_1").Start(ctx, "ls", nil)
			return err
		},
		"snapshot": func(ctx context.Context, c *crablet.Client) error {
			_, err := c.Sandbox("sbx_1").Snapshot(ctx, nil)
			return err
		},
		"fork": func(ctx context.Context, c *crablet.Client) error {
			_, err := c.Sandbox("sbx_1").Fork(ctx, nil)
			return err
		},
		"upload of a stream": func(ctx context.Context, c *crablet.Client) error {
			return c.Sandbox("sbx_1").Files.WriteFrom(ctx, "/a", strings.NewReader("x"))
		},
	} {
		t.Run(name, func(t *testing.T) {
			client, api := serve(t, nil, hangUp, hangUp)
			err := call(t.Context(), client)
			var broken *crablet.ConnectionError
			if !errors.As(err, &broken) || broken.Err == nil {
				t.Errorf("got %v", err)
			}
			if n := len(api.seen()); n != 1 {
				t.Errorf("sent %d requests", n)
			}
		})
	}
}

func TestAWorkspacesLimitIsFinal(t *testing.T) {
	client, api := serve(t, nil, failure(429, "sandbox_limit_reached"))
	err := client.Sandbox("sbx_1").Resume(t.Context(), nil)
	var refusal *crablet.APIError
	if !errors.As(err, &refusal) || refusal.Code != crablet.CodeSandboxLimitReached {
		t.Errorf("got %v", err)
	}
	api.expect(t, "POST /v1/sandboxes/sbx_1/resume")
}

func TestWaitsAsLongAsRetryAfterSays(t *testing.T) {
	client, _ := serve(t, nil, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Retry-After", "1")
		answer(503, "busy")(w, r)
	}, sandbox("running"))
	start := time.Now()
	must[*crablet.Sandbox](t)(client.Sandboxes.Get(t.Context(), "sbx_1"))
	if waited := time.Since(start); waited < time.Second {
		t.Errorf("waited %s", waited)
	}
}

func TestExplainsAnAnswerThatIsntTheAPIs(t *testing.T) {
	client, _ := serve(t, nil, answer(403, "<html>"))
	_, err := client.Usage(t.Context(), nil)
	var refusal *crablet.APIError
	if !errors.As(err, &refusal) || refusal.Code != "" || err.Error() != "crablet: the API answered 403 Forbidden" {
		t.Errorf("got %v", err)
	}
}

func TestStopsWithItsContext(t *testing.T) {
	client, _ := serve(t, nil, hangs)
	reason := errors.New("changed my mind")
	ctx, cancel := context.WithCancelCause(t.Context())
	time.AfterFunc(20*time.Millisecond, func() { cancel(reason) })
	_, err := client.Usage(ctx, nil)
	if !errors.Is(err, context.Canceled) || !errors.Is(err, reason) {
		t.Errorf("got %v", err)
	}
}

func TestCreatesAndDeletes(t *testing.T) {
	client, api := serve(t, nil, sandbox("running"), sandbox("stopped"), sandbox("running"), sandbox("running"))
	made := must[*crablet.Sandbox](t)(client.Sandboxes.Create(t.Context(), &crablet.CreateSandboxOptions{
		Name:    "Fix it",
		Timeout: 1500 * time.Millisecond,
		Network: &crablet.Network{AllowedHosts: []string{}},
	}))
	if info := made.Info(); made.ID != "sbx_1" || info.Status != crablet.StatusRunning || !info.ExpiresAt.IsZero() || info.CreatedAt.IsZero() {
		t.Errorf("got %+v", info)
	}
	if err := made.Delete(t.Context()); err != nil || made.Info().Status != crablet.StatusStopped {
		t.Errorf("got %v and %+v", err, made.Info())
	}
	must[*crablet.Sandbox](t)(client.Sandboxes.Create(t.Context(), &crablet.CreateSandboxOptions{SnapshotID: "snap_1"}))
	must[*crablet.Sandbox](t)(client.Sandboxes.Create(t.Context(), &crablet.CreateSandboxOptions{Repo: "https://github.com/acme/app"}))
	api.expect(t, "POST /v1/sandboxes", "DELETE /v1/sandboxes/sbx_1", "POST /v1/sandboxes", "POST /v1/sandboxes")
	if got, want := api.seen()[0].body, `{"image":"base","size":"small","timeoutSeconds":2,"name":"Fix it","network":{"allowedHosts":[]}}`; got != want {
		t.Errorf("sent %s", got)
	}
	// Its snapshot decides about the image and the size.
	if got := api.seen()[2].body; got != `{"snapshotId":"snap_1"}` {
		t.Errorf("sent %s", got)
	}
	if got := api.seen()[3].body; got != `{"repo":"https://github.com/acme/app"}` {
		t.Errorf("sent %s", got)
	}
}

func TestLabelsVariablesAndBothTimeouts(t *testing.T) {
	client, api := serve(t, nil,
		answer(201, `{"id": "sbx_1", "labels": {"team": "web"}, "timeoutSeconds": 900, "idleTimeoutSeconds": 60}`),
		answer(200, `{"sandboxes": [], "pageSize": 25}`),
		answer(201, `{"sandboxes": []}`))
	labels := map[string]string{"team": "web"}
	made := must[*crablet.Sandbox](t)(client.Sandboxes.Create(t.Context(), &crablet.CreateSandboxOptions{
		Timeout: 15 * time.Minute, IdleTimeout: time.Minute, Labels: labels, Env: map[string]string{"MODE": "test"},
	}))
	if got := made.Info(); got.Labels["team"] != "web" || got.TimeoutSeconds != 900 || got.IdleTimeoutSeconds != 60 {
		t.Errorf("got %+v", got)
	}
	must[*crablet.SandboxPage](t)(client.Sandboxes.List(t.Context(), &crablet.ListSandboxesOptions{
		Status: []crablet.Status{crablet.StatusRunning, crablet.StatusPaused}, Labels: labels,
	}))
	// An empty map takes the labels away.
	must[[]*crablet.Sandbox](t)(made.Fork(t.Context(), &crablet.ForkOptions{Labels: map[string]string{}}))
	api.expect(t, "POST /v1/sandboxes", "GET /v1/sandboxes?label=team%3Dweb&status=running&status=paused", "POST /v1/sandboxes/sbx_1/fork")
	if got := api.seen()[0].body; got != `{"image":"base","size":"small","idleTimeoutSeconds":60,"timeoutSeconds":900,"labels":{"team":"web"},"env":{"MODE":"test"}}` {
		t.Errorf("sent %s", got)
	}
	if got := api.seen()[2].body; got != `{"labels":{}}` {
		t.Errorf("sent %s", got)
	}
}

func TestASandboxByItsIDHasNoInfoYet(t *testing.T) {
	client, api := serve(t, nil)
	if info := client.Sandbox("sbx_1").Info(); info != nil {
		t.Errorf("got %+v", info)
	}
	api.expect(t)
}

func TestGoesThroughAllPages(t *testing.T) {
	page := func(first, count int) http.HandlerFunc {
		var found []string
		for i := range count {
			found = append(found, fmt.Sprintf(`{"id": "sbx_%d"}`, first+i))
		}
		return answer(200, fmt.Sprintf(`{"sandboxes": [%s], "pageSize": 25, "total": 27}`, strings.Join(found, ",")))
	}
	// The first one of the second page moved there meanwhile.
	client, api := serve(t, nil, page(0, 25), page(24, 3), page(0, 25), page(0, 25), failure(401, "unauthorized"))
	n := 0
	for found, err := range client.Sandboxes.All(t.Context(), &crablet.ListSandboxesOptions{Sort: crablet.SortSize, Order: crablet.OrderAscending}) {
		if err != nil {
			t.Fatal(err)
		}
		if want := fmt.Sprintf("sbx_%d", n); found.ID != want {
			t.Errorf("got %s instead of %s", found.ID, want)
		}
		n++
	}
	if n != 27 {
		t.Errorf("got %d", n)
	}
	for range client.Sandboxes.All(t.Context(), nil) {
		break
	}
	var last error
	for _, err := range client.Sandboxes.All(t.Context(), nil) {
		last = err
	}
	if last == nil {
		t.Error("the error is missing")
	}
	api.expect(t, "GET /v1/sandboxes?order=asc&page=1&sort=size", "GET /v1/sandboxes?order=asc&page=2&sort=size",
		"GET /v1/sandboxes?page=1", "GET /v1/sandboxes?page=1", "GET /v1/sandboxes?page=2")
}

func TestPausesAndResumes(t *testing.T) {
	client, api := serve(t, nil, sandbox("pausing"), sandbox("paused"), sandbox("running"), sandbox("pausing"), sandbox("stopped"))
	s := client.Sandbox("sbx_1")
	if err := s.Pause(t.Context()); err != nil || s.Info().Status != crablet.StatusPaused || s.Info().Kept != crablet.KeptMemory {
		t.Errorf("got %v and %+v", err, s.Info())
	}
	if err := s.Resume(t.Context(), &crablet.ResumeOptions{IdleTimeout: time.Minute, Restart: true}); err != nil {
		t.Error(err)
	}
	if got := api.seen()[2].body; got != `{"idleTimeoutSeconds":60,"restart":true}` {
		t.Errorf("sent %s", got)
	}
	if err := s.Pause(t.Context()); err == nil || err.Error() != "crablet: sandbox sbx_1 is stopped instead of paused" {
		t.Errorf("got %v", err)
	}
}

func TestSnapshotsOfDockerImages(t *testing.T) {
	building := answer(202, `{"id": "snap_1", "status": "building"}`)
	client, api := serve(t, nil, building, building, answer(200, `{"id": "snap_1", "status": "ready"}`),
		answer(200, `{"id": "snap_2", "status": "failed", "failure": "No such image"}`))
	made := must[*crablet.SnapshotInfo](t)(client.Snapshots.CreateFromImage(t.Context(), "acme/app",
		&crablet.CreateFromImageOptions{Registry: &crablet.RegistryLogin{Username: "me", Password: "s3cret"}}))
	if got := api.seen()[0].body; got != `{"fromImage":"acme/app","registry":{"username":"me","password":"s3cret"}}` {
		t.Errorf("sent %s", got)
	}
	ready := must[*crablet.SnapshotInfo](t)(client.Snapshots.WaitUntilReady(t.Context(), made.ID))
	if ready.Status != crablet.SnapshotReady {
		t.Errorf("got %+v", ready)
	}
	_, err := client.Snapshots.WaitUntilReady(t.Context(), "snap_2")
	var failed *crablet.SnapshotFailedError
	if !errors.As(err, &failed) || failed.SnapshotID != "snap_2" || failed.Reason != "No such image" {
		t.Errorf("got %v", err)
	}
}

func TestFiles(t *testing.T) {
	written := answer(200, `{"path": "/a b", "size": 4}`)
	big := bytes.Repeat([]byte("crab"), 100_000)
	client, api := serve(t, nil, hangUp, written, written, written, answer(200, string(big)), answer(200, ""),
		func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Length", "10")
			_, _ = io.WriteString(w, "half")
			w.(http.Flusher).Flush()
			hangUp(w, r)
		}, answer(204, ""))
	files := client.Sandbox("sbx_1").Files

	if err := files.Write(t.Context(), "/a b", []byte("🦀")); err != nil {
		t.Error(err)
	}
	if err := files.Write(t.Context(), "/empty", nil); err != nil {
		t.Error(err)
	}
	name := filepath.Join(t.TempDir(), "big")
	if err := os.WriteFile(name, big, 0o600); err != nil {
		t.Fatal(err)
	}
	file := must[*os.File](t)(os.Open(name))
	defer file.Close()
	if err := files.WriteFrom(t.Context(), "/big", file); err != nil {
		t.Error(err)
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		t.Errorf("it closed a file that it didn't open: %v", err)
	}
	seen := api.seen()
	if seen[1].what != "PUT /v1/sandboxes/sbx_1/files?path=%2Fa+b" || seen[1].body != "🦀" || seen[2].body != "" || seen[3].body != string(big) {
		t.Error("the uploads aren't right")
	}

	download := must[*crablet.Download](t)(files.Open(t.Context(), "/big"))
	data := must[[]byte](t)(io.ReadAll(download))
	download.Close()
	if !bytes.Equal(data, big) {
		t.Errorf("got %d bytes", len(data))
	}
	if data := must[[]byte](t)(files.Read(t.Context(), "/empty")); len(data) != 0 {
		t.Errorf("got %q", data)
	}
	var broken *crablet.ConnectionError
	if data, err := files.Read(t.Context(), "/half"); !errors.As(err, &broken) || data != nil {
		t.Errorf("got %q and %v", data, err)
	}
	if err := files.Delete(t.Context(), "/big", &crablet.DeleteFileOptions{Recursive: true}); err != nil {
		t.Error(err)
	}
	if got := api.seen()[7].what; got != "DELETE /v1/sandboxes/sbx_1/files?path=%2Fbig&recursive=true" {
		t.Errorf("sent %s", got)
	}
}

func TestAPreviewKeepsWhatIsLeftOut(t *testing.T) {
	preview := answer(201, `{"port": 3000, "access": "link", "url": "https://3000.test"}`)
	client, api := serve(t, nil, preview, preview)
	previews := client.Sandbox("sbx_1").Previews
	must[*crablet.Preview](t)(previews.Open(t.Context(), 3000, nil))
	must[*crablet.Preview](t)(previews.Open(t.Context(), 3000, &crablet.OpenPreviewOptions{Access: crablet.AccessLink, Background: new(false)}))
	if got := api.seen()[0].body; got != `{"port":3000}` {
		t.Errorf("sent %s", got)
	}
	if got := api.seen()[1].body; got != `{"port":3000,"access":"link","background":false}` {
		t.Errorf("sent %s", got)
	}
}

func TestNoExitCodeIsntSuccess(t *testing.T) {
	var info crablet.CommandInfo
	if err := json.Unmarshal([]byte(`{"execId": "exec_1", "status": "running", "exitCode": null}`), &info); err != nil {
		t.Fatal(err)
	}
	if info.ExitCode != -1 || info.ID != "exec_1" {
		t.Errorf("got %+v", info)
	}
}

func TestNeverPauses(t *testing.T) {
	client, api := serve(t, nil, sandbox("running"))
	if _, err := client.Sandboxes.Create(t.Context(), &crablet.CreateSandboxOptions{IdleTimeout: crablet.Never}); err != nil {
		t.Fatal(err)
	}
	if got := api.seen()[0].body; got != `{"image":"base","size":"small","idleTimeoutSeconds":0}` {
		t.Errorf("sent %s", got)
	}
}
