package crablet

import (
	"context"
	"io"
	"net/http"
	"net/url"
)

// Files is the files of one sandbox. It is [Sandbox].Files. Paths are absolute,
// such as "/workspace/app.py".
type Files struct {
	api  *api
	path string
}

func (f *Files) at(path string) url.Values { return url.Values{"path": {path}} }

var binary = http.Header{"Content-Type": {"application/octet-stream"}}

// Write writes a file, creating its folder. At most 100 MB. The file changes only
// once everything arrived.
func (f *Files) Write(ctx context.Context, path string, data []byte) error {
	return f.api.json(ctx, http.MethodPut, f.path, request{query: f.at(path), header: binary, body: data}, nil)
}

// WriteFrom writes a file like [Files.Write], from an open file, for example. It
// is sent as it comes, without holding it in memory, so it can't be sent again if
// the connection breaks.
func (f *Files) WriteFrom(ctx context.Context, path string, data io.Reader) error {
	return f.api.json(ctx, http.MethodPut, f.path, request{query: f.at(path), header: binary, stream: data}, nil)
}

// Read gives a file's bytes.
func (f *Files) Read(ctx context.Context, path string) ([]byte, error) {
	file, err := f.Open(ctx, path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	return readBody(ctx, file)
}

// Download is a file as it arrives. Close it when you are done.
type Download struct {
	io.ReadCloser
	// Size is in bytes.
	Size int64
}

// Open gives a file as it arrives, for one that is too big for memory. Ending ctx
// also ends the download.
func (f *Files) Open(ctx context.Context, path string) (*Download, error) {
	// Without this, the file could come compressed, and its size would be unknown.
	header := http.Header{"Accept-Encoding": {"identity"}}
	response, err := f.api.do(ctx, http.MethodGet, f.path, request{query: f.at(path), header: header})
	if err != nil {
		return nil, err
	}
	return &Download{response.Body, response.ContentLength}, nil
}

// List gives what is in a directory, hidden files too, sorted by name. Of more
// than 10,000 it gives the first ones, and Truncated is true.
func (f *Files) List(ctx context.Context, path string) (*DirectoryListing, error) {
	return get[DirectoryListing](ctx, f.api, f.path+"/list", f.at(path))
}

// Info says what is at a path: its type, size, permissions and when it changed.
// If there is nothing, the error is an [*APIError] with [CodeNotFound].
func (f *Files) Info(ctx context.Context, path string) (*FileInfo, error) {
	return get[FileInfo](ctx, f.api, f.path+"/info", f.at(path))
}

// Mkdir creates a directory, and the ones above it. It can be there already.
func (f *Files) Mkdir(ctx context.Context, path string) error {
	input := struct {
		Path string `json:"path"`
	}{path}
	return f.api.json(ctx, http.MethodPost, f.path+"/directories", request{json: input, repeatable: true}, nil)
}

// MoveOptions are the options of [Files.Move].
type MoveOptions struct {
	// Overwrite replaces what is at the new path.
	Overwrite bool
}

// Move moves or renames a file or a directory. to is its new path, whose directory
// is created. If something is there already, the error is an [*APIError] with
// [CodeFileExists], unless you set Overwrite.
func (f *Files) Move(ctx context.Context, from, to string, opts *MoveOptions) error {
	input := struct {
		From      string `json:"from"`
		To        string `json:"to"`
		Overwrite bool   `json:"overwrite,omitempty"`
	}{from, to, value(opts).Overwrite}
	return f.api.json(ctx, http.MethodPost, f.path+"/move", request{json: input}, nil)
}

// DeleteFileOptions are the options of [Files.Delete].
type DeleteFileOptions struct {
	// Recursive deletes a directory and everything in it.
	Recursive bool
}

// Delete deletes a file or an empty directory, or any directory with Recursive.
func (f *Files) Delete(ctx context.Context, path string, opts *DeleteFileOptions) error {
	query := f.at(path)
	if value(opts).Recursive {
		query.Set("recursive", "true")
	}
	return f.api.json(ctx, http.MethodDelete, f.path, request{query: query}, nil)
}
