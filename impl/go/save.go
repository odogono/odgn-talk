package northtalk

import (
	"slices"
	"strconv"
	"strings"
)

type RestoreOptions struct {
	Name      string
	OnReady   func()
	Trace     TraceSink
	Libraries []*Library
	Grants    func(script, name string) *Grant
	Resolve   func(kind, id string) (native any, ok bool)
	Mismatch  MismatchPolicy
	// KeepMailbox keeps each changed Script's mailbox in a Partial Restore,
	// as Reload's keepMailbox does. Ignored unless Mismatch is ReloadChanged
	// and the restore is partial.
	KeepMailbox bool
}
type MismatchPolicy int

const (
	RejectMismatch MismatchPolicy = iota
	VariablesOnly
	ReloadChanged
)

type RestoreResult struct {
	Reports         []Report
	VariablesOnly   bool
	Reloaded        []string
	Pending         []PendingCall
	DiscardedRuns   []RunID
	Disposed        []ObjectRef
	DroppedMessages []DeliveryID
	AbandonedCalls  []CallID
}
type ObjectRef struct{ Kind, ID string }
type PendingCall struct {
	ID            CallID
	Script, Grant string
	Operation     OperationRef
	Args          []Value
}
type Settlement struct {
	Answer         *Value
	Fail           *ScriptError
	Reissue, Adopt bool
}

// Save snapshots a Quiescent Group without draining Host Inputs or closing effects.
func (g *Group) Save() ([]byte, error) {
	return g.save()
}

// Restore checks declarations before rehydrating frames. Host bindings and
// futures are rebuilt separately from the saved plain machine data.
func (c *Core) Restore(save []byte, o RestoreOptions, options ...GroupOption) (_ *Group, result RestoreResult, err error) {
	return zigRestore(c, save, o, options)
}

// Settle reserves a pending id immediately, and queues its settlement for the
// first Pump. The adopted Call answers into the restored Group.
func (g *Group) Settle(id CallID, s Settlement) (*Call, error) {
	return g.settle(id, s)
}

func sortedKeys[V any](m map[string]V) []string {
	keys := []string{}
	for key := range m {
		keys = append(keys, key)
	}
	slices.Sort(keys)
	return keys
}
func orderedCalls[V any](m map[CallID]V) []CallID {
	ids := []CallID{}
	for id := range m {
		ids = append(ids, id)
	}
	slices.SortFunc(ids, compareCallID)
	return ids
}
func compareCallID(a, b CallID) int {
	as, ar, ac := splitCall(a)
	bs, br, bc := splitCall(b)
	if n := cmpString(as, bs); n != 0 {
		return n
	}
	if ar < br {
		return -1
	}
	if ar > br {
		return 1
	}
	if ac < bc {
		return -1
	}
	if ac > bc {
		return 1
	}
	return 0
}
func splitCall(id CallID) (string, int64, int64) {
	at := strings.LastIndex(string(id), "/r")
	if at < 0 {
		return string(id), 0, 0
	}
	script, tail := string(id)[:at], string(id)[at+2:]
	run, call, _ := strings.Cut(tail, ".c")
	r, _ := strconv.ParseInt(run, 10, 64)
	c, _ := strconv.ParseInt(call, 10, 64)
	return script, r, c
}
