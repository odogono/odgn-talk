package northtalk

import (
	"bytes"
	"fmt"
	"strings"
	"testing"
	"time"

	"northtalk.org/go/internal/generated"
)

func TestZigBackendRestoreRejectsMalformedSaves(t *testing.T) {
	g := New().NewGroup(GroupOptions{})
	s := joinLoad(t, g, "s", "script variable cb = given x: x\nscript variable distance = 3 m\non spin\n repeat forever\n end repeat\nend spin", Limits{})
	s.Deliver(Message{Name: "spin"})
	if _, err := g.Pump(time.Unix(1, 0), PumpOptions{FuelSlice: 10}); err != nil {
		t.Fatal(err)
	}
	saved, err := g.Save()
	if err != nil {
		t.Fatal(err)
	}
	z := parseZigSave(t, saved)
	badMagic := bytes.Clone(saved)
	badMagic[0] = 'X'
	badDigest := bytes.Clone(saved)
	badDigest[len(badDigest)-1] ^= 1
	missing := z
	missing.sections = []byte{0}
	extra := z
	extra.sections = append(bytes.Clone(z.sections), 0)
	legacy := z
	legacy.magic = []byte("NTZS")
	legacy.format = 17
	type malformedSave struct {
		name string
		save []byte
	}
	cases := []malformedSave{
		{"magic", badMagic},
		{"digest", badDigest},
		{"truncated digest", saved[:len(saved)-1]},
		{"missing state", missing.encode()},
		{"extra state", extra.encode()},
		{"zig format 17", legacy.encode()},
	}
	// Every other prior format must remain invalid even under VariablesOnly. Re-sign
	// each mutation so rejection tests the format, rather than its checksum.
	for old := uint64(0); old < z.format; old++ {
		if old == 1 || old == 2 {
			continue // format 3 still reads formats 1 and 2; see TestZigBackendRestoresFormat1
		}
		prior := z
		prior.format = old
		cases = append(cases, malformedSave{fmt.Sprintf("format %d", old), prior.encode()})
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			for _, policy := range []MismatchPolicy{RejectMismatch, VariablesOnly} {
				t.Run(fmt.Sprint(policy), func(t *testing.T) {
					restored, result, err := New().Restore(tc.save, RestoreOptions{Mismatch: policy})
					host, ok := err.(*HostError)
					if !ok || host.Code != InvalidSave || restored != nil || len(result.Reports) != 0 {
						t.Fatalf("malformed save accepted: %v, %#v, %v", restored, result, err)
					}
				})
			}
		})
	}
}

// A transport fixture supplies the live participant that the public scoped
// Capability attachment slice (#1050) will expose. The Save being checked is
// the ordinary public Group.Save, including its refusal Trace and attempt id.
func TestZigBackendSaveRefusesLiveEffects(t *testing.T) {
	var trace lines
	g := New().NewGroup(GroupOptions{Trace: &trace})
	b := g.backend.(*zigGroup)
	for _, step := range []struct {
		method string
		fields map[string]any
		load   *generated.EnvelopeLoad
	}{
		{"define-capability", map[string]any{"name": "resource", "segmentLifecycle": true, "ops": []any{map[string]any{"name": "touch", "mode": "immediate", "result": "nothing", "segmentBound": true}}}, nil},
		{"grant", map[string]any{"capability": "resource", "ops": "all"}, nil},
		{"load", nil, &generated.EnvelopeLoad{Name: "s", Source: "on go\n ask api to touch\n repeat forever\n end repeat\nend go\n", Grants: map[string]any{"api": 1}}},
		{"deliver", map[string]any{"to": map[string]any{"script": "s"}, "message": map[string]any{"name": "go"}}, nil},
	} {
		out := zigOut{fields: step.fields, load: step.load}
		if out.fields == nil {
			out.fields = map[string]any{}
		}
		if reply, err := b.exchangeFrame(step.method, out, nil); err != nil || reply.failure != nil {
			t.Fatal(err, reply.failure)
		}
	}
	fields := map[string]any{"m": "pump", "ref": int64(100), "group": b.groupHandle(), "now": "2026-10-15T12:00:00Z", "fuelSlice": 30}
	completed := false
	for i := 0; i < 10; i++ {
		packet, err := b.frame(zigOut{fields: fields})
		if err != nil {
			t.Fatal(err)
		}
		b.observe(packet)
		if packet.failure != nil {
			t.Fatal(packet.failure)
		}
		// A binary need (#1311) still takes its JSON result.
		kind := ""
		if packet.need != nil {
			kind = packet.need.kind
		}
		if kind == "" {
			completed = true
			break
		}
		switch kind {
		case "trace":
			fields = map[string]any{"m": "trace-result", "ref": int64(100), "group": b.groupHandle()}
		case "effect":
			fields = map[string]any{"m": "effect-result", "ref": int64(100), "group": b.groupHandle(), "status": "ok"}
		case "op":
			fields = map[string]any{"m": "op-result", "ref": int64(100), "group": b.groupHandle(), "result": nil}
		default:
			t.Fatal(kind)
		}
	}
	if !completed {
		t.Fatal("fixture did not finish its Pump")
	}
	trace = nil
	saved, err := g.Save()
	if host, ok := err.(*HostError); !ok || host.Code != EffectsPending || saved != nil {
		t.Fatal(saved, err)
	}
	if len(trace) != 2 || trace[0] != "> save s1" || trace[1] != `refused code="effects pending"` {
		t.Fatal(trace)
	}
	// A refusal advances only the attempt counter and leaves live state intact.
	_, err = g.Save()
	if host, ok := err.(*HostError); !ok || host.Code != EffectsPending || !strings.Contains(strings.Join(trace, "\n"), "> save s2") {
		t.Fatal(trace, err)
	}
}

// Chapter 10: version 2 readers also read version 1, which holds no Path.
func TestZigBackendRestoresFormat1(t *testing.T) {
	g := New().NewGroup(GroupOptions{})
	joinLoad(t, g, "s", "script variable distance = 3 m", Limits{})
	saved, err := g.Save()
	if err != nil {
		t.Fatal(err)
	}
	prior := parseZigSave(t, saved)
	prior.format = 1
	restored, _, err := New().Restore(prior.encode(), RestoreOptions{})
	if err != nil || restored == nil {
		t.Fatalf("format 1 save refused: %v", err)
	}
}
