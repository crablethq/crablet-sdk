# Crablet SDK for Go

[Crablet](https://crablet.dev) gives your agents their own sandbox in the cloud. This package creates sandboxes, runs commands in them and moves files in and out.

It needs Go 1.26 or newer, and has one dependency, for WebSockets.

```bash
go get github.com/crablethq/crablet-sdk/go
```

## Run a command

Create an API key in the [dashboard](https://crablet.dev/dashboard/api-keys) and set it as `CRABLET_API_KEY`.

```go
package main

import (
	"context"
	"fmt"
	"log"

	crablet "github.com/crablethq/crablet-sdk/go"
)

func main() {
	ctx := context.Background()
	client, err := crablet.NewClient(nil)
	if err != nil {
		log.Fatal(err)
	}
	sandbox, err := client.Sandboxes.Create(ctx, nil)
	if err != nil {
		log.Fatal(err)
	}
	defer sandbox.Delete(ctx)

	result, err := sandbox.Run(ctx, "python3 -c 'print(6 * 7)'", nil)
	if err != nil {
		log.Print(err)
		return
	}
	fmt.Println(result.ExitCode, result.Stdout) // 0 42
}
```

`defer` deletes the sandbox at the end of the function, but not after `log.Fatal` or `os.Exit`. If `ctx` can end before that, delete with `context.WithoutCancel(ctx)`. A sandbox that you don't delete pauses after 10 minutes without use and is kept for 30 days; using it again, for example with `client.Sandbox(id).Run()`, resumes it, and what ran in it goes on. To have it deleted at a set time instead, create it with a `Timeout`.

A command that fails is not an error. Check `ExitCode`.

Every method takes a context, and `nil` for options that you don't need. The examples below leave out most error checks.

## Watch the output, and stop in time

```go
ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
defer cancel()

result, err := sandbox.Run(ctx, "npm ci && npm test", &crablet.RunOptions{
	Cwd:    "/workspace/app",
	Env:    map[string]string{"CI": "1"},
	Stdout: os.Stdout,
	Stderr: os.Stderr,
})
if errors.Is(err, context.DeadlineExceeded) {
	fmt.Println("too slow, after", len(result.Stdout), "bytes")
}
```

When the context ends, the command is stopped too, and `result` has the output so far.

## Leave a command running

```go
server, err := sandbox.Start(ctx, "npm run dev -- --host 0.0.0.0", nil)

preview, err := sandbox.Previews.Open(ctx, 3000, &crablet.OpenPreviewOptions{
	Access: crablet.AccessLink,
})
fmt.Println(preview.URL)

// Later, or in another process:
command := client.Sandbox(sandbox.ID).Command(server.ID)
for event, err := range command.Stream(ctx, nil) {
	if err != nil {
		return err
	}
	if event.Type == crablet.EventEnd {
		fmt.Println("exited with", event.ExitCode)
	} else {
		fmt.Println(event.Type, event.Text)
	}
}
_, err = command.Kill(ctx, crablet.SIGTERM)
```

`Stream()` starts at the beginning of the output and carries on by itself when the connection breaks. To continue in another process, pass the last event's `ID` as `After`. `Wait()` gives the exit code and all the output, and `Get()` the status now.

`client.Sandbox(id)` doesn't send a request. `client.Sandboxes.Get(ctx, id)` does, and gives you the sandbox's `Info()`.

## Files

```go
err := sandbox.Files.Write(ctx, "/workspace/app.py", []byte("print('hi')"))
data, err := sandbox.Files.Read(ctx, "/workspace/chart.png")
```

Look around, and change what is there, anywhere on the disk:

```go
listing, err := sandbox.Files.List(ctx, "/workspace")
for _, file := range listing.Entries {
	fmt.Println(file.Type, file.Size, file.Path)
}

err = sandbox.Files.Mkdir(ctx, "/workspace/docs")
err = sandbox.Files.Move(ctx, "/workspace/draft.md", "/workspace/docs/guide.md", nil)
err = sandbox.Files.Delete(ctx, "/workspace/node_modules", &crablet.DeleteFileOptions{Recursive: true})
```

`Info()` describes one path. `Move()` gives an `*APIError` with the code `crablet.CodeFileExists` when something is already there, unless you set `Overwrite`.

For files that are too big for memory, `WriteFrom()` takes an `io.Reader` and `Open()` gives one:

```go
archive, err := os.Open("code.tgz")
defer archive.Close()
err = sandbox.Files.WriteFrom(ctx, "/tmp/code.tgz", archive)
_, err = sandbox.Run(ctx, "tar -xzf /tmp/code.tgz", nil)

download, err := sandbox.Files.Open(ctx, "/workspace/video.mp4")
defer download.Close()
video, err := os.Create("video.mp4")
defer video.Close()
_, err = io.Copy(video, download)
```

## See what the machine is doing

```go
system, err := sandbox.System(ctx)
fmt.Println(system.CPU.Percent, system.Memory.UsedBytes, system.Ports)

for _, process := range system.Processes {
	if strings.Contains(process.Command, "vite") {
		err = sandbox.KillProcess(ctx, process.PID, crablet.SIGTERM)
	}
}
```

`System()` doesn't count as use, so you can watch a sandbox without keeping it from pausing. While it is paused, the call gives an error.

## Secrets and network rules

The sandbox can use a secret without ever seeing it, and reach only the hosts you list:

```go
sandbox, err := client.Sandboxes.Create(ctx, &crablet.CreateSandboxOptions{
	Network: &crablet.Network{
		AllowedHosts: []string{"registry.npmjs.org"},
		Secrets: []crablet.Secret{{
			Host:   "api.github.com",
			Header: "Authorization",
			Value:  "Bearer " + os.Getenv("GITHUB_TOKEN"),
		}},
	},
})
```

## Pause and go on

```go
_, err := sandbox.Start(ctx, "npm run dev", nil)
err = sandbox.Pause(ctx)                                    // keeps its files, its memory and its ID
result, err := sandbox.Run(ctx, "curl localhost:3000", nil) // resumes it first: the server still runs
```

`Info().Kept` says what a sandbox has from before: `crablet.KeptMemory`, or `crablet.KeptFiles` if it couldn't keep its memory. Then start its servers again.

## Fork

```go
copies, err := sandbox.Fork(ctx, &crablet.ForkOptions{Count: 3}) // up to 100
for i, fork := range copies {
	_, err = fork.Start(ctx, fmt.Sprintf("./try-fix.sh %d", i), nil)
}
```

Every copy goes on from the same moment, with the files and the running programs of the first. The copies count toward your limit of running sandboxes. Forking ends the terminals and SSH connections of the first; its commands go on.

## Start with a repository

Name a Git repository, and the sandbox gets it, with its packages installed and its servers running. [Two scripts in it](https://docs.crablet.dev/guides/repositories) say how:

```go
sandbox, err := client.Sandboxes.Create(ctx, &crablet.CreateSandboxOptions{
	Repo: "https://github.com/acme/app",
})
repo := sandbox.Info().Repo
_, err = sandbox.Command(repo.SetupExecID).Wait(ctx, nil)
result, err := sandbox.Run(ctx, "npm test", &crablet.RunOptions{Cwd: repo.Path})
```

## Snapshots

A snapshot keeps the files, to start new sandboxes from whenever you want:

```go
snapshot, err := sandbox.Snapshot(ctx, &crablet.SnapshotOptions{Name: "dependencies installed"})
another, err := client.Sandboxes.Create(ctx, &crablet.CreateSandboxOptions{SnapshotID: snapshot.ID})
```

You can also make one from a [Docker image](https://docs.crablet.dev/guides/snapshots#start-from-a-docker-image):

```go
made, err := client.Snapshots.CreateFromImage(ctx, "python:3.13-slim", nil)
_, err = client.Snapshots.WaitUntilReady(ctx, made.ID)
sandbox, err := client.Sandboxes.Create(ctx, &crablet.CreateSandboxOptions{SnapshotID: made.ID})
```

## Terminal

A terminal is an `io.ReadWriteCloser`:

```go
terminal, err := sandbox.OpenTerminal(ctx, &crablet.TerminalOptions{Cols: 120, Rows: 40})
defer terminal.Close()
_, err = io.WriteString(terminal, "ls\r")
_, err = io.Copy(os.Stdout, terminal) // until the shell exits
```

If the sandbox pauses or stops first, the error is `crablet.ErrSandboxStopped`. With `New`, you get a shell of its own, which ends with the connection. It takes `Cwd` and `Env`, and `terminal.ExitCode()` says how it ended.

To use `ssh` or an editor, install the [`crablet` command](https://docs.crablet.dev/guides/ssh). For your own SSH client, `sandbox.ConnectSSH()` gives a `net.Conn`:

```go
key := string(ssh.MarshalAuthorizedKey(signer.PublicKey()))
conn, err := sandbox.ConnectSSH(ctx, key, nil)
connection, channels, requests, err := ssh.NewClientConn(conn, "crablet", &ssh.ClientConfig{
	User:            "crablet",
	Auth:            []ssh.AuthMethod{ssh.PublicKeys(signer)},
	HostKeyCallback: ssh.InsecureIgnoreHostKey(), // TLS says who it is already
})
remote := ssh.NewClient(connection, channels, requests)
```

## Errors

Find out what went wrong with `errors.As` and `errors.Is`:

| Error                  | When                                                                                                                                 |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `*APIError`            | The API said no. `Code` and `StatusCode` say [why](https://docs.crablet.dev/api-reference/errors), such as `CodeSandboxLimitReached` |
| `*ConnectionError`     | The API couldn't be reached, or the connection broke                                                                                 |
| `*CommandLostError`    | The sandbox stopped before the command ended                                                                                         |
| `*SnapshotFailedError` | A snapshot couldn't be made from its Docker image                                                                                    |

When your context ends, the error matches the context's, such as `context.DeadlineExceeded`.

The SDK repeats a request that failed on the way or on the server, twice by default (`MaxRetries`), if that is safe. Creating or forking a sandbox, starting a command and taking a snapshot are never repeated.

## Options

```go
client, err := crablet.NewClient(&crablet.ClientOptions{
	APIKey:     key,        // default: CRABLET_API_KEY
	BaseURL:    url,        // default: CRABLET_API_URL, or https://api.crablet.dev
	MaxRetries: 5,          // default: 2; negative: never
	UserAgent:  "my-agent", // names your program
	Header:     header,     // added to every request
	HTTPClient: httpClient, // used instead of the SDK's own
})
```

One client is enough for a program: several goroutines can use it at once.

## Work on the SDK

```bash
gofmt -l . && go vet ./... && go test -race ./...
cd contract && go test ./...
```

The tests in `contract` check every request and answer against [the OpenAPI description](https://github.com/crablethq/crablet-sdk/blob/main/openapi.yaml). They are a module of their own, so that yours doesn't need their packages.
