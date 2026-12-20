package corpus

import (
	"strings"
	"testing"

	"northtalk.org/go/internal/value"
)

func TestTraceSourceFieldsPreserveScalars(t *testing.T) {
	for _, input := range []string{
		"> extend s source=",
		"> reload s carry=yes source=",
		"> replace-library lib carry=no source=",
	} {
		for _, encoded := range []string{`"é"`, `"e" & fromCodePoint(769)`} {
			t.Run(input+encoded, func(t *testing.T) {
				record, err := ParseRecord(input + encoded)
				if err != nil {
					t.Fatal(err)
				}
				field := record.Fields[len(record.Fields)-1]
				if field.Raw != encoded || field.Value.Kind != value.Text || field.Value.Text() != "e\u0301" {
					t.Fatalf("source scalars changed: %#v", field)
				}
			})
		}
		for _, encoded := range []string{"nothing", "1", `["é"]`, `"é".."z"`} {
			if _, err := ParseRecord(input + encoded); err == nil {
				t.Errorf("accepted non-text source: %s%s", input, encoded)
			}
		}
	}
}

func TestTraceValueTextStillNormalizes(t *testing.T) {
	for _, line := range []string{
		`> answer s/r1.c1 value="é"`,
		`> stub console.read value="e" & fromCodePoint(769)`,
		`vars s source="é"`,
	} {
		record, err := ParseRecord(line)
		if err != nil {
			t.Fatal(err)
		}
		if got := record.Fields[0].Value.Text(); got != "é" {
			t.Errorf("Value text was not normalized: %q", got)
		}
	}
}

func TestBatchReloadSourceAndShape(t *testing.T) {
	records, err := ParseTrace("> batch-reload scripts=[[\"s\", \"e\u0301, ]\" & newline, \"abc\"]]\n")
	if err != nil {
		t.Fatal(err)
	}
	if got := records[0].Fields[0].Value.ListAt(0).ListAt(1).Text(); got != "e\u0301, ]\n" {
		t.Fatalf("changed source %q", got)
	}
	for _, scripts := range []string{"[]", `[["s", "text"]]`, `[["s", 42, "abc"]]`, `[["s", "text", "abc"], []]`} {
		if _, err := ParseTrace("> batch-reload scripts=" + scripts + "\n"); err == nil {
			t.Errorf("accepted malformed replacements %s", scripts)
		}
	}
}

func TestBatchReloadMismatchDoesNotPublish(t *testing.T) {
	h, err := NewReplayHost(Setup{"scripts": []any{
		Setup{"name": "a", "text": ""},
		Setup{"name": "b", "text": ""},
	}})
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close()
	for _, name := range []string{"a", "b"} {
		if err := h.Apply("> load " + name); err != nil {
			t.Fatal(err)
		}
	}
	before := h.Group().Fingerprint()
	written := strings.Join(h.x.lines, "\n")
	const first = `["a", "-- edit", "1c0f476759a22d514eb73b94f9ca86441a8d8c2beba4e3aa50bdc7867b6f2424"]`
	const second = `["b", "-- edit", "c6c72d1a4dd839b53db46fc0a626b4d66e045ec855d78e9786ccf44e503fd7d9"]`
	const prefix = "> batch-reload scripts=["
	for _, entries := range []string{first + `, ["b", "-- edit", "bad"]`, second + ", " + first, "", first + ", []"} {
		if err := h.Apply(prefix + entries + "]"); err == nil {
			t.Fatalf("accepted %s", entries)
		}
		if h.Group().Fingerprint() != before || strings.Join(h.x.lines, "\n") != written {
			t.Fatalf("changed Group or Trace for %s", entries)
		}
	}
	if err := h.Apply(prefix + first + ", " + second + "]"); err != nil {
		t.Fatal(err)
	}
}
