package crablet_test

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	crablet "github.com/crablethq/crablet-sdk/go"
)

// socket accepts a WebSocket and hands it over.
func socket(t *testing.T, use func(*websocket.Conn)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		defer conn.CloseNow()
		use(conn)
	}
}

func TestTerminal(t *testing.T) {
	var mu sync.Mutex
	var messages []string
	got := func() string {
		mu.Lock()
		defer mu.Unlock()
		return strings.Join(messages, " ")
	}
	leave := make(chan struct{})
	client, api := serve(t, nil, socket(t, func(conn *websocket.Conn) {
		ctx := context.Background()
		_ = conn.Write(ctx, websocket.MessageBinary, []byte("$ "))
		_ = conn.Write(ctx, websocket.MessageText, []byte(`{"type":"history"}`))
		_ = conn.Write(ctx, websocket.MessageBinary, []byte("🦀"))
		go func() {
			<-leave
			_ = conn.Write(ctx, websocket.MessageBinary, []byte("bye"))
			_ = conn.Close(websocket.StatusNormalClosure, "The shell exited")
		}()
		for {
			kind, data, err := conn.Read(ctx)
			if err != nil {
				return
			}
			mu.Lock()
			messages = append(messages, kind.String()+":"+string(data))
			mu.Unlock()
		}
	}))

	// What bounds the opening doesn't end the terminal.
	ctx, cancel := context.WithCancel(t.Context())
	terminal := must[*crablet.Terminal](t)(client.Sandbox("sbx_1").OpenTerminal(ctx, &crablet.TerminalOptions{Cols: 100, Rows: 30}))
	cancel()
	defer terminal.Close()
	api.expect(t, "GET /v1/sandboxes/sbx_1/terminal?cols=100&rows=30")
	if key := api.seen()[0].header.Get("Authorization"); key != "Bearer crb_test" {
		t.Errorf("sent %q", key)
	}

	must[int](t)(io.WriteString(terminal, "ls\r"))
	if err := terminal.Resize(120, 40); err != nil {
		t.Error(err)
	}
	want := `MessageBinary:ls` + "\r" + ` MessageText:{"cols":120,"rows":40,"type":"resize"}`
	eventually(t, "typing and resizing", func() bool { return got() == want })

	buffer := make([]byte, 3)
	var text string
	for range 3 {
		text += string(buffer[:must[int](t)(terminal.Read(buffer))])
	}
	if text != "$ 🦀" {
		t.Errorf("printed %q", text)
	}
	want += ` MessageText:{"bytes":2,"type":"ack"} MessageText:{"bytes":3,"type":"ack"} MessageText:{"bytes":1,"type":"ack"}`
	eventually(t, "acknowledging what was read", func() bool { return got() == want })

	// What was printed before the end still comes.
	close(leave)
	if rest := must[[]byte](t)(io.ReadAll(terminal)); string(rest) != "bye" {
		t.Errorf("printed %q", rest)
	}
	if _, err := terminal.Read(buffer); err != io.EOF {
		t.Errorf("got %v", err)
	}
	var broken *crablet.ConnectionError
	if _, err := terminal.Write([]byte("x")); !errors.As(err, &broken) {
		t.Errorf("got %v", err)
	}
}

func TestSaysWhyATerminalEnded(t *testing.T) {
	closes := func(code websocket.StatusCode) http.HandlerFunc {
		return socket(t, func(conn *websocket.Conn) { _ = conn.Close(code, "") })
	}
	client, _ := serve(t, nil, closes(websocket.StatusGoingAway), closes(websocket.StatusPolicyViolation),
		socket(t, func(conn *websocket.Conn) { _ = conn.CloseNow() }))
	open := func() *crablet.Terminal {
		return must[*crablet.Terminal](t)(client.Sandbox("sbx_1").OpenTerminal(t.Context(), nil))
	}
	if _, err := open().Read(make([]byte, 1)); err != crablet.ErrSandboxStopped {
		t.Errorf("got %v", err)
	}
	for range 2 {
		var broken *crablet.ConnectionError
		if _, err := open().Read(make([]byte, 1)); !errors.As(err, &broken) {
			t.Errorf("got %v", err)
		}
	}
}

func TestOpensAShellOfItsOwnAndSaysHowItEnded(t *testing.T) {
	client, api := serve(t, nil, socket(t, func(conn *websocket.Conn) {
		ctx := context.Background()
		_ = conn.Write(ctx, websocket.MessageBinary, []byte("bye"))
		_ = conn.Write(ctx, websocket.MessageText, []byte(`{"type":"exit","exitCode":3}`))
		_ = conn.Close(websocket.StatusNormalClosure, "The shell exited")
	}))
	terminal := must[*crablet.Terminal](t)(client.Sandbox("sbx_1").OpenTerminal(t.Context(), &crablet.TerminalOptions{
		New: true, Cwd: "/a b", Env: map[string]string{"MODE": "test"},
	}))
	if code := terminal.ExitCode(); code != -1 {
		t.Errorf("got %d before the end", code)
	}
	if text := must[[]byte](t)(io.ReadAll(terminal)); string(text) != "bye" || terminal.ExitCode() != 3 {
		t.Errorf("got %q and %d", text, terminal.ExitCode())
	}
	api.expect(t, "GET /v1/sandboxes/sbx_1/terminal?cwd=%2Fa+b&new=true")
	if env := api.seen()[0].header.Get("X-Crablet-Env"); env != "eyJNT0RFIjoidGVzdCJ9" {
		t.Errorf("sent %q", env)
	}
}

func TestClosingATerminalEndsItsReader(t *testing.T) {
	client, _ := serve(t, nil, socket(t, func(conn *websocket.Conn) { _, _, _ = conn.Read(context.Background()) }))
	terminal := must[*crablet.Terminal](t)(client.Sandbox("sbx_1").OpenTerminal(t.Context(), nil))
	ended := make(chan error)
	go func() {
		_, err := terminal.Read(make([]byte, 1))
		ended <- err
	}()
	time.Sleep(20 * time.Millisecond)
	start := time.Now()
	if err := terminal.Close(); err != nil {
		t.Error(err)
	}
	if err := <-ended; err != net.ErrClosed {
		t.Errorf("got %v", err)
	}
	if took := time.Since(start); took > time.Second {
		t.Errorf("took %s", took)
	}
	if _, err := terminal.Write([]byte("too late")); err != net.ErrClosed {
		t.Errorf("got %v", err)
	}
	if err := terminal.Close(); err != nil {
		t.Error(err)
	}
}

func TestSaysWhyATerminalDidntOpen(t *testing.T) {
	client, _ := serve(t, nil, failure(409, "sandbox_not_running"), hangs)
	_, err := client.Sandbox("sbx_1").OpenTerminal(t.Context(), nil)
	var refusal *crablet.APIError
	if !errors.As(err, &refusal) || refusal.Code != crablet.CodeSandboxNotRunning {
		t.Errorf("got %v", err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Millisecond)
	defer cancel()
	if _, err := client.Sandbox("sbx_1").OpenTerminal(ctx, nil); !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("got %v", err)
	}
}

func TestSSH(t *testing.T) {
	const key = "ssh-ed25519 AAAA+/="
	client, api := serve(t, nil, socket(t, func(conn *websocket.Conn) {
		ctx := context.Background()
		_ = conn.Write(ctx, websocket.MessageBinary, []byte{0, 255})
		kind, data, _ := conn.Read(ctx)
		_ = conn.Write(ctx, kind, data)
		_ = conn.Close(websocket.StatusNormalClosure, "The connection ended")
	}), failure(409, "sandbox_not_running"))
	ctx, cancel := context.WithCancel(t.Context())
	conn := must[net.Conn](t)(client.Sandbox("sbx_1").ConnectSSH(ctx, key+"\n", nil))
	cancel()
	must[int](t)(conn.Write([]byte{1, 2, 3}))
	if data := must[[]byte](t)(io.ReadAll(conn)); string(data) != "\x00\xff\x01\x02\x03" {
		t.Errorf("got %v", data)
	}
	conn.Close()
	_, query, _ := strings.Cut(api.seen()[0].what, "?")
	if values, _ := url.ParseQuery(query); values.Get("publicKey") != key || values.Has("background") {
		t.Errorf("sent %q", query)
	}

	_, err := client.Sandbox("sbx_1").ConnectSSH(t.Context(), key, &crablet.SSHOptions{Background: true})
	var refusal *crablet.APIError
	if !errors.As(err, &refusal) || refusal.Code != crablet.CodeSandboxNotRunning {
		t.Errorf("got %v", err)
	}
	if !strings.Contains(api.seen()[1].what, "background=true") {
		t.Errorf("sent %q", api.seen()[1].what)
	}
}
