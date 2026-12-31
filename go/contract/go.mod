// Its own module, so that the SDK doesn't need what only this test does.
module github.com/crablethq/crablet-sdk/go/contract

go 1.26.0

replace github.com/crablethq/crablet-sdk/go => ../

require (
	github.com/crablethq/crablet-sdk/go v0.0.0
	github.com/santhosh-tekuri/jsonschema/v6 v6.0.3
	go.yaml.in/yaml/v3 v3.0.6
)

require (
	github.com/coder/websocket v1.8.17 // indirect
	golang.org/x/text v0.14.0 // indirect
)
