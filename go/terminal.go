package crablet

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
)

// Often enough that nothing on the way takes the connection for dead.
const pingInterval = 30 * time.Second

// TerminalOptions are the options of [Sandbox.OpenTerminal].
type TerminalOptions struct {
	// Cols is its width in characters, at most 1000. Default: 80.
	Cols int
	// Rows is its height in lines, at most 1000. Default: 24.
	Rows int
	// Row is for a person's own terminal: the line its cursor is on, from 1. The
	// output then goes on from there, as with ssh, and all of it is there to scroll
	// in. Without it, the output draws a whole screen.
	Row int
	// New opens a shell of its own, which ends when the connection does, instead of
	// the one that keeps running.
	New bool
	// Cwd is where a New shell starts: an absolute path. Default: /workspace.
	Cwd string
	// Env are environment variables of a New shell, at most about 24 KB.
	Env map[string]string
}

// Terminal is a connection to a sandbox's interactive shell. Each API key has one
// shell in it, which keeps running when you disconnect. One that was opened with
// New has its own, which ends with it.
//
// It is an [io.ReadWriteCloser]. One goroutine can read while others write.
type Terminal struct {
	socket  *websocket.Conn
	ctx     context.Context
	cancel  context.CancelFunc
	closing atomic.Bool

	// Of the reading goroutine: the rest of a message, and why there are no more.
	message io.Reader
	err     error
	// -1 until it is known.
	exitCode atomic.Int64
}

// OpenTerminal connects to the sandbox's interactive shell. ctx only bounds the
// connecting: to disconnect, close the terminal.
func (s *Sandbox) OpenTerminal(ctx context.Context, opts *TerminalOptions) (*Terminal, error) {
	o := value(opts)
	query := url.Values{}
	for name, number := range map[string]int{"cols": o.Cols, "rows": o.Rows, "row": o.Row} {
		if number != 0 {
			query.Set(name, strconv.Itoa(number))
		}
	}
	if o.New {
		query.Set("new", "true")
	}
	if o.Cwd != "" {
		query.Set("cwd", o.Cwd)
	}
	header := http.Header{}
	if len(o.Env) > 0 {
		env, err := json.Marshal(o.Env)
		if err != nil {
			return nil, err
		}
		// In a header, because addresses end up in logs.
		header.Set("X-Crablet-Env", base64.StdEncoding.EncodeToString(env))
	}
	socket, err := s.api.dial(ctx, s.path+"/terminal", query, header)
	if err != nil {
		return nil, err
	}
	t := &Terminal{socket: socket}
	t.exitCode.Store(-1)
	t.ctx, t.cancel = context.WithCancel(context.Background())
	go t.ping()
	return t, nil
}

func (t *Terminal) ping() {
	ticker := time.NewTicker(pingInterval)
	defer ticker.Stop()
	for {
		select {
		case <-t.ctx.Done():
			return
		case <-ticker.C:
			if t.control(map[string]any{"type": "ping"}) != nil {
				return
			}
		}
	}
}

// Read gives what the terminal prints, as raw bytes. Keep reading: the shell
// pauses while 1 MiB waits, and the connection closes after 30 seconds of that.
//
// It ends with [io.EOF] when the shell ended; opening the terminal again starts a
// new one. It ends with [ErrSandboxStopped] when the sandbox paused or stopped,
// with [net.ErrClosed] when you closed the terminal, and with a
// [*ConnectionError] when the connection broke; open it again to carry on.
func (t *Terminal) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	for t.err == nil {
		if t.message == nil {
			kind, message, err := t.socket.Reader(t.ctx)
			if err != nil {
				t.end(err)
				break
			}
			if kind != websocket.MessageBinary {
				// Not output. An error in it comes again from the next Reader.
				t.notice(message)
				continue
			}
			t.message = message
		}
		n, err := t.message.Read(p)
		if err == io.EOF {
			t.message = nil
		} else if err != nil {
			t.end(err)
		}
		if n > 0 {
			// If this fails, the next read says why.
			_ = t.control(map[string]any{"type": "ack", "bytes": n})
			return n, nil
		}
	}
	return 0, t.err
}

func (t *Terminal) notice(message io.Reader) {
	var notice struct {
		Type     string `json:"type"`
		ExitCode *int64 `json:"exitCode"`
	}
	data, err := io.ReadAll(message)
	if err == nil && json.Unmarshal(data, &notice) == nil && notice.Type == "exit" && notice.ExitCode != nil {
		t.exitCode.Store(*notice.ExitCode)
	}
}

// ExitCode is the exit code of a shell that was opened with New, once Read gave
// [io.EOF]. Until then, and for the shell that keeps running, it is -1.
func (t *Terminal) ExitCode() int { return int(t.exitCode.Load()) }

func (t *Terminal) end(err error) {
	t.cancel()
	switch {
	case t.closing.Load():
		t.err = net.ErrClosed
	case websocket.CloseStatus(err) == websocket.StatusNormalClosure:
		t.err = io.EOF
	case websocket.CloseStatus(err) == websocket.StatusGoingAway:
		t.err = ErrSandboxStopped
	default:
		t.err = &ConnectionError{"the terminal disconnected", err}
	}
}

// Write types into the shell. Enter is "\r", and Ctrl-C is "\x03".
func (t *Terminal) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if err := t.send(websocket.MessageBinary, p); err != nil {
		return 0, err
	}
	return len(p), nil
}

// Resize changes its size, in characters.
func (t *Terminal) Resize(cols, rows int) error {
	return t.control(map[string]any{"type": "resize", "cols": cols, "rows": rows})
}

// Close disconnects. The shell keeps running, unless it was opened with New.
func (t *Terminal) Close() error {
	if t.closing.Swap(true) {
		return nil
	}
	defer t.cancel()
	// How the other side takes it doesn't matter: the connection is gone.
	_ = t.socket.Close(websocket.StatusNormalClosure, "")
	return nil
}

func (t *Terminal) control(message map[string]any) error {
	data, err := json.Marshal(message)
	if err != nil {
		return err
	}
	return t.send(websocket.MessageText, data)
}

func (t *Terminal) send(kind websocket.MessageType, data []byte) error {
	err := t.socket.Write(t.ctx, kind, data)
	if err == nil {
		return nil
	}
	if t.closing.Load() {
		return net.ErrClosed
	}
	return &ConnectionError{"the terminal disconnected", err}
}

// SSHOptions are the options of [Sandbox.ConnectSSH].
type SSHOptions struct {
	// Background is for an app that stays connected all day. An SSH connection
	// keeps the sandbox from pausing. With this it does so only while something
	// happens in it, not by its heartbeats alone.
	//
	// It doesn't resume a sandbox that paused under the app either, however often
	// the app tries: the error is an [*APIError] with [CodeSandboxNotRunning]. It
	// does if nothing tried for 3 minutes, for example because the computer slept.
	Background bool
}

// ConnectSSH connects to an SSH server in the sandbox, for an SSH client such as
// golang.org/x/crypto/ssh to talk through. Log in as the user "crablet".
//
// publicKey is who may log in, such as "ssh-ed25519 AAAA…": what a .pub file
// holds. ctx only bounds the connecting.
func (s *Sandbox) ConnectSSH(ctx context.Context, publicKey string, opts *SSHOptions) (net.Conn, error) {
	query := url.Values{"publicKey": {strings.TrimSpace(publicKey)}}
	if value(opts).Background {
		query.Set("background", "true")
	}
	socket, err := s.api.dial(ctx, s.path+"/ssh", query, nil)
	if err != nil {
		return nil, err
	}
	return websocket.NetConn(context.Background(), socket, websocket.MessageBinary), nil
}
