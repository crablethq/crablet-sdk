package crablet

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

// Sandbox is a Linux machine in the cloud. Make one with [Sandboxes.Create], or
// use one that you have with [Client.Sandbox].
type Sandbox struct {
	// ID starts with "sbx_".
	ID string
	// Files reads and changes its files.
	Files *Files
	// Previews gives its ports URLs.
	Previews *Previews

	api  *api
	path string
	info atomic.Pointer[SandboxInfo]
}

func newSandbox(a *api, id string) *Sandbox {
	path := "/sandboxes/" + url.PathEscape(id)
	return &Sandbox{
		ID:       id,
		Files:    &Files{a, path + "/files"},
		Previews: &Previews{a, path + "/previews"},
		api:      a,
		path:     path,
	}
}

func knownSandbox(a *api, info *SandboxInfo) *Sandbox {
	sandbox := newSandbox(a, info.ID)
	sandbox.info.Store(info)
	return sandbox
}

func knownSandboxes(a *api, infos []*SandboxInfo) []*Sandbox {
	sandboxes := make([]*Sandbox, len(infos))
	for i, info := range infos {
		sandboxes[i] = knownSandbox(a, info)
	}
	return sandboxes
}

// Info is what the API last said about it: when you created, listed or got it, or
// at your last [Sandbox.Get], [Sandbox.Pause], [Sandbox.Resume] or
// [Sandbox.Delete]. It doesn't change by itself. It is nil if you made the
// Sandbox from an ID and did none of these yet.
func (s *Sandbox) Info() *SandboxInfo { return s.info.Load() }

// Get asks the API about it now.
func (s *Sandbox) Get(ctx context.Context) (*SandboxInfo, error) {
	return s.ask(ctx, http.MethodGet, "", request{})
}

// ask sends a request that answers with the sandbox.
func (s *Sandbox) ask(ctx context.Context, method, path string, r request) (*SandboxInfo, error) {
	info := new(SandboxInfo)
	if err := s.api.json(ctx, method, s.path+path, r, info); err != nil {
		return nil, err
	}
	s.info.Store(info)
	return info, nil
}

// RunOptions are the options of [Sandbox.Run].
type RunOptions struct {
	// Cwd is the folder to run it in: an absolute path that exists. Default:
	// /workspace.
	Cwd string
	// Env is environment variables for this command.
	Env map[string]string
	// Stdout and Stderr get the output as it arrives, for example [os.Stdout]. The
	// result has it too.
	Stdout io.Writer
	Stderr io.Writer
}

// Run runs a command in bash, waits for it, and gives its exit code and all its
// output. A command that fails is not an error: check ExitCode. For output too
// big for memory, use [Sandbox.Start] and [Command.Stream].
//
// When ctx ends, the command is stopped, which can take a few seconds, and the
// error matches ctx's. Next to any error, the result has the output so far, and
// -1 as its ExitCode. If a writer in the options fails, the command is stopped too.
func (s *Sandbox) Run(ctx context.Context, command string, opts *RunOptions) (CommandResult, error) {
	unknown := CommandResult{ExitCode: -1}
	if err := contextError(ctx); err != nil {
		return unknown, err
	}
	o := value(opts)

	// Starting it goes on for a while after ctx ended: a command that did start has
	// to be stopped.
	starting, cancel := context.WithCancel(context.WithoutCancel(ctx))
	defer cancel()
	stop := context.AfterFunc(ctx, func() { time.AfterFunc(s.api.stopTimeout, cancel) })
	defer stop()
	started, conn, err := s.startAndFollow(starting, execInput{command, o.Cwd, o.Env, true})
	if err != nil {
		if ended := contextError(ctx); ended != nil {
			return unknown, ended
		}
		return unknown, err
	}

	stop()
	if conn != nil {
		defer conn.close()
	}
	result, err := started.wait(ctx, conn, o.Stdout, o.Stderr)
	if err != nil {
		if _, ok := errors.AsType[*writerError](err); ok || ctx.Err() != nil {
			started.abandon(ctx)
		}
	}
	return result, err
}

// StartOptions are the options of [Sandbox.Start].
type StartOptions struct {
	// Cwd is the folder to run it in: an absolute path that exists. Default:
	// /workspace.
	Cwd string
	// Env is environment variables for this command.
	Env map[string]string
}

// Start starts a command that keeps running, and doesn't wait for it.
func (s *Sandbox) Start(ctx context.Context, command string, opts *StartOptions) (*Command, error) {
	o := value(opts)
	input := execInput{command, o.Cwd, o.Env, true}
	answer, err := post[execAnswer](ctx, s.api, s.path+"/exec", request{json: input})
	if err != nil {
		return nil, err
	}
	return s.Command(answer.ExecID), nil
}

// startAndFollow starts a command whose output then comes on the same connection.
// That is nil if the API can't do this yet.
func (s *Sandbox) startAndFollow(ctx context.Context, input execInput) (*Command, *eventConn, error) {
	conn, err := s.api.openEvents(ctx, http.MethodPost, s.path+"/exec", request{json: input})
	if err != nil {
		return nil, nil, err
	}
	var data []byte
	follows := strings.HasPrefix(conn.response.Header.Get("Content-Type"), "text/event-stream")
	if follows {
		var first serverSentEvent
		first, err = conn.events.next()
		data = []byte(first.data)
	} else {
		data, err = io.ReadAll(conn.response.Body)
	}
	var answer execAnswer
	if err == nil {
		err = json.Unmarshal(data, &answer)
	}
	if err != nil {
		conn.close()
		return nil, nil, &ConnectionError{"the API's answer was cut off", err}
	}
	started := s.Command(answer.ExecID)
	if !follows {
		conn.close()
		return started, nil, nil
	}
	return started, conn, nil
}

type execInput struct {
	Command string            `json:"command"`
	Cwd     string            `json:"cwd,omitempty"`
	Env     map[string]string `json:"env,omitempty"`
	Detach  bool              `json:"detach"`
}

type execAnswer struct {
	ExecID string `json:"execId"`
}

// Command is a command that was started before, by its ID. It doesn't ask the API
// about it.
func (s *Sandbox) Command(id string) *Command {
	return &Command{ID: id, SandboxID: s.ID, api: s.api, path: s.path + "/execs/" + url.PathEscape(id)}
}

// System is what the machine is doing: CPU, memory, disk, processes and the ports
// that something listens on. This doesn't count as using the sandbox, so watching
// one doesn't keep it from pausing. It is an error while the sandbox is paused.
func (s *Sandbox) System(ctx context.Context) (*System, error) {
	return get[System](ctx, s.api, s.path+"/system", nil)
}

// KillProcess sends a signal to any process in it, by the PID that
// [Sandbox.System] gives, and waits up to a second for it to end. For a command
// that you started, use [Command.Kill], which also reaches what the command
// started.
func (s *Sandbox) KillProcess(ctx context.Context, pid int, signal Signal) error {
	path := s.path + "/processes/" + strconv.Itoa(pid) + "/kill"
	return s.api.json(ctx, http.MethodPost, path, request{json: signalInput{signal}}, nil)
}

type signalInput struct {
	Signal Signal `json:"signal,omitempty"`
}

// SnapshotOptions are the options of [Sandbox.Snapshot].
type SnapshotOptions struct {
	// Name is for telling snapshots apart. It doesn't have to be unique.
	Name string
}

// Snapshot saves its files. It keeps running. Start others from them with
// SnapshotID in [CreateSandboxOptions]. To copy what runs in it too, use
// [Sandbox.Fork].
func (s *Sandbox) Snapshot(ctx context.Context, opts *SnapshotOptions) (*SnapshotInfo, error) {
	input := struct {
		Name string `json:"name,omitempty"`
	}{value(opts).Name}
	return post[SnapshotInfo](ctx, s.api, s.path+"/snapshots", request{json: input})
}

// ForkOptions are the options of [Sandbox.Fork].
type ForkOptions struct {
	// Count is how many copies, at most 100. Default: 1.
	Count int
	// Name is the name of every copy. Default: the sandbox's.
	Name string
	// Labels are the labels of every copy. Default, if it is nil: the sandbox's.
	Labels map[string]string
	// IdleTimeout is how long nobody uses a copy before it pauses, or [Never].
	// Without this and Timeout, the copies have what the sandbox has. With only one
	// of them, they have only that one.
	IdleTimeout time.Duration
	// Timeout deletes each copy this long from now, at most a day.
	Timeout time.Duration
}

// Fork starts copies of it, all from the same moment, and returns when they are
// running. What runs in it goes on in each of them, by itself; Info().Kept is
// [KeptFiles] for a copy that has only the files. Its terminals and SSH
// connections end, but you can connect again. A paused sandbox stays paused. If
// one copy can't start, none stays.
func (s *Sandbox) Fork(ctx context.Context, opts *ForkOptions) ([]*Sandbox, error) {
	o := value(opts)
	input := struct {
		Count              int               `json:"count,omitempty"`
		Name               string            `json:"name,omitempty"`
		Labels             map[string]string `json:"labels,omitzero"`
		IdleTimeoutSeconds *int              `json:"idleTimeoutSeconds,omitempty"`
		TimeoutSeconds     *int              `json:"timeoutSeconds,omitempty"`
	}{o.Count, o.Name, o.Labels, seconds(o.IdleTimeout), seconds(o.Timeout)}
	answer, err := post[struct{ Sandboxes []*SandboxInfo }](ctx, s.api, s.path+"/fork", request{json: input})
	if err != nil {
		return nil, err
	}
	return knownSandboxes(s.api, answer.Sandboxes), nil
}

// Pause saves its files and its memory and stops it, and returns when it is
// paused. Using it within 30 days resumes it, and what ran in it goes on. If
// Info().Kept is [KeptFiles] then, only those were saved, and its commands ended.
func (s *Sandbox) Pause(ctx context.Context) error {
	info, err := s.ask(ctx, http.MethodPost, "/pause", request{repeatable: true})
	if err != nil {
		return err
	}
	return s.settle(ctx, info, StatusPausing, StatusPaused)
}

// ResumeOptions are the options of [Sandbox.Resume].
type ResumeOptions struct {
	// IdleTimeout is how long nobody uses it before it pauses, or [Never]. Without
	// this and Timeout, it keeps what it had. With only one of them, the other ends.
	IdleTimeout time.Duration
	// Timeout deletes it this long from now, at most a day.
	Timeout time.Duration
	// Restart starts it with its files only, even if its processes could go on.
	Restart bool
}

// Resume lets it go on where it paused, and returns when it is running. Using it
// does this too, so call it to have it ready, or to change its timeout.
func (s *Sandbox) Resume(ctx context.Context, opts *ResumeOptions) error {
	o := value(opts)
	input := struct {
		IdleTimeoutSeconds *int `json:"idleTimeoutSeconds,omitempty"`
		TimeoutSeconds     *int `json:"timeoutSeconds,omitempty"`
		Restart            bool `json:"restart,omitempty"`
	}{seconds(o.IdleTimeout), seconds(o.Timeout), o.Restart}
	info, err := s.ask(ctx, http.MethodPost, "/resume", request{json: input, repeatable: true})
	if err != nil {
		return err
	}
	return s.settle(ctx, info, StatusResuming, StatusRunning)
}

// Delete stops it and deletes everything in it. Its Info can still say
// [StatusStopping] then; it stops without your help. Deleting it again does no
// harm.
//
// In a defer, pass [context.WithoutCancel](ctx), so that it is also deleted when
// ctx has ended.
func (s *Sandbox) Delete(ctx context.Context) error {
	_, err := s.ask(ctx, http.MethodDelete, "", request{})
	return err
}

// settle waits while the status is during, and wants it to be after then.
func (s *Sandbox) settle(ctx context.Context, info *SandboxInfo, during, after Status) error {
	for info.Status == during {
		if err := sleep(ctx, s.api.pollInterval); err != nil {
			return err
		}
		var err error
		if info, err = s.Get(ctx); err != nil {
			return err
		}
	}
	if info.Status != after {
		return fmt.Errorf("crablet: sandbox %s is %s instead of %s", s.ID, info.Status, after)
	}
	return nil
}
