# Crablet

Every agent needs a shell. [Crablet](https://crablet.dev) gives your agents their own sandbox in the cloud.

| Package                        | Install                                      |
| ------------------------------ | -------------------------------------------- |
| [TypeScript SDK](packages/sdk) | `npm install @crablethq/sdk`                 |
| [Python SDK](packages/python)  | `pip install crablet`                        |
| [Go SDK](go)                   | `go get github.com/crablethq/crablet-sdk/go` |
| [Command line](packages/cli)   | `brew install crablethq/tap/crablet`         |

`openapi.yaml` describes the API they use. The guides are at [docs.crablet.dev](https://docs.crablet.dev).

## Contributing

Issues and pull requests are welcome. We develop these packages in another repository and copy each release here, so we bring a merged change over there and it comes back with the next release.

```bash
pnpm install
pnpm -r typecheck
pnpm -r test

cd packages/python
uv sync --all-extras
uv run pytest

cd ../../go
go vet ./... && go test -race ./...
cd contract && go test ./...
```
