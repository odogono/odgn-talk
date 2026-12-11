//! Map literal shorthand and spread at runtime (ADR 0189, #2444), observed
//! through the Trace: values and key order, `wrong kind` and its position,
//! and `map-extend`'s Fuel.
const std = @import("std");
const machine = @import("machine.zig");
const snapshot = @import("snapshot.zig");

const testing = std.testing;
const Allocator = std.mem.Allocator;

const clock: @import("../value.zig").dates.Instant = .{ .seconds = 1790000000, .micros = 0 };

/// The `run` record of handler `go` in `source`, after one Pump.
fn runOf(gpa: Allocator, source: []const u8) ![]u8 {
    var out: std.Io.Writer.Allocating = .init(gpa);
    defer out.deinit();
    var g: machine.Group = .init(gpa, &out.writer);
    defer g.deinit();
    try testing.expect(try g.load("s", source, .{}) == .loaded);
    _ = try g.deliver("s", "go", &.{}, true);
    try g.pump(clock);
    const trace = out.written();
    const at = std.mem.indexOf(u8, trace, "\nrun ").? + 1;
    const end = std.mem.indexOfScalarPos(u8, trace, at, '\n').?;
    return gpa.dupe(u8, trace[at..end]);
}

fn expectContains(haystack: []const u8, needle: []const u8) !void {
    if (std.mem.indexOf(u8, haystack, needle) == null) {
        std.debug.print("expected to find\n  {s}\nin\n  {s}\n", .{ needle, haystack });
        return error.TestExpectedContains;
    }
}

fn fuelOf(run: []const u8) !u64 {
    const at = std.mem.lastIndexOf(u8, run, " fuel=").? + 6;
    const end = std.mem.indexOfScalarPos(u8, run, at, ' ') orelse run.len;
    return std.fmt.parseInt(u64, run[at..end], 10);
}

test "a later value wins and a key already present keeps its position" {
    const gpa = testing.allocator;
    const run = try runOf(gpa,
        \\on go
        \\ put "a" into id
        \\ put {id, x: 1, y: 2} into p
        \\ return [{...p, x: 9, z: 3}, {z: 0, ...p, id: "b"}, {...p, ...{y: 7}}, {...{}}, {offer: 1}]
        \\end go
    );
    defer gpa.free(run);
    try expectContains(run, "value=[{id: \"a\", x: 9, y: 2, z: 3}, {z: 0, id: \"b\", x: 1, y: 2}, {id: \"a\", x: 1, y: 7}, {}, {offer: 1}]");
}

test "a spread of anything but a map is wrong kind at its `...`" {
    const gpa = testing.allocator;
    inline for (.{ .{ "nothing", "nothing" }, .{ "[1]", "list" }, .{ "\"t\"", "text" } }) |c| {
        const run = try runOf(gpa, "on go\n return {a: 1, ...(" ++ c[0] ++ ")}\nend go\n");
        defer gpa.free(run);
        try expectContains(run, "error={code: \"wrong kind\", expected: \"map\", got: \"" ++ c[1] ++ "\"");
        try expectContains(run, "line: 2, column: 16}");
    }
}

test "map-extend charges 4 + entries(result) / 16 Fuel" {
    const gpa = testing.allocator;
    const plain = try runOf(gpa, "on go\n return {x: 1}\nend go\n");
    defer gpa.free(plain);
    // An empty `{}` is `map` (2 Fuel), then `map-extend` over one entry.
    const empty = try runOf(gpa, "on go\n return {x: 1, ...{}}\nend go\n");
    defer gpa.free(empty);
    try testing.expectEqual(try fuelOf(plain) + 2 + 5, try fuelOf(empty));
    const keys = "a1: 1, a2: 1, a3: 1, a4: 1, a5: 1, a6: 1, a7: 1, a8: 1, a9: 1, b1: 1, b2: 1, b3: 1, b4: 1, b5: 1, b6: 1, b7: 1";
    const base = try runOf(gpa, "on go\n put {" ++ keys ++ "} into m\n return m\nend go\n");
    defer gpa.free(base);
    const later = try runOf(gpa, "on go\n put {" ++ keys ++ "} into m\n return {...m, c: 1}\nend go\n");
    defer gpa.free(later);
    // Beyond the same `load m`: `map` (2) for the empty first run,
    // `map-extend` over 16 entries (5), then `const` (1), `map` (4) and
    // `map-extend` over 17 (6).
    try testing.expectEqual(try fuelOf(base) + 2 + 5 + 1 + 4 + 6, try fuelOf(later));
}

fn expectSaveRestoreMatches(source: []const u8, expected: []const u8) !void {
    const gpa = testing.allocator;
    var out: std.Io.Writer.Allocating = .init(gpa);
    defer out.deinit();
    var g: machine.Group = .init(gpa, &out.writer);
    defer g.deinit();
    try testing.expect(try g.load("s", source, .{}) == .loaded);
    const requested = try g.deliver("s", "go", &.{}, true);
    for (0..500) |_| {
        const fingerprint = try g.groupFingerprint();
        const bytes = try snapshot.save(&g, gpa, fingerprint);
        defer gpa.free(bytes);
        var copied: std.Io.Writer.Allocating = .init(gpa);
        defer copied.deinit();
        var copy: machine.Group = .init(gpa, &copied.writer);
        defer copy.deinit();
        var result: snapshot.Result = .{};
        defer result.deinit(gpa);
        try testing.expectEqual(snapshot.Outcome.full, try snapshot.restore(&copy, bytes, .{}, &result));
        const resaved = try snapshot.save(&copy, gpa, fingerprint);
        defer gpa.free(resaved);
        try testing.expectEqualSlices(u8, bytes, resaved);
        out.writer.end = 0;
        copied.writer.end = 0;
        try g.pumpWith(clock, 1, 0);
        try copy.pumpWith(clock, 1, 0);
        try testing.expectEqualStrings(out.written(), copied.written());
        if (g.results.get(requested)) |value| {
            try testing.expect(try value.equal(copy.results.get(requested).?));
            const shown = try @import("../display.zig").string(gpa, value);
            defer gpa.free(shown);
            try testing.expectEqualStrings(expected, shown);
            return;
        }
    }
    return error.TestUnexpectedResult;
}

test "saving and restoring mid-iteration works for maps and Paths" {
    try expectSaveRestoreMatches(
        \\on go
        \\  repeat for each {key, value} in {a: 1, b: nothing, c: 3} counting i collecting [i, key, value] into out
        \\  end repeat
        \\  return out
        \\end go
        \\
    , "[[1, \"a\", 1], [2, \"b\", nothing], [3, \"c\", 3]]");
    try expectSaveRestoreMatches(
        \\on go
        \\  repeat for each step in /users/1/name counting i collecting [i, step] into out
        \\  end repeat
        \\  return out
        \\end go
        \\
    , "[[1, \"users\"], [2, 1], [3, \"name\"]]");
}
