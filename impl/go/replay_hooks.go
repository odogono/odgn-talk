package northtalk

import (
	"northtalk.org/go/internal/replay"
)

func init() {
	replay.Pending = func(group any) []string {
		g := group.(*Group)
		g.callsMu.Lock()
		ids := orderedCalls(g.calls)
		g.callsMu.Unlock()
		out := make([]string, len(ids))
		for i, id := range ids {
			out[i] = string(id)
		}
		return out
	}

	replay.Libraries = func(group any) []any {
		g := group.(*Group)
		out := []any{}
		for _, l := range g.Libraries() {
			out = append(out, l)
		}
		return out
	}
}
