package northtalk

import (
	"slices"
	"testing"
)

// Paths cross the Host boundary as their own kind (ADR 0184).
func TestPathBuildReadAndEncode(t *testing.T) {
	p, e := Path(PathKey("a"), PathPos(-1), PathKey("first name"))
	if e != nil || p.Kind() != KindPath || p.String() != `/a/-1/"first name"` {
		t.Fatal(p, e)
	}
	steps, ok := p.AsPath()
	if !ok || !slices.Equal(steps, []PathStep{PathKey("a"), PathPos(-1), PathKey("first name")}) {
		t.Fatal(steps, ok)
	}
	empty, _ := Path()
	if empty.String() != "/" {
		t.Fatal(empty)
	}
	for _, bad := range []PathStep{PathPos(0), PathPos(1 << 31)} {
		if _, e := Path(bad); e == nil {
			t.Fatal("accepted", bad)
		}
	}
	b, e := EncodeValue(p)
	if e != nil || string(b) != `{"$path":["a",-1,"first name"]}` {
		t.Fatal(string(b), e)
	}
	back, e := DecodeValue(b, nil)
	if e != nil || !back.Equal(p) {
		t.Fatal(back, e)
	}
	if j, e := EncodeJSON(p); e != nil || string(j) != `"/a/-1/\"first name\""` {
		t.Fatal(string(j), e)
	}
	for _, s := range []string{`{"$path":[0]}`, `{"$path":[1.0]}`, `{"$path":[2147483648]}`, `{"$path":[true]}`, `{"$path":"/a"}`} {
		if _, e := DecodeValue([]byte(s), nil); e == nil {
			t.Fatal("decoded", s)
		}
	}
	if l := List(text(t, "a")); l.Equal(p) {
		t.Fatal("a Path equals a list")
	}
}

