// Package sessionio connects the session package to the root package's
// private Value and guest plumbing.
package sessionio

import "encoding/json"

// Guest is a reactor serving one session over `session-v1` (ADR 0180).
// Exchange sends one frame and returns its whole reply: a ref of 0 takes the
// next, and a need's result passes the ref of the frame that asked.
type Guest struct {
	Exchange func(method string, fields map[string]any, ref int64) (json.RawMessage, error)
	Close    func()
}

// Hooks holds the root package's session-guest and Value/Shape wiring,
// registered once by session_guest.go.
type Hooks struct {
	OpenGuest        func() (*Guest, error)
	DetachedObject   func(kind any, id string, native any) any
	SessionFunction  func(handle string) any
	FunctionHandle   func(value any) (string, bool)
	DecodeInspection func(ok []byte, object func(kind, id string) (any, bool)) (any, error)
	Decode           func(bytes []byte, object func(string, string) (any, bool), function func(string) (any, bool)) (any, error)
	ObjectShape      func(name string) any
	Shape            func(shape any) json.RawMessage
}

var Current Hooks
