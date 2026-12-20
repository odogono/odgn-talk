package northtalk

import (
	"time"

	"northtalk.org/go/internal/driverhook"
)

func init() {
	driverhook.DeferPump = func(group any) bool { return group.(*Group).deferReloadPump() }
	driverhook.Bind = func(group any, update func(time.Time)) {
		group.(*Group).refreshDeadline = update
	}
}

// CancelCausalWorkResult describes the sweep and the earliest surviving deadline.
type CancelCausalWorkResult struct {
	Reports      []Report
	NextDeadline time.Time
}

// BroadcastCancelled ends an unexpanded Broadcast without selecting recipients.
type BroadcastCancelled struct {
	Broadcast BroadcastID
}

func (*BroadcastCancelled) isReport() {}

// CancelCausalWork ends outstanding Runs and messages rooted at the given
// Delivery or Broadcast ids. It is a worker call and does not run a Pump.
func (g *Group) CancelCausalWork(ids []string) (CancelCausalWorkResult, error) {
	var out CancelCausalWorkResult
	if !g.reg.causalWork {
		return out, reactorUnsupported(zigCausalWorkFeature)
	}
	if ids == nil {
		ids = []string{}
	}
	fields := map[string]any{"ids": ids}
	if err := g.beginWorkerFrame("cancel-causal-work", fields); err != nil {
		return out, err
	}
	defer g.endWorker()
	var ready bool
	_, err := g.exchangeDecoded("cancel-causal-work", fields, func(reply zigResponse) error {
		if reply.failure != nil {
			return nil
		}
		result, err := g.completePump(reply.completion)
		out.Reports, out.NextDeadline = result.Reports, result.NextDeadline
		ready, _ = reply.body.get("ready").boolean()
		return err
	})
	if err == nil {
		if out.Reports == nil {
			out.Reports = []Report{}
		}
		if g.refreshDeadline != nil {
			g.refreshDeadline(out.NextDeadline)
		}
		if ready {
			g.ready()
		}
	}
	return out, err
}
