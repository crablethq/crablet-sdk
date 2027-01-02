// Package contract compares the SDK with the API's OpenAPI description.
package contract

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	crablet "github.com/crablethq/crablet-sdk/go"
	"github.com/santhosh-tekuri/jsonschema/v6"
	"go.yaml.in/yaml/v3"
)

const description = "../../openapi.yaml"

type object = map[string]any

var spec, compiler = load()

func load() (object, *jsonschema.Compiler) {
	source, err := os.ReadFile(description)
	if err != nil {
		panic(err)
	}
	var parsed object
	if err := yaml.Unmarshal(source, &parsed); err != nil {
		panic(err)
	}
	// Dates and numbers as JSON has them.
	data, err := json.Marshal(parsed)
	if err != nil {
		panic(err)
	}
	document, err := jsonschema.UnmarshalJSON(bytes.NewReader(data))
	if err != nil {
		panic(err)
	}
	c := jsonschema.NewCompiler()
	c.DefaultDraft(jsonschema.Draft2020)
	c.AssertFormat()
	if err := c.AddResource("spec.json", document); err != nil {
		panic(err)
	}
	return document.(object), c
}

// at gets a part of the description, and follows references.
func at(pointer string) object {
	var node any = spec
	for part := range strings.SplitSeq(strings.TrimPrefix(pointer, "#/"), "/") {
		node = node.(object)[strings.NewReplacer("~1", "/", "~0", "~").Replace(part)]
	}
	found, ok := node.(object)
	if !ok {
		panic("the description has no " + pointer)
	}
	return resolve(found)
}

func resolve(schema object) object {
	if ref, ok := schema["$ref"].(string); ok {
		return at(ref)
	}
	return schema
}

func validate(pointer string, value []byte) error {
	schema, err := compiler.Compile("spec.json" + pointer)
	if err != nil {
		return err
	}
	parsed, err := jsonschema.UnmarshalJSON(bytes.NewReader(value))
	if err != nil {
		return err
	}
	return schema.Validate(parsed)
}

func nullable(schema object) bool {
	if options, ok := schema["anyOf"].([]any); ok {
		return slices.ContainsFunc(options, func(option any) bool { return nullable(option.(object)) })
	}
	types, _ := schema["type"].([]any)
	return schema["type"] == "null" || slices.Contains(types, any("null"))
}

// enum gives the values that have a name. A size can also be a custom one, so
// its names are the first of what it can be.
func enum(schema object) []any {
	schema = resolve(schema)
	if options, ok := schema["anyOf"].([]any); ok {
		return enum(options[0].(object))
	}
	values, _ := schema["enum"].([]any)
	return values
}

// sample makes a value that a schema allows, with every field: all of them
// null that can be, or none.
func sample(schema object, nulls bool) any {
	schema = resolve(schema)
	if nulls && nullable(schema) {
		return nil
	}
	if options, ok := schema["anyOf"].([]any); ok {
		return sample(options[0].(object), nulls)
	}
	if values, ok := schema["enum"].([]any); ok {
		return values[0]
	}
	kind, ok := schema["type"].(string)
	if !ok {
		kind = schema["type"].([]any)[0].(string)
	}
	switch kind {
	case "object":
		made := object{}
		properties, _ := schema["properties"].(object)
		for name, property := range properties {
			made[name] = sample(property.(object), nulls)
		}
		// Names of the customer's own, such as a label's.
		if more, ok := schema["additionalProperties"].(object); ok {
			made["any name"] = sample(more, nulls)
		}
		return made
	case "array":
		return []any{sample(schema["items"].(object), nulls)}
	case "integer":
		return 7
	case "number":
		return 1.5
	case "boolean":
		return true
	case "string":
		switch schema["format"] {
		case "date-time":
			return "2026-12-28T08:00:00Z"
		case "uri":
			return "https://3000.test"
		}
		return "text"
	}
	panic(fmt.Sprintf("can't make a %s", kind))
}

type operation struct {
	id, pointer string
	params      []object
	pattern     *regexp.Regexp
	method      string
	spec        object
}

func operations() []operation {
	var found []operation
	for path, item := range spec["paths"].(object) {
		item := item.(object)
		escaped := strings.NewReplacer("~", "~0", "/", "~1").Replace(path)
		pattern := regexp.MustCompile("^" + regexp.MustCompile(`\{\w+\}`).ReplaceAllString(path, "[^/]+") + "$")
		for method, op := range item {
			op, ok := op.(object)
			if !ok {
				continue
			}
			o := operation{
				id: op["operationId"].(string), pointer: "#/paths/" + escaped + "/" + method,
				pattern: pattern, method: strings.ToUpper(method), spec: op,
			}
			for _, holder := range []object{item, op} {
				params, _ := holder["parameters"].([]any)
				for _, param := range params {
					o.params = append(o.params, resolve(param.(object)))
				}
			}
			found = append(found, o)
		}
	}
	return found
}

// check says what the description doesn't allow about a request.
func (o operation) check(r *http.Request, body []byte) error {
	var problems []error
	query := r.URL.Query()
	for name := range query {
		if !slices.ContainsFunc(o.params, func(param object) bool { return param["in"] == "query" && param["name"] == name }) {
			problems = append(problems, fmt.Errorf("no parameter is called %s", name))
		}
	}
	for _, param := range o.params {
		name := param["name"].(string)
		if param["in"] != "query" {
			continue
		}
		if !query.Has(name) {
			if param["required"] == true {
				problems = append(problems, fmt.Errorf("%s is missing", name))
			}
			continue
		}
		schema := resolve(param["schema"].(object))
		if values, ok := schema["enum"].([]any); ok && !slices.Contains(values, any(query.Get(name))) {
			problems = append(problems, fmt.Errorf("%s can't be %s", name, query.Get(name)))
		}
	}
	input, _ := o.spec["requestBody"].(object)
	if len(body) == 0 {
		if input["required"] == true {
			problems = append(problems, errors.New("the body is missing"))
		}
		return errors.Join(problems...)
	}
	if input == nil {
		return errors.Join(append(problems, errors.New("there is a body"))...)
	}
	kind := r.Header.Get("Content-Type")
	content, ok := input["content"].(object)[kind].(object)
	if !ok {
		return errors.Join(append(problems, fmt.Errorf("the body can't be %q", kind))...)
	}
	if kind != "application/json" {
		return errors.Join(problems...)
	}
	pointer := o.pointer + "/requestBody/content/application~1json/schema"
	if err := validate(pointer, body); err != nil {
		problems = append(problems, err)
	}
	var fields object
	if err := json.Unmarshal(body, &fields); err != nil {
		problems = append(problems, err)
	}
	known := resolve(content["schema"].(object))["properties"].(object)
	for name := range fields {
		if _, ok := known[name]; !ok {
			problems = append(problems, fmt.Errorf("the body has no %s", name))
		}
	}
	return errors.Join(problems...)
}

// api answers every request with what the description says, and remembers it.
type api struct {
	*httptest.Server
	nulls  bool
	status string // Of a sandbox or a snapshot.
	sent   any    // The last answer.
	used   map[string]bool
}

func newAPI(t *testing.T) (*api, *crablet.Client) {
	a := &api{used: map[string]bool{}}
	all := operations()
	a.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		i := slices.IndexFunc(all, func(o operation) bool { return o.method == r.Method && o.pattern.MatchString(r.URL.Path) })
		if i < 0 {
			t.Errorf("the description has no %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusTeapot)
			return
		}
		o := all[i]
		if err := o.check(r, body); err != nil {
			t.Errorf("%s %s with %s: %v", r.Method, r.URL, body, err)
		}
		a.used[o.id] = true
		status := slices.Min(slices.Collect(maps.Keys(o.spec["responses"].(object))))
		if o.id == "runCommand" {
			status = "202" // The SDK always detaches.
		}
		a.answer(t, w, o, status)
	}))
	t.Cleanup(a.Close)
	client, err := crablet.NewClient(&crablet.ClientOptions{APIKey: "crb_test", BaseURL: a.URL, MaxRetries: -1})
	if err != nil {
		t.Fatal(err)
	}
	return a, client
}

func (a *api) answer(t *testing.T, w http.ResponseWriter, o operation, status string) {
	code, _ := strconv.Atoi(status)
	content, _ := o.spec["responses"].(object)[status].(object)["content"].(object)
	a.sent = nil
	switch {
	case content == nil:
		w.WriteHeader(code)
	case content["application/json"] == nil:
		// A file, or a command's output.
		if o.id == "streamCommand" {
			_, _ = io.WriteString(w, "event: end\ndata: {\"execId\":\"text\",\"status\":\"exited\",\"exitCode\":0}\n\n")
		}
	default:
		made := sample(content["application/json"].(object)["schema"].(object), a.nulls)
		if sandbox := made.(object); a.status != "" && sandbox["status"] != nil {
			sandbox["status"] = a.status
		}
		data, _ := json.Marshal(made)
		pointer := o.pointer + "/responses/" + status + "/content/application~1json/schema"
		if err := validate(pointer, data); err != nil {
			t.Errorf("the sample answer for %s isn't right: %v", o.id, err)
		}
		_ = json.Unmarshal(data, &a.sent)
		w.WriteHeader(code)
		_, _ = w.Write(data)
	}
}

func infos(sandboxes []*crablet.Sandbox) []*crablet.SandboxInfo {
	var found []*crablet.SandboxInfo
	for _, sandbox := range sandboxes {
		found = append(found, sandbox.Info())
	}
	return found
}

type call struct {
	name   string
	status string
	// do gives what the SDK made of the answer. Nil when it gives nothing.
	do func(context.Context, *crablet.Client) (any, error)
}

func only(err error) (any, error) { return nil, err }

func about(sandbox *crablet.Sandbox, err error) (any, error) {
	if err != nil {
		return nil, err
	}
	return sandbox.Info(), nil
}

const minutes = 5 * time.Minute

var calls = []call{
	{"create", "running", func(ctx context.Context, c *crablet.Client) (any, error) {
		return about(c.Sandboxes.Create(ctx, &crablet.CreateSandboxOptions{
			Image: crablet.ImageCI, Size: crablet.SizeLarge, User: crablet.UserRoot, Name: "Fix it",
			IdleTimeout: minutes, Timeout: minutes,
			Labels: map[string]string{"team": "web"}, Env: map[string]string{"CI": "1"},
			Network: &crablet.Network{
				AllowedHosts: []string{"api.test"},
				Secrets:      []crablet.Secret{{Host: "api.test", Header: "Authorization", Value: "x", Env: "API_KEY"}},
			},
		}))
	}},
	{"create with the defaults", "running", func(ctx context.Context, c *crablet.Client) (any, error) {
		return about(c.Sandboxes.Create(ctx, nil))
	}},
	{"create from a snapshot", "running", func(ctx context.Context, c *crablet.Client) (any, error) {
		return about(c.Sandboxes.Create(ctx, &crablet.CreateSandboxOptions{SnapshotID: "snap_1", Network: &crablet.Network{}}))
	}},
	{"get", "running", func(ctx context.Context, c *crablet.Client) (any, error) { return about(c.Sandboxes.Get(ctx, "sbx_1")) }},
	{"list", "running", func(ctx context.Context, c *crablet.Client) (any, error) {
		page, err := c.Sandboxes.List(ctx, &crablet.ListSandboxesOptions{
			Page: 2, Sort: crablet.SortEnds, Order: crablet.OrderAscending,
			Status: []crablet.Status{crablet.StatusRunning, crablet.StatusPaused}, Labels: map[string]string{"team": "web"},
		})
		if err != nil {
			return nil, err
		}
		return object{
			"sandboxes": infos(page.Sandboxes), "pageSize": page.PageSize, "total": page.Total,
			"live": page.Live, "liveLimit": page.LiveLimit,
		}, nil
	}},
	{"pause", "paused", func(ctx context.Context, c *crablet.Client) (any, error) {
		s := c.Sandbox("sbx_1")
		return about(s, s.Pause(ctx))
	}},
	{"resume", "running", func(ctx context.Context, c *crablet.Client) (any, error) {
		s := c.Sandbox("sbx_1")
		return about(s, s.Resume(ctx, &crablet.ResumeOptions{IdleTimeout: minutes, Timeout: minutes, Restart: true}))
	}},
	{"delete", "stopped", func(ctx context.Context, c *crablet.Client) (any, error) {
		s := c.Sandbox("sbx_1")
		return about(s, s.Delete(ctx))
	}},
	{"fork", "running", func(ctx context.Context, c *crablet.Client) (any, error) {
		made, err := c.Sandbox("sbx_1").Fork(ctx, &crablet.ForkOptions{
			Count: 3, Name: "Try", Labels: map[string]string{"team": "web"}, IdleTimeout: minutes, Timeout: minutes,
		})
		return object{"sandboxes": infos(made)}, err
	}},
	{"snapshot", "ready", func(ctx context.Context, c *crablet.Client) (any, error) {
		return c.Sandbox("sbx_1").Snapshot(ctx, &crablet.SnapshotOptions{Name: "Ready"})
	}},
	{"snapshot of a Docker image", "building", func(ctx context.Context, c *crablet.Client) (any, error) {
		return c.Snapshots.CreateFromImage(ctx, "acme/app", &crablet.CreateFromImageOptions{
			Name: "App", Registry: &crablet.RegistryLogin{Username: "me", Password: "x"},
		})
	}},
	{"get a snapshot", "ready", func(ctx context.Context, c *crablet.Client) (any, error) { return c.Snapshots.Get(ctx, "snap_1") }},
	{"list snapshots", "ready", func(ctx context.Context, c *crablet.Client) (any, error) {
		return c.Snapshots.List(ctx, &crablet.ListSnapshotsOptions{Page: 2})
	}},
	{"delete a snapshot", "", func(ctx context.Context, c *crablet.Client) (any, error) {
		return only(c.Snapshots.Delete(ctx, "snap_1"))
	}},
	{"start a command", "", func(ctx context.Context, c *crablet.Client) (any, error) {
		started, err := c.Sandbox("sbx_1").Start(ctx, "ls", &crablet.StartOptions{Cwd: "/tmp", Env: map[string]string{"A": "1"}})
		if err != nil {
			return nil, err
		}
		return object{"execId": started.ID}, nil
	}},
	{"get a command", "", func(ctx context.Context, c *crablet.Client) (any, error) {
		return c.Sandbox("sbx_1").Command("exec_1").Get(ctx)
	}},
	{"wait for a command", "", func(ctx context.Context, c *crablet.Client) (any, error) {
		_, err := c.Sandbox("sbx_1").Command("exec_1").Wait(ctx, nil)
		return only(err)
	}},
	{"stop a command", "", func(ctx context.Context, c *crablet.Client) (any, error) {
		return c.Sandbox("sbx_1").Command("exec_1").Kill(ctx, crablet.SIGINT)
	}},
	{"upload", "", func(ctx context.Context, c *crablet.Client) (any, error) {
		return only(c.Sandbox("sbx_1").Files.Write(ctx, "/a", []byte("a")))
	}},
	{"download", "", func(ctx context.Context, c *crablet.Client) (any, error) {
		_, err := c.Sandbox("sbx_1").Files.Read(ctx, "/a")
		return only(err)
	}},
	{"list files", "", func(ctx context.Context, c *crablet.Client) (any, error) {
		return c.Sandbox("sbx_1").Files.List(ctx, "/")
	}},
	{"get a file's info", "", func(ctx context.Context, c *crablet.Client) (any, error) {
		return c.Sandbox("sbx_1").Files.Info(ctx, "/a")
	}},
	{"make a directory", "", func(ctx context.Context, c *crablet.Client) (any, error) {
		return only(c.Sandbox("sbx_1").Files.Mkdir(ctx, "/a"))
	}},
	{"move a file", "", func(ctx context.Context, c *crablet.Client) (any, error) {
		return only(c.Sandbox("sbx_1").Files.Move(ctx, "/a", "/b", &crablet.MoveOptions{Overwrite: true}))
	}},
	{"delete a file", "", func(ctx context.Context, c *crablet.Client) (any, error) {
		return only(c.Sandbox("sbx_1").Files.Delete(ctx, "/a", &crablet.DeleteFileOptions{Recursive: true}))
	}},
	{"look at the system", "", func(ctx context.Context, c *crablet.Client) (any, error) { return c.Sandbox("sbx_1").System(ctx) }},
	{"stop a process", "", func(ctx context.Context, c *crablet.Client) (any, error) {
		return only(c.Sandbox("sbx_1").KillProcess(ctx, 42, crablet.SIGKILL))
	}},
	{"open a preview", "", func(ctx context.Context, c *crablet.Client) (any, error) {
		return c.Sandbox("sbx_1").Previews.Open(ctx, 3000, &crablet.OpenPreviewOptions{
			Access: crablet.AccessLink, Host: crablet.HostPublic, Background: new(true),
		})
	}},
	{"list previews", "", func(ctx context.Context, c *crablet.Client) (any, error) {
		found, err := c.Sandbox("sbx_1").Previews.List(ctx)
		return object{"previews": found}, err
	}},
	{"close a preview", "", func(ctx context.Context, c *crablet.Client) (any, error) {
		return only(c.Sandbox("sbx_1").Previews.Close(ctx, 3000))
	}},
	{"usage", "", func(ctx context.Context, c *crablet.Client) (any, error) {
		return c.Usage(ctx, &crablet.UsageOptions{Page: 2})
	}},
}

func TestEveryRequestAndAnswerFits(t *testing.T) {
	api, client := newAPI(t)
	for _, call := range calls {
		t.Run(call.name, func(t *testing.T) {
			api.status = call.status
			api.nulls = true
			if _, err := call.do(t.Context(), client); err != nil {
				t.Errorf("with nulls: %v", err)
			}
			api.nulls = false
			result, err := call.do(t.Context(), client)
			if err != nil || result == nil {
				if err != nil {
					t.Error(err)
				}
				return
			}
			// A field that one of them doesn't have, or has with another name or
			// type, is a difference.
			data, err := json.Marshal(result)
			if err != nil {
				t.Fatal(err)
			}
			var got any
			_ = json.Unmarshal(data, &got)
			if !reflect.DeepEqual(got, api.sent) {
				sent, _ := json.Marshal(api.sent)
				t.Errorf("the API sent\n%s\nand it became\n%s", sent, data)
			}
		})
	}
	// None of the SDKs has these two.
	api.used["updateSandbox"], api.used["getMetrics"] = true, true
	for _, operation := range operations() {
		if !api.used[operation.id] {
			t.Errorf("nothing uses %s", operation.id)
		}
	}
}

// constants finds the values of each type of string that the SDK has.
func constants(t *testing.T) map[string][]string {
	t.Helper()
	found := map[string][]string{}
	files, err := filepath.Glob("../*.go")
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range files {
		file, err := parser.ParseFile(token.NewFileSet(), name, nil, parser.SkipObjectResolution)
		if err != nil {
			t.Fatal(err)
		}
		for _, declaration := range file.Decls {
			group, ok := declaration.(*ast.GenDecl)
			if !ok || group.Tok != token.CONST {
				continue
			}
			for _, spec := range group.Specs {
				spec := spec.(*ast.ValueSpec)
				if kind, ok := spec.Type.(*ast.Ident); ok {
					value, err := strconv.Unquote(spec.Values[0].(*ast.BasicLit).Value)
					if err != nil {
						t.Fatal(err)
					}
					found[kind.Name] = append(found[kind.Name], value)
				}
			}
		}
	}
	return found
}

func TestEveryValueHasAConstant(t *testing.T) {
	schemas := "#/components/schemas/"
	described := map[string]string{
		"Image":          schemas + "Sandbox/properties/image",
		"Size":           schemas + "Sandbox/properties/size",
		"User":           schemas + "Sandbox/properties/user",
		"Status":         schemas + "Sandbox/properties/status",
		"StopReason":     schemas + "Sandbox/properties/stopReason",
		"Kept":           schemas + "Sandbox/properties/kept",
		"SnapshotStatus": schemas + "Snapshot/properties/status",
		"CommandStatus":  schemas + "Command/properties/status",
		"FileType":       schemas + "FileInfo/properties/type",
		"PreviewAccess":  schemas + "Preview/properties/access",
		"PreviewHost":    schemas + "Preview/properties/host",
		"ErrorCode":      schemas + "Error/properties/error/properties/code",
		"Signal":         "#/paths/~1v1~1sandboxes~1{id}~1execs~1{execId}~1kill/post/requestBody/content/application~1json/schema/properties/signal",
	}
	found := constants(t)
	all := operations()
	list := slices.IndexFunc(all, func(o operation) bool { return o.id == "listSandboxes" })
	for _, param := range all[list].params {
		values, _ := resolve(param["schema"].(object))["enum"].([]any)
		if name := map[any]string{"sort": "SandboxSort", "order": "Order"}[param["name"]]; name != "" {
			same(t, name, found[name], values)
			delete(found, name)
		}
	}
	for name, pointer := range described {
		same(t, name, found[name], enum(at(pointer)))
		delete(found, name)
	}
	// A stream's events, which the description only has in words.
	delete(found, "EventType")
	for name := range found {
		t.Errorf("nothing checks %s", name)
	}
}

func same(t *testing.T, name string, got []string, values []any) {
	t.Helper()
	var want []string
	for _, value := range values {
		if text, ok := value.(string); ok {
			want = append(want, text)
		}
	}
	slices.Sort(got)
	slices.Sort(want)
	if len(want) == 0 || !slices.Equal(got, want) {
		t.Errorf("%s has the values %q instead of %q", name, got, want)
	}
}
