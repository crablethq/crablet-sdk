package crablet

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"iter"
	"net/http"
	"strings"
	"time"
)

// Command is a command that runs in a sandbox, whether or not anyone is watching.
type Command struct {
	// ID starts with "exec_". Get the command back with [Sandbox.Command].
	ID        string
	SandboxID string

	api  *api
	path string
}

// Get asks for its status now, and the last 64 KiB of each output stream.
func (c *Command) Get(ctx context.Context) (*CommandInfo, error) {
	return get[CommandInfo](ctx, c.api, c.path, nil)
}

// EventType is what a [CommandEvent] is about.
type EventType string

// EventStdout and EventStderr are a piece of output. EventEnd is the last event.
const (
	EventStdout EventType = "stdout"
	EventStderr EventType = "stderr"
	EventEnd    EventType = "end"
)

// CommandEvent is a piece of a command's output, or how the command ended.
type CommandEvent struct {
	Type EventType
	// Text is a piece of output.
	Text string
	// ID is set for output. Pass it as After to continue behind this event.
	ID string
	// Status is set at the end: [CommandExited] or [CommandLost].
	Status CommandStatus
	// ExitCode is -1 unless Status is [CommandExited].
	ExitCode int
}

// StreamOptions are the options of [Command.Stream].
type StreamOptions struct {
	// After starts behind the event with this ID, instead of at the command's
	// start.
	After string
}

// Stream gives its output from the start, also of a command that already ended,
// and then live until it ends. The last event is an [EventEnd]. A connection that
// breaks is continued where it was. An error ends the loop. Leaving the loop, or
// ending ctx, doesn't stop the command.
func (c *Command) Stream(ctx context.Context, opts *StreamOptions) iter.Seq2[CommandEvent, error] {
	return c.stream(ctx, nil, value(opts).After)
}

// stream reads from conn first, which can be nil.
func (c *Command) stream(ctx context.Context, conn *eventConn, after string) iter.Seq2[CommandEvent, error] {
	return func(yield func(CommandEvent, error) bool) {
		after, failures := after, 0
		for {
			opened := conn
			conn = nil
			done, err := c.follow(ctx, opened, after, func(event CommandEvent) bool {
				if event.Type != EventEnd {
					after = event.ID
					failures = 0
				}
				return yield(event, nil)
			})
			if done {
				return
			}
			if ended := contextError(ctx); ended != nil {
				err = ended
			} else if broken, ok := err.(*brokenStreamError); ok {
				if failures < c.api.maxRetries {
					failures++
					err = sleep(ctx, backoff(c.api.retryDelay, failures-1))
				} else {
					err = &ConnectionError{"the command's output was cut off", broken.cause}
				}
			}
			if err != nil {
				yield(CommandEvent{}, err)
				return
			}
		}
	}
}

// brokenStreamError means that connecting again may help.
type brokenStreamError struct{ cause error }

func (e *brokenStreamError) Error() string { return "the stream broke" }

var errSilence = errors.New("nothing arrived for too long")

// eventConn is a request that is answered with a command's events.
type eventConn struct {
	ctx      context.Context
	cancel   context.CancelFunc
	silence  *time.Timer
	response *http.Response
	events   *eventReader
}

func (a *api) openEvents(ctx context.Context, method, path string, r request) (*eventConn, error) {
	ctx, cancel := context.WithCancel(ctx)
	silence := time.AfterFunc(a.silence, cancel)
	if method == http.MethodPost {
		// A sandbox that resumes first can take longer to answer.
		silence.Stop()
	}
	if r.header == nil {
		r.header = http.Header{}
	}
	r.header.Set("Accept", "text/event-stream")
	r.header.Set("Accept-Encoding", "identity")
	response, err := a.do(ctx, method, path, r)
	if err != nil {
		if ctx.Err() != nil {
			err = &brokenStreamError{errSilence}
		}
		silence.Stop()
		cancel()
		return nil, err
	}
	events := newEventReader(&watchedReader{response.Body, silence, a.silence})
	return &eventConn{ctx, cancel, silence, response, events}, nil
}

func (c *eventConn) close() {
	c.silence.Stop()
	c.cancel()
	_ = c.response.Body.Close()
}

// follow gives the events of one connection, which it opens if there is none. It
// is done after the last event, or when yield says so. Otherwise there is an error.
func (c *Command) follow(ctx context.Context, conn *eventConn, after string, yield func(CommandEvent) bool) (done bool, err error) {
	if conn == nil {
		header := http.Header{}
		if after != "" {
			header.Set("Last-Event-ID", after)
		}
		conn, err = c.api.openEvents(ctx, http.MethodGet, c.path+"/stream", request{header: header})
		if err != nil {
			// It was already repeated if that could help.
			return false, err
		}
	}
	defer conn.close()
	// One that Run opened doesn't end with ctx by itself.
	defer context.AfterFunc(ctx, conn.cancel)()

	for {
		event, err := conn.events.next()
		if err != nil {
			if conn.ctx.Err() != nil {
				err = errSilence
			}
			return false, &brokenStreamError{err}
		}
		var data struct {
			Text     string        `json:"text"`
			Status   CommandStatus `json:"status"`
			ExitCode *int          `json:"exitCode"`
		}
		switch event.name {
		case "stdout", "stderr", "end":
			if err := json.Unmarshal([]byte(event.data), &data); err != nil {
				return false, &ConnectionError{"the command's output can't be read", err}
			}
		}
		switch {
		case event.name == "end":
			end := CommandEvent{Type: EventEnd, Status: data.Status, ExitCode: -1}
			if data.ExitCode != nil {
				end.ExitCode = *data.ExitCode
			}
			yield(end)
			return true, nil
		case event.id != "" && (event.name == "stdout" || event.name == "stderr"):
			if !yield(CommandEvent{Type: EventType(event.name), Text: data.Text, ID: event.id, ExitCode: -1}) {
				return true, nil
			}
		}
	}
}

// watchedReader runs the timer only while it waits for data, so a slow reader
// doesn't look like a dead connection.
type watchedReader struct {
	io.Reader
	timer *time.Timer
	limit time.Duration
}

func (r *watchedReader) Read(p []byte) (int, error) {
	r.timer.Reset(r.limit)
	defer r.timer.Stop()
	return r.Reader.Read(p)
}

type serverSentEvent struct{ id, name, data string }

// eventReader reads server-sent events whose lines end with \n or \r\n. An event
// that is cut off before its blank line is left out, as the standard says.
type eventReader struct {
	lines *bufio.Reader
	id    string
}

func newEventReader(r io.Reader) *eventReader {
	return &eventReader{lines: bufio.NewReader(r)}
}

func (r *eventReader) next() (serverSentEvent, error) {
	var name string
	var data []string
	for {
		line, err := r.lines.ReadString('\n')
		if err != nil {
			return serverSentEvent{}, err
		}
		line = strings.TrimSuffix(strings.TrimSuffix(line, "\n"), "\r")
		if line == "" {
			if data != nil {
				return serverSentEvent{r.id, name, strings.Join(data, "\n")}, nil
			}
			name = ""
			continue
		}
		field, text, _ := strings.Cut(line, ":")
		text = strings.TrimPrefix(text, " ")
		switch field {
		case "id":
			r.id = text
		case "event":
			name = text
		case "data":
			data = append(data, text)
		}
	}
}

// WaitOptions are the options of [Command.Wait].
type WaitOptions struct {
	// Stdout and Stderr get the output as it arrives, for example [os.Stdout]. The
	// result has it too.
	Stdout io.Writer
	Stderr io.Writer
}

// Wait waits until it ends, and gives its exit code and all its output. Ending
// ctx stops the waiting, not the command. Next to an error, the result has the
// output so far, and -1 as its ExitCode.
func (c *Command) Wait(ctx context.Context, opts *WaitOptions) (CommandResult, error) {
	o := value(opts)
	return c.wait(ctx, nil, o.Stdout, o.Stderr)
}

// writerError is an error of a writer that you gave for the output.
type writerError struct{ error }

func (e *writerError) Unwrap() error { return e.error }

// wait reads the output from conn first, which can be nil.
func (c *Command) wait(ctx context.Context, conn *eventConn, stdout, stderr io.Writer) (CommandResult, error) {
	var allOut, allErr strings.Builder
	result := func(exitCode int) CommandResult {
		return CommandResult{exitCode, allOut.String(), allErr.String()}
	}
	for event, err := range c.stream(ctx, conn, "") {
		if err != nil {
			return result(-1), err
		}
		if event.Type == EventEnd {
			if event.Status != CommandExited {
				break
			}
			return result(event.ExitCode), nil
		}
		all, live := &allOut, stdout
		if event.Type == EventStderr {
			all, live = &allErr, stderr
		}
		all.WriteString(event.Text)
		if live != nil {
			if _, err := io.WriteString(live, event.Text); err != nil {
				return result(-1), &writerError{err}
			}
		}
	}
	return result(-1), &CommandLostError{c.ID}
}

// Kill sends a signal to the command and the processes it started, and waits up to
// two seconds for it to end. One that handles the signal can still be running in
// the answer; [SIGKILL] ends it.
func (c *Command) Kill(ctx context.Context, signal Signal) (*CommandInfo, error) {
	return post[CommandInfo](ctx, c.api, c.path+"/kill", request{json: signalInput{signal}, repeatable: true})
}

// abandon ends it, now that nobody waits for it any more. ctx may have ended.
func (c *Command) abandon(ctx context.Context) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), c.api.stopTimeout)
	defer cancel()
	info, err := c.Kill(ctx, SIGTERM)
	if err == nil && info.Status == CommandRunning {
		_, _ = c.Kill(ctx, SIGKILL)
	}
	// If that failed, it ends with the sandbox. The caller gets the reason why
	// nobody waits.
}
