package crablet

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"math/rand/v2"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/coder/websocket"
)

const maxRetryDelay = 10 * time.Second

// api sends requests: authentication, errors and retries.
type api struct {
	baseURL string
	// A function, because fmt would print the key that is in these headers when
	// someone logs a client.
	header     func() http.Header
	client     *http.Client
	maxRetries int

	// The first wait before a retry. It doubles each time.
	retryDelay time.Duration
	// Between looks at something that is still changing.
	pollInterval time.Duration
	// The API sends something every 15 seconds while a command runs, so this much
	// silence is a dead connection.
	silence time.Duration
	// How long to try to stop a command that nobody waits for any more.
	stopTimeout time.Duration
}

type request struct {
	query  url.Values
	header http.Header
	json   any
	body   []byte
	// Sent as it comes, so it can't be sent again.
	stream io.Reader
	// Set for a POST that does no harm when it is sent twice.
	repeatable bool
}

func (a *api) url(path string, query url.Values) string {
	address := a.baseURL + "/v1" + path
	if len(query) > 0 {
		address += "?" + query.Encode()
	}
	return address
}

// do returns a successful response, whose body the caller closes, or an error.
func (a *api) do(ctx context.Context, method, path string, r request) (*http.Response, error) {
	header := a.header()
	maps.Copy(header, r.header)
	body := r.body
	if r.json != nil {
		encoded, err := json.Marshal(r.json)
		if err != nil {
			return nil, fmt.Errorf("crablet: %w", err)
		}
		body = encoded
		header.Set("Content-Type", "application/json")
	}
	repeatable := r.stream == nil && (method != http.MethodPost || r.repeatable)

	for attempt := 0; ; attempt++ {
		var content io.Reader
		switch {
		case r.stream != nil:
			content = r.stream
			if _, ok := content.(io.Closer); ok {
				// Whoever opened it closes it, and not the HTTP client.
				content = io.NopCloser(content)
			}
		case body != nil:
			content = bytes.NewReader(body)
		}
		req, err := http.NewRequestWithContext(ctx, method, a.url(path, r.query), content)
		if err != nil {
			return nil, fmt.Errorf("crablet: %w", err)
		}
		req.Header = header

		canRetry := repeatable && attempt < a.maxRetries
		delay := backoff(a.retryDelay, attempt)
		delay = delay/2 + rand.N(delay/2+1)

		response, err := a.client.Do(req)
		switch {
		case err != nil:
			if ended := contextError(ctx); ended != nil {
				return nil, ended
			}
			err = &ConnectionError{"could not reach the API", err}
		case response.StatusCode < 300:
			return response, nil
		default:
			refusal := readAPIError(response)
			if ended := contextError(ctx); ended != nil {
				return nil, ended
			}
			canRetry = canRetry && isTemporary(refusal)
			if after, _ := strconv.Atoi(response.Header.Get("Retry-After")); after > 0 {
				delay = time.Duration(min(after, int(maxRetryDelay/time.Second))) * time.Second
			}
			err = refusal
		}
		if !canRetry {
			return nil, err
		}
		if err := sleep(ctx, delay); err != nil {
			return nil, err
		}
	}
}

// json sends a request and decodes the answer, unless answer is nil.
func (a *api) json(ctx context.Context, method, path string, r request, answer any) error {
	response, err := a.do(ctx, method, path, r)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	data, err := readBody(ctx, response.Body)
	if err != nil || answer == nil {
		return err
	}
	if err := json.Unmarshal(data, answer); err != nil {
		return &ConnectionError{"the API's answer can't be read", err}
	}
	return nil
}

// dial opens a WebSocket. ctx only bounds the opening.
func (a *api) dial(ctx context.Context, path string, query url.Values, extra http.Header) (*websocket.Conn, error) {
	header := a.header()
	maps.Copy(header, extra)
	socket, response, err := websocket.Dial(ctx, a.url(path, query), &websocket.DialOptions{
		HTTPClient: a.client,
		HTTPHeader: header,
	})
	if err == nil {
		// A message can be as long as the server likes.
		socket.SetReadLimit(-1)
		return socket, nil
	}
	if ended := contextError(ctx); ended != nil {
		return nil, ended
	}
	if errors.Is(err, websocket.ErrBadStatus) {
		return nil, readAPIError(response)
	}
	return nil, &ConnectionError{"could not connect to the sandbox", err}
}

// readBody reads all of a response's body.
func readBody(ctx context.Context, body io.Reader) ([]byte, error) {
	data, err := io.ReadAll(body)
	if err == nil {
		return data, nil
	}
	if ended := contextError(ctx); ended != nil {
		return nil, ended
	}
	return nil, &ConnectionError{"the API's answer was cut off", err}
}

func readAPIError(response *http.Response) *APIError {
	defer response.Body.Close()
	var answer struct {
		Error struct {
			Code    ErrorCode `json:"code"`
			Message string    `json:"message"`
		} `json:"error"`
	}
	data, _ := io.ReadAll(io.LimitReader(response.Body, 1<<20))
	if json.Unmarshal(data, &answer) == nil && answer.Error.Code != "" {
		return &APIError{response.StatusCode, answer.Error.Code, answer.Error.Message}
	}
	// Not the API's own answer.
	status := strings.TrimSpace(fmt.Sprintf("%d %s", response.StatusCode, http.StatusText(response.StatusCode)))
	return &APIError{StatusCode: response.StatusCode, Message: "the API answered " + status}
}

func isTemporary(err *APIError) bool {
	switch err.StatusCode {
	case http.StatusTooManyRequests:
		// A limit of the workspace doesn't go away by asking again.
		return err.Code == ""
	case http.StatusRequestTimeout, http.StatusInternalServerError, http.StatusBadGateway,
		http.StatusServiceUnavailable, http.StatusGatewayTimeout:
		return true
	}
	return false
}

// backoff doubles a delay for each failure before, up to maxRetryDelay.
func backoff(first time.Duration, failures int) time.Duration {
	return min(first<<min(failures, 10), maxRetryDelay)
}

func sleep(ctx context.Context, d time.Duration) error {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-timer.C:
		return nil
	case <-ctx.Done():
		return contextError(ctx)
	}
}

// seconds is a duration as the API takes it, or nil if there is none. It rounds
// away from zero, so that nothing too short passes for "left out".
func seconds(d time.Duration) *int {
	if d == 0 {
		return nil
	}
	if d == Never {
		return new(int)
	}
	n := int(d / time.Second)
	if rest := d % time.Second; rest > 0 {
		n++
	} else if rest < 0 {
		n--
	}
	return &n
}
