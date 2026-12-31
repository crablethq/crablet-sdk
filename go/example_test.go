package crablet_test

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"time"

	crablet "github.com/crablethq/crablet-sdk/go"
)

func Example() {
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

func ExampleSandbox_Run() {
	client, err := crablet.NewClient(nil)
	if err != nil {
		log.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()

	result, err := client.Sandbox("sbx_7f3a9c2e41b85d06a1f4e93b").Run(ctx, "npm test", &crablet.RunOptions{
		Cwd:    "/workspace/app",
		Stdout: os.Stdout,
		Stderr: os.Stderr,
	})
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		fmt.Println("too slow")
	case err != nil:
		fmt.Println("couldn't run it:", err)
	default:
		fmt.Println("exited with", result.ExitCode)
	}
}

func ExampleCommand_Stream() {
	ctx := context.Background()
	client, err := crablet.NewClient(nil)
	if err != nil {
		log.Fatal(err)
	}
	command, err := client.Sandbox("sbx_7f3a9c2e41b85d06a1f4e93b").Start(ctx, "npm run build", nil)
	if err != nil {
		log.Fatal(err)
	}
	for event, err := range command.Stream(ctx, nil) {
		if err != nil {
			log.Fatal(err)
		}
		fmt.Print(event.Text)
	}
}

func ExampleSandbox_OpenTerminal() {
	ctx := context.Background()
	client, err := crablet.NewClient(nil)
	if err != nil {
		log.Fatal(err)
	}
	terminal, err := client.Sandbox("sbx_7f3a9c2e41b85d06a1f4e93b").OpenTerminal(ctx, nil)
	if err != nil {
		log.Fatal(err)
	}
	defer terminal.Close()
	go io.Copy(terminal, os.Stdin)
	if _, err := io.Copy(os.Stdout, terminal); err != nil {
		log.Print(err)
	}
}

func ExampleAPIError() {
	ctx := context.Background()
	client, err := crablet.NewClient(nil)
	if err != nil {
		log.Fatal(err)
	}
	_, err = client.Sandboxes.Create(ctx, nil)
	if e, ok := errors.AsType[*crablet.APIError](err); ok && e.Code == crablet.CodeSandboxLimitReached {
		fmt.Println("delete or pause a sandbox first")
	}
}
