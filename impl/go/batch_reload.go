package northtalk

import (
	"fmt"
	"reflect"
	"runtime"
	"weak"

	"northtalk.org/go/internal/generated"
)

// ReloadCandidate supplies a complete Script source, including its exact line endings.
type ReloadCandidate struct{ Name, Source string }

type ReloadChange struct {
	Script, Previous, Identity          string
	Extensions, Carried, Added, Removed []string
}

type ReloadRange struct{ Unit, Start, End, Line, Col int }
type ReloadClause struct {
	Arity    int
	Deciding bool
	Policy   string
}
type ReloadHandlers struct{ Clauses, Fallback []ReloadClause }

// ReloadFinding includes the evidence applicable to its Kind.
type ReloadFinding struct {
	Script, Kind, Severity                 string
	Diagnostic                             *Diagnostic
	Run                                    *LiveRun
	Range                                  *ReloadRange
	Declaration, Name, Location            string
	Position                               int
	Identity, Previous, Current, Candidate string
	Queue, ID, Destination                 string
	Arity                                  int
	Before, After                          *ReloadHandlers
	Uncertain                              bool
}

type ReloadBinding struct {
	Script, Variable string
	Value            Value
}

// ReloadResult is a detached review or retained outcome. Only "ready" gives
// a Plan. Only "prepared" gives a Prepared handle and current carried values.
// A "published" result lists changed Scripts and stop Reports in load order.
type ReloadResult struct {
	Status   string
	Findings []ReloadFinding
	Changes  []ReloadChange
	Plan     *ReloadPlan
	Prepared *PreparedReload
	Carried  []ReloadBinding
	Changed  []string
	Reports  []Report
}

// ReloadPlan belongs to one Group. Its opaque reactor token freezes the sources.
type ReloadPlan struct{ ref *reloadPlanRef }

type reloadPlanRef struct {
	group *Group
	token string
}

// PreparedReload resolves just the attempt that created it.
type PreparedReload struct {
	group *Group
	token string
}

type reloadReservation struct {
	id, token string
	plan      *reloadPlanRef
	wake      bool
}

const zigBatchFeature = "batch-reload-v1"

var reloadRecord = newZigRecord(reflect.TypeFor[generated.EnvelopeReloadResult](), zigView("reload-result"))

func (g *Group) beginReload() error {
	if !g.reg.batchReload {
		return reactorUnsupported(zigBatchFeature)
	}
	return g.beginWorker()
}

// PreflightReload reviews candidates between Pumps without consuming inputs.
func (g *Group) PreflightReload(candidates []ReloadCandidate) (ReloadResult, error) {
	if err := g.beginReload(); err != nil {
		return ReloadResult{}, err
	}
	defer g.endWorker()
	if g.reloadBusy() {
		return ReloadResult{}, &HostError{Code: ReloadBusy}
	}
	g.mu.Lock()
	discarded := g.discardedPlans
	g.discardedPlans = nil
	g.mu.Unlock()
	for i, token := range discarded {
		if _, err := g.reloadExchange("release-reload-plan", map[string]any{"plan": token}); err != nil {
			g.mu.Lock()
			g.discardedPlans = append(g.discardedPlans, discarded[i:]...)
			g.mu.Unlock()
			return ReloadResult{}, err
		}
	}
	rows := make([]any, len(candidates))
	for i, c := range candidates {
		rows[i] = map[string]any{"name": c.Name, "source": c.Source}
	}
	return g.reloadExchange("preflight-reload", map[string]any{"candidates": rows})
}

// PrepareReload reserves the live Group or returns a stale review. Keep id
// outside the caller so another worker can recover the decision.
func (g *Group) PrepareReload(plan *ReloadPlan, id string) (ReloadResult, error) {
	if err := g.beginReload(); err != nil {
		return ReloadResult{}, err
	}
	defer g.endWorker()
	if g.reloadBusy() {
		return ReloadResult{}, &HostError{Code: ReloadBusy}
	}
	if plan == nil || plan.ref == nil || plan.ref.group != g || id == "" {
		return ReloadResult{}, &HostError{Code: InvalidValue}
	}
	// Answer and Fail must reach the guest before a later publication, even
	// when the normal binary Pump would have carried them in its trailer.
	g.settlementsMu.Lock()
	g.directSettlements = true
	g.settlementsMu.Unlock()
	result, err := g.reloadExchange("prepare-reload", map[string]any{"plan": plan.ref.token, "attempt": id})
	if err == nil && result.Status == "prepared" {
		g.mu.Lock()
		g.reservation = &reloadReservation{id: id, token: result.Prepared.token, plan: plan.ref}
		g.mu.Unlock()
	} else {
		g.resumeSettlements()
	}
	return result, err
}

func (g *Group) resumeSettlements() {
	g.settlementsMu.Lock()
	g.directSettlements = false
	g.settlementsMu.Unlock()
}

// ReloadAttempt recovers a preparation or its retained terminal outcome.
func (g *Group) ReloadAttempt(id string) (ReloadResult, error) {
	return g.resolveReload("reload-attempt", map[string]any{"attempt": id})
}

// ReleaseReloadAttempt discards a terminal result and permanently retires id.
func (g *Group) ReleaseReloadAttempt(id string) error {
	if err := g.beginReload(); err != nil {
		return err
	}
	defer g.endWorker()
	_, err := g.reloadExchange("release-reload-attempt", map[string]any{"attempt": id})
	return err
}

// Publish installs all replacements after confirmed Host commit.
func (p *PreparedReload) Publish() (ReloadResult, error) { return p.resolve("publish-reload") }

// Abort drops the reservation after confirmed non-commit, keeping its plan reusable.
func (p *PreparedReload) Abort() (ReloadResult, error) { return p.resolve("abort-reload") }

func (p *PreparedReload) resolve(method string) (ReloadResult, error) {
	if p == nil || p.group == nil {
		return ReloadResult{}, &HostError{Code: InvalidValue}
	}
	return p.group.resolveReload(method, map[string]any{"handle": p.token})
}

// The guest may have committed even if the caller lost its reply. A terminal
// status is authoritative before decoding Reports. Match the exact attempt
// so that querying or repeating an old decision cannot wake a newer one.
func (g *Group) resolveReload(method string, fields map[string]any) (ReloadResult, error) {
	if err := g.beginReload(); err != nil {
		return ReloadResult{}, err
	}
	wake := false
	defer func() {
		g.endWorker()
		if wake {
			g.ready()
		}
	}()
	reply, err := g.exchangeDecoded(method, fields, nil)
	if err != nil {
		return ReloadResult{}, err
	}
	status := zigText(reply.body.get("status"))
	if status == "published" || status == "aborted" {
		g.mu.Lock()
		if active := g.reservation; active != nil && (fields["attempt"] == active.id || fields["handle"] == active.token) {
			wake = active.wake
			g.reservation = nil
			g.resumeSettlements()
		}
		g.mu.Unlock()
	}
	return g.decodeReload(method, reply)
}

func (g *Group) reloadBusy() bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.reservation != nil
}

// A cleanup only queues the token. Send the release on a worker, never
// inside a finalizer, an unrelated read or a reserved decision.
func (g *Group) reloadPlan(token string) *ReloadPlan {
	plan := &reloadPlanRef{group: g, token: token}
	owner := weak.Make(g)
	runtime.AddCleanup(plan, func(token string) {
		if group := owner.Value(); group != nil {
			group.mu.Lock()
			group.discardedPlans = append(group.discardedPlans, token)
			group.mu.Unlock()
		}
	}, token)
	return &ReloadPlan{ref: plan}
}

func (g *Group) reloadExchange(method string, fields map[string]any) (ReloadResult, error) {
	reply, err := g.exchangeDecoded(method, fields, nil)
	if err != nil {
		return ReloadResult{}, err
	}
	return g.decodeReload(method, reply)
}

func (g *Group) decodeReload(method string, reply zigResponse) (ReloadResult, error) {
	var err error
	var view generated.EnvelopeReloadResult
	if err = reloadRecord.decode(reply.body, reflect.ValueOf(&view).Elem()); err != nil {
		return ReloadResult{}, err
	}
	result := ReloadResult{Status: view.Status}
	bad := fmt.Errorf("invalid %s reply %q", method, view.Status)
	switch view.Status {
	case "ready", "refused", "prepared", "stale":
		evidence, ok := view.Evidence.(zigReply)
		if !ok || !evidence.get("findings").isList() || !evidence.get("changes").isList() {
			return ReloadResult{}, bad
		}
		if err = g.decode(evidence.get("findings"), reflect.ValueOf(&result.Findings).Elem()); err != nil {
			return ReloadResult{}, err
		}
		if err = g.decode(evidence.get("changes"), reflect.ValueOf(&result.Changes).Elem()); err != nil {
			return ReloadResult{}, err
		}
		switch view.Status {
		case "ready", "refused":
			if method != "preflight-reload" {
				return ReloadResult{}, bad
			}
			if view.Status == "ready" {
				if view.Plan == nil || *view.Plan == "" {
					return ReloadResult{}, bad
				}
				result.Plan = g.reloadPlan(*view.Plan)
			}
		case "stale":
			if method != "prepare-reload" {
				return ReloadResult{}, bad
			}
		case "prepared":
			if (method != "prepare-reload" && method != "reload-attempt") || view.Handle == nil || *view.Handle == "" || view.Carried == nil {
				return ReloadResult{}, bad
			}
			result.Prepared = &PreparedReload{group: g, token: *view.Handle}
			result.Carried = make([]ReloadBinding, len(view.Carried))
			for i, row := range view.Carried {
				raw, ok := row.Value.(zigReply)
				if !ok {
					return ReloadResult{}, bad
				}
				v, err := g.decodeValue(raw)
				if err != nil {
					return ReloadResult{}, err
				}
				result.Carried[i] = ReloadBinding{Script: row.Script, Variable: row.Variable, Value: v}
			}
		}
	case "published":
		if reply.completion.err != nil {
			return ReloadResult{}, reply.completion.err
		}
		if (method != "publish-reload" && method != "reload-attempt") || view.Changed == nil || !reply.body.get("reports").isList() || len(reply.completion.result.Reports) != len(view.Changed) {
			return ReloadResult{}, bad
		}
		result.Changed = view.Changed
		result.Reports = reply.completion.result.Reports
	case "aborted":
		if method != "abort-reload" && method != "reload-attempt" {
			return ReloadResult{}, bad
		}
	case "released":
		if method != "release-reload-attempt" && method != "release-reload-plan" {
			return ReloadResult{}, bad
		}
	default:
		return ReloadResult{}, bad
	}
	return result, nil
}

func reloadCoordination(method string) bool {
	switch method {
	case "publish-reload", "abort-reload", "reload-attempt", "release-reload-attempt", "release-reload-plan":
		return true
	}
	return false
}

func (g *Group) deferReloadPump() bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.reservation == nil {
		return false
	}
	g.reservation.wake = true
	return true
}
