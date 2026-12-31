package crablet

import (
	"context"
	"errors"
	"fmt"
)

// ErrorCode says what went wrong, for your program. The API can add codes, so
// don't rely on a closed list.
type ErrorCode string

// The codes that the API answers with today. See
// https://docs.crablet.dev/api-reference/errors.
const (
	CodeInvalidRequest       ErrorCode = "invalid_request"
	CodeUnauthorized         ErrorCode = "unauthorized"
	CodePaymentRequired      ErrorCode = "payment_required"
	CodeForbidden            ErrorCode = "forbidden"
	CodeNotFound             ErrorCode = "not_found"
	CodeSandboxNotRunning    ErrorCode = "sandbox_not_running"
	CodeSandboxNotPaused     ErrorCode = "sandbox_not_paused"
	CodeSnapshotNotReady     ErrorCode = "snapshot_not_ready"
	CodeFileExists           ErrorCode = "file_exists"
	CodeFileTooLarge         ErrorCode = "file_too_large"
	CodeSandboxLimitReached  ErrorCode = "sandbox_limit_reached"
	CodeSnapshotLimitReached ErrorCode = "snapshot_limit_reached"
	CodeInternalError        ErrorCode = "internal_error"
	CodeProviderError        ErrorCode = "provider_error"
	CodeNoCapacity           ErrorCode = "no_capacity"
)

// APIError is an error that the API answered with.
type APIError struct {
	// StatusCode is the HTTP status.
	StatusCode int
	// Code is empty when the answer didn't come from the API, but from a proxy,
	// for example.
	Code ErrorCode
	// Message is for people, and can change.
	Message string
}

func (e *APIError) Error() string {
	if e.Code == "" {
		return "crablet: " + e.Message
	}
	return fmt.Sprintf("crablet: %s (%s)", e.Message, e.Code)
}

// ConnectionError means that the API couldn't be reached, or that the connection
// broke. When your context ended, you get the context's error instead.
type ConnectionError struct {
	message string
	// Err is what went wrong underneath. It can be nil.
	Err error
}

func (e *ConnectionError) Error() string {
	if e.Err == nil {
		return "crablet: " + e.message
	}
	return fmt.Sprintf("crablet: %s: %v", e.message, e.Err)
}

func (e *ConnectionError) Unwrap() error { return e.Err }

// CommandLostError means that nobody saw a command end, for example because its
// sandbox expired or was deleted first, or paused without its memory.
type CommandLostError struct {
	CommandID string
}

func (e *CommandLostError) Error() string {
	return fmt.Sprintf("crablet: command %s was lost: its sandbox stopped before it ended", e.CommandID)
}

// SnapshotFailedError means that a snapshot couldn't be made from its Docker
// image.
type SnapshotFailedError struct {
	SnapshotID string
	Reason     string
}

func (e *SnapshotFailedError) Error() string {
	return fmt.Sprintf("crablet: snapshot %s failed: %s", e.SnapshotID, e.Reason)
}

// ErrSandboxStopped is what reading from a [Terminal] ends with when its sandbox
// paused or stopped.
var ErrSandboxStopped = errors.New("crablet: the sandbox paused or stopped")

// contextError is why ctx ended, or nil if it hasn't. It matches the context's
// error and its cause.
func contextError(ctx context.Context) error {
	err := ctx.Err()
	if err == nil {
		return nil
	}
	if cause := context.Cause(ctx); cause != err {
		return fmt.Errorf("%w: %w", err, cause)
	}
	return err
}
