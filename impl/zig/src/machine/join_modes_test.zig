//! Racing (`wait for first of`) and settled (`wait for each of`) Joins
//! (ADR 0199), observed through the Trace and save/restore.
const std = @import("std");
const machine = @import("machine.zig");
const snapshot = @import("snapshot.zig");

const testing = std.testing;
const Allocator = std.mem.Allocator;

const start: i64 = 1790000000;

fn runTrace(gpa: Allocator, source: []const u8, advance_s: i64) ![]u8 {
    var out: std.Io.Writer.Allocating = .init(gpa);
    errdefer out.deinit();
    var g: machine.Group = .init(gpa, &out.writer);
    defer g.deinit();
    try testing.expect(try g.load("s", source, .{}) == .loaded);
    _ = try g.deliver("s", "go", &.{}, false);
    var t: i64 = 0;
    while (t <= advance_s) : (t += 1) {
        try g.pump(.{ .seconds = start + t, .micros = 0 });
    }
    return out.toOwnedSlice();
}

test "wait for first of resolves with the first winner and writes only its Result Target" {
    const gpa = testing.allocator;
    const source =
        \\on go
        \\  put "unset" into a
        \\  put "unset" into b
        \\  wait for first of
        \\    send slow to me into a and wait
        \\    send fast to me into b and wait
        \\  end wait
        \\  return [it, a, b]
        \\end go
        \\on slow
        \\  wait 5 s
        \\  return "slow"
        \\end slow
        \\on fast
        \\  wait 1 s
        \\  return "fast"
        \\end fast
        \\
    ;
    const trace = try runTrace(gpa, source, 2);
    defer gpa.free(trace);
    try testing.expect(std.mem.indexOf(u8, trace, "end=join-end mode=first") != null);
    try testing.expect(std.mem.indexOf(u8, trace, "handler=go") != null);
    try testing.expect(std.mem.indexOf(u8, trace, "[\"fast\", \"unset\", \"fast\"]") != null);
}

test "wait for first of ignores earlier failure when a later member wins" {
    const gpa = testing.allocator;
    const source =
        \\on go
        \\  wait for first of
        \\    send boom to me and wait
        \\    send ok to me and wait
        \\  end wait
        \\  return it
        \\end go
        \\on boom
        \\  wait 1 s
        \\  throw "nope"
        \\end boom
        \\on ok
        \\  wait 2 s
        \\  return "winner"
        \\end ok
        \\
    ;
    const trace = try runTrace(gpa, source, 3);
    defer gpa.free(trace);
    try testing.expect(std.mem.indexOf(u8, trace, "value=\"winner\"") != null);
}

test "wait for first of raises the earliest-started error with index when all fail" {
    const gpa = testing.allocator;
    const source =
        \\on go
        \\  try
        \\    wait for first of
        \\      send slowFail to me and wait
        \\      send fastFail to me and wait
        \\    end wait
        \\  catch e
        \\    return [e's code, e's error's code, e's index]
        \\  end try
        \\end go
        \\on slowFail
        \\  wait 2 s
        \\  throw "first"
        \\end slowFail
        \\on fastFail
        \\  wait 1 s
        \\  throw "second"
        \\end fastFail
        \\
    ;
    const trace = try runTrace(gpa, source, 3);
    defer gpa.free(trace);
    try testing.expect(std.mem.indexOf(u8, trace, "[\"send failed\", \"first\", 1]") != null);
}

test "wait for first of raises no winner with zero members and no suspension" {
    const gpa = testing.allocator;
    const source =
        \\on go
        \\  try
        \\    wait for first of
        \\      if false then
        \\        send fast to me and wait
        \\      end if
        \\    end wait
        \\  catch e
        \\    return e's code
        \\  end try
        \\end go
        \\on fast
        \\  return 1
        \\end fast
        \\
    ;
    const trace = try runTrace(gpa, source, 0);
    defer gpa.free(trace);
    try testing.expect(std.mem.indexOf(u8, trace, "end=join-end") == null);
    try testing.expect(std.mem.indexOf(u8, trace, "value=\"no winner\"") != null);
}

test "wait for each of collects mixed outcomes in start order and writes targets" {
    const gpa = testing.allocator;
    const source =
        \\on go
        \\  wait for each of
        \\    send ok to me into a and wait
        \\    send boom to me into b and wait
        \\  end wait
        \\  let [firstRes, secondRes] be it
        \\  return [firstRes's ok, firstRes's value, secondRes's ok, secondRes's error's code, secondRes's error's error's code, secondRes's error's index, a's value, b's error's error's code]
        \\end go
        \\on ok
        \\  wait 2 s
        \\  return "yay"
        \\end ok
        \\on boom
        \\  wait 1 s
        \\  throw "bad"
        \\end boom
        \\
    ;
    const trace = try runTrace(gpa, source, 3);
    defer gpa.free(trace);
    try testing.expect(std.mem.indexOf(u8, trace, "end=join-end mode=each") != null);
    try testing.expect(std.mem.indexOf(u8, trace, "[true, \"yay\", false, \"send failed\", \"bad\", 2, \"yay\", \"bad\"]") != null);
}

test "wait for each of returns an empty list with zero members" {
    const gpa = testing.allocator;
    const source =
        \\on go
        \\  wait for each of
        \\    if false then
        \\      send ok to me and wait
        \\    end if
        \\  end wait
        \\  return it
        \\end go
        \\on ok
        \\  return 1
        \\end ok
        \\
    ;
    const trace = try runTrace(gpa, source, 0);
    defer gpa.free(trace);
    try testing.expect(std.mem.indexOf(u8, trace, "end=join-end") == null);
    try testing.expect(std.mem.indexOf(u8, trace, "value=[]") != null);
}

test "wait for first of and wait for each of survive save and restore mid-Join" {
    const gpa = testing.allocator;
    const cases = [_]struct {
        source: []const u8,
        want: []const u8,
    }{
        .{
            .source =
                \\on go
                \\  wait for first of
                \\    send boom to me and wait
                \\    send ok to me and wait
                \\  end wait
                \\  return it
                \\end go
                \\on boom
                \\  wait 1 s
                \\  throw "nope"
                \\end boom
                \\on ok
                \\  wait 3 s
                \\  return "restored-winner"
                \\end ok
                \\
            ,
            .want = "value=\"restored-winner\"",
        },
        .{
            .source =
                \\on go
                \\  wait for each of
                \\    send boom to me and wait
                \\    send ok to me and wait
                \\  end wait
                \\  let [firstRes, secondRes] be it
                \\  return [firstRes's ok, firstRes's error's error's code, secondRes's ok, secondRes's value]
                \\end go
                \\on boom
                \\  wait 1 s
                \\  throw "nope"
                \\end boom
                \\on ok
                \\  wait 3 s
                \\  return "restored-each"
                \\end ok
                \\
            ,
            .want = "[false, \"nope\", true, \"restored-each\"]",
        },
    };
    for (cases) |c| {
        var g: machine.Group = .init(gpa, null);
        defer g.deinit();
        try testing.expect(try g.load("s", c.source, .{}) == .loaded);
        _ = try g.deliver("s", "go", &.{}, false);
        try g.pump(.{ .seconds = start, .micros = 0 });
        // After 1s, `boom` has settled as a failure while `ok` is still pending.
        try g.pump(.{ .seconds = start + 1, .micros = 0 });
        const bytes = try snapshot.save(&g, gpa, try g.groupFingerprint());
        defer gpa.free(bytes);

        var out: std.Io.Writer.Allocating = .init(gpa);
        defer out.deinit();
        var restored: machine.Group = .init(gpa, &out.writer);
        defer restored.deinit();
        var res: snapshot.Result = .{};
        defer res.deinit(gpa);
        try testing.expectEqual(snapshot.Outcome.full, try snapshot.restore(&restored, bytes, .{}, &res));
        try restored.pump(.{ .seconds = start + 3, .micros = 0 });
        try testing.expect(std.mem.indexOf(u8, out.written(), c.want) != null);
    }
}
