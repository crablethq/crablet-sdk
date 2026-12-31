package crablet_test

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"reflect"
	"testing"
	"time"

	crablet "github.com/crablethq/crablet-sdk/go"
)

func TestCarriesOnWhereTheConnectionBroke(t *testing.T) {
	client, api := serve(t, nil,
		then(events(": keepalive\n\n", out("2-0", "a\n"), out("4-0", "b\n"), "id: 6-0\nevent: std"), hangUp),
		// Ends cleanly, but without an end event.
		events(out("6-0", "c\n")),
		failure(502, "provider_error"),
		events(piece("stderr", "6-2", "!\n"), end),
	)
	var live bytes.Buffer
	result, err := client.Sandbox("sbx_1").Command("exec_1").Wait(t.Context(), &crablet.WaitOptions{Stdout: &live})
	if want := (crablet.CommandResult{ExitCode: 3, Stdout: "a\nb\nc\n", Stderr: "!\n"}); err != nil || result != want {
		t.Errorf("got %+v and %v", result, err)
	}
	if live.String() != "a\nb\nc\n" {
		t.Errorf("wrote %q", live.String())
	}
	var after []string
	for _, request := range api.seen() {
		after = append(after, request.header.Get("Last-Event-ID"))
	}
	if want := []string{"", "4-0", "6-0", "6-0"}; !reflect.DeepEqual(after, want) {
		t.Errorf("continued after %q", after)
	}
}

func TestStartsBehindAfter(t *testing.T) {
	client, api := serve(t, nil, events(out("4-0", "b\r\n🦀"), lost))
	var seen []crablet.CommandEvent
	for event, err := range client.Sandbox("sbx_1").Command("exec_1").Stream(t.Context(), &crablet.StreamOptions{After: "2-0"}) {
		if err != nil {
			t.Fatal(err)
		}
		seen = append(seen, event)
	}
	want := []crablet.CommandEvent{
		{Type: crablet.EventStdout, Text: "b\r\n🦀", ID: "4-0", ExitCode: -1},
		{Type: crablet.EventEnd, Status: crablet.CommandLost, ExitCode: -1},
	}
	if !reflect.DeepEqual(seen, want) {
		t.Errorf("got %+v", seen)
	}
	if got := api.seen()[0].header.Get("Last-Event-ID"); got != "2-0" {
		t.Errorf("continued after %q", got)
	}
}

func TestGivesUpWhenAStreamKeepsBreaking(t *testing.T) {
	client, api := serve(t, &crablet.ClientOptions{MaxRetries: 1}, events(), events())
	_, err := client.Sandbox("sbx_1").Command("exec_1").Wait(t.Context(), nil)
	var broken *crablet.ConnectionError
	if !errors.As(err, &broken) {
		t.Errorf("got %v", err)
	}
	if n := len(api.seen()); n != 2 {
		t.Errorf("sent %d requests", n)
	}
}

func TestNoticesAConnectionThatWentSilent(t *testing.T) {
	client, _ := serve(t, nil, then(events(out("2-0", "a")), hangs), hangs, events(out("4-0", "b"), end))
	crablet.Quick(client, 50*time.Millisecond)
	var text string
	for event, err := range client.Sandbox("sbx_1").Command("exec_1").Stream(t.Context(), nil) {
		if err != nil {
			t.Fatal(err)
		}
		text += event.Text
		// Someone who takes long to handle an event isn't a dead connection.
		time.Sleep(80 * time.Millisecond)
	}
	if text != "ab" {
		t.Errorf("got %q", text)
	}

	silent, _ := serve(t, &crablet.ClientOptions{MaxRetries: -1}, hangs)
	crablet.Quick(silent, 20*time.Millisecond)
	_, err := silent.Sandbox("sbx_1").Command("exec_1").Wait(t.Context(), nil)
	var broken *crablet.ConnectionError
	if !errors.As(err, &broken) || errors.Is(err, context.Canceled) {
		t.Errorf("got %v", err)
	}
}

func TestHangsUpWhenTheLoopEndsEarly(t *testing.T) {
	left := make(chan struct{})
	client, _ := serve(t, nil, then(events(out("2-0", "a")), func(w http.ResponseWriter, r *http.Request) {
		hangs(w, r)
		close(left)
	}))
	for range client.Sandbox("sbx_1").Command("exec_1").Stream(t.Context(), nil) {
		break
	}
	select {
	case <-left:
	case <-time.After(5 * time.Second):
		t.Error("the connection stayed open")
	}
}

func TestRuns(t *testing.T) {
	client, api := serve(t, nil, started, events(out("2-0", "42\n"), end))
	result, err := client.Sandbox("sbx_1").Run(t.Context(), "false", &crablet.RunOptions{Cwd: "/tmp", Env: map[string]string{"A": "1"}})
	if want := (crablet.CommandResult{ExitCode: 3, Stdout: "42\n"}); err != nil || result != want {
		t.Errorf("got %+v and %v", result, err)
	}
	api.expect(t, "POST /v1/sandboxes/sbx_1/exec", "GET /v1/sandboxes/sbx_1/execs/exec_1/stream")
	if got := api.seen()[0].body; got != `{"command":"false","cwd":"/tmp","env":{"A":"1"},"detach":true}` {
		t.Errorf("sent %s", got)
	}
}

func TestRunsInOneRequest(t *testing.T) {
	client, api := serve(t, nil, events(start, out("2-0", "42\n"), end))
	var live bytes.Buffer
	result, err := client.Sandbox("sbx_1").Run(t.Context(), "false", &crablet.RunOptions{Stdout: &live})
	if want := (crablet.CommandResult{ExitCode: 3, Stdout: "42\n"}); err != nil || result != want || live.String() != "42\n" {
		t.Errorf("got %+v, %q and %v", result, live.String(), err)
	}
	api.expect(t, "POST /v1/sandboxes/sbx_1/exec")
	if got := api.seen()[0].header.Get("Accept"); got != "text/event-stream" {
		t.Errorf("accepts %q", got)
	}
}

func TestCarriesOnByTheCommandsID(t *testing.T) {
	client, api := serve(t, nil, then(events(start, out("2-0", "a")), hangs), events(out("4-0", "b"), end))
	crablet.Quick(client, 50*time.Millisecond)
	result, err := client.Sandbox("sbx_1").Run(t.Context(), "make", nil)
	if err != nil || result.Stdout != "ab" {
		t.Errorf("got %+v and %v", result, err)
	}
	api.expect(t, "POST /v1/sandboxes/sbx_1/exec", "GET /v1/sandboxes/sbx_1/execs/exec_1/stream")
	if got := api.seen()[1].header.Get("Last-Event-ID"); got != "2-0" {
		t.Errorf("continued after %q", got)
	}
}

func TestNeverRunsACommandTwice(t *testing.T) {
	for _, broken := range []http.HandlerFunc{events(), hangUp, failure(502, "provider_error")} {
		client, api := serve(t, nil, broken)
		if _, err := client.Sandbox("sbx_1").Run(t.Context(), "make", nil); err == nil {
			t.Error("there was no error")
		}
		api.expect(t, "POST /v1/sandboxes/sbx_1/exec")
	}
}

func TestStopsACommandThatItFollows(t *testing.T) {
	left := make(chan struct{})
	client, api := serve(t, nil, then(events(start, out("2-0", "half")), func(w http.ResponseWriter, r *http.Request) {
		hangs(w, r)
		close(left)
	}), answer(200, `{"status": "exited", "exitCode": 143}`))
	ctx, cancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
	defer cancel()
	result, err := client.Sandbox("sbx_1").Run(ctx, "sleep 60", nil)
	if !errors.Is(err, context.DeadlineExceeded) || result.Stdout != "half" {
		t.Errorf("got %+v and %v", result, err)
	}
	api.expect(t, "POST /v1/sandboxes/sbx_1/exec", kill)
	select {
	case <-left:
	case <-time.After(5 * time.Second):
		t.Error("the connection stayed open")
	}
}

func TestSaysWhenACommandWasLost(t *testing.T) {
	client, _ := serve(t, nil, started, events(out("2-0", "half"), lost))
	result, err := client.Sandbox("sbx_1").Run(t.Context(), "sleep 60", nil)
	var gone *crablet.CommandLostError
	if !errors.As(err, &gone) || gone.CommandID != "exec_1" {
		t.Errorf("got %v", err)
	}
	if want := (crablet.CommandResult{ExitCode: -1, Stdout: "half"}); result != want {
		t.Errorf("got %+v", result)
	}
}

const kill = "POST /v1/sandboxes/sbx_1/execs/exec_1/kill"

func TestStopsACommandWithItsContext(t *testing.T) {
	running := answer(200, `{"execId": "exec_1", "status": "running", "exitCode": null}`)
	client, api := serve(t, nil, started, then(events(out("2-0", "half")), hangs), running, running)
	ctx, cancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
	defer cancel()
	result, err := client.Sandbox("sbx_1").Run(ctx, "sleep 60", nil)
	if !errors.Is(err, context.DeadlineExceeded) || result.Stdout != "half" || result.ExitCode != -1 {
		t.Errorf("got %+v and %v", result, err)
	}
	api.expect(t, "POST /v1/sandboxes/sbx_1/exec", "GET /v1/sandboxes/sbx_1/execs/exec_1/stream", kill, kill)
	if api.seen()[2].body != `{"signal":"SIGTERM"}` || api.seen()[3].body != `{"signal":"SIGKILL"}` {
		t.Errorf("sent %+v", api.seen()[2:])
	}
}

func TestStopsACommandThatStartedAfterItsContextEnded(t *testing.T) {
	client, api := serve(t, nil, func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(150 * time.Millisecond)
		started(w, r)
	}, answer(200, `{"status": "exited", "exitCode": 143}`))
	ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	_, err := client.Sandbox("sbx_1").Run(ctx, "sleep 60", nil)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("got %v", err)
	}
	api.expect(t, "POST /v1/sandboxes/sbx_1/exec", kill)
}

func TestDoesntWaitForeverForAStart(t *testing.T) {
	client, _ := serve(t, nil, hangs)
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Millisecond)
	defer cancel()
	start := time.Now()
	if _, err := client.Sandbox("sbx_1").Run(ctx, "ls", nil); !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("got %v", err)
	}
	if took := time.Since(start); took > 3*time.Second {
		t.Errorf("took %s", took)
	}
}

type fullDisk struct{}

var errFull = errors.New("the disk is full")

func (fullDisk) Write([]byte) (int, error) { return 0, errFull }

func TestStopsACommandWhoseOutputCantBeWritten(t *testing.T) {
	client, api := serve(t, nil, started, events(piece("stderr", "2-0", "a")), answer(200, `{"status": "exited"}`))
	result, err := client.Sandbox("sbx_1").Run(t.Context(), "yes", &crablet.RunOptions{Stderr: fullDisk{}})
	if !errors.Is(err, errFull) || result.Stderr != "a" {
		t.Errorf("got %+v and %v", result, err)
	}
	api.expect(t, "POST /v1/sandboxes/sbx_1/exec", "GET /v1/sandboxes/sbx_1/execs/exec_1/stream", kill)
}
