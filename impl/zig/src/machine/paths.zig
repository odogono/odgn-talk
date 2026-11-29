//! Paths (chapter 3, chapter 4 and ADR 0184): checking segments, reading
//! through a Path as `lookup` does, and writing and deleting through one as
//! `withPath` and `withoutPath` do. Each step's Fuel and allocation is the
//! matching key or item read or write's (chapter 8, `path-get`, `path-set`).
const std = @import("std");
const Allocator = std.mem.Allocator;
const model = @import("../value.zig");
const chunks = @import("chunks.zig");
const Value = model.Value;

pub const Error = error{OutOfMemory};

/// What a Path operation raises. Borrowed values stay alive while the
/// operation's inputs do; `depth` counts the steps that reached `value`.
pub const Fault = union(enum) {
    /// `wrong kind` at a step, with `path` the steps before it.
    step: struct { expected: []const u8, value: *const Value, depth: usize },
    /// `wrong kind` for the Path operand or a segment, with no `path`.
    operand: struct { expected: []const u8, value: *const Value },
    /// `out of range`, owning its value.
    out_of_range: struct { field: []const u8, value: *Value },
    /// `withoutPath` of the empty Path.
    empty_delete,
};

/// A step's charges, summed over the steps an operation takes.
pub const Charge = struct { fuel: u64 = 0, alloc: u64 = 0 };

fn ceilDiv(x: u64, d: u64) u64 {
    return (x + d - 1) / d;
}

/// The segment a hole's value gives: text is a key, a non-zero integer
/// within the position limit a position. Returns an owned reference.
pub fn segment(gpa: Allocator, v: *Value, fault: *Fault) (Error || error{Fault})!*Value {
    switch (v.data) {
        .text => return v.retain(),
        .number => |n| {
            const i = n.integer(i64) catch {
                // An integer too large for i64 is still an integer.
                if (wholeNumber(n)) return outOfRange(v, fault);
                fault.* = .{ .operand = .{ .expected = "integer", .value = v } };
                return error.Fault;
            };
            if (i == 0 or i > model.position_limit or i < -model.position_limit) return outOfRange(v, fault);
            if (n.exponent == 0) return v.retain();
            return model.scalar(gpa, .{ .number = model.Decimal.fromInt(i) }) catch error.OutOfMemory;
        },
        else => {
            fault.* = .{ .operand = .{ .expected = "text", .value = v } };
            return error.Fault;
        },
    }
}

fn wholeNumber(n: model.Decimal) bool {
    var c = n.coefficient;
    var e = n.exponent;
    while (e < 0) : (e += 1) {
        if (c % 10 != 0) return false;
        c /= 10;
    }
    return true;
}

fn outOfRange(v: *Value, fault: *Fault) error{Fault} {
    fault.* = .{ .out_of_range = .{ .field = "position", .value = v.retain() } };
    return error.Fault;
}

/// A Path built from `segments`, each a hole's value, checked in order.
pub fn build(gpa: Allocator, segments: []const *Value, fault: *Fault) (Error || error{Fault})!*Value {
    var out: std.ArrayList(*Value) = .empty;
    defer {
        for (out.items) |x| x.release();
        out.deinit(gpa);
    }
    try out.ensureTotalCapacity(gpa, segments.len);
    for (segments) |s| out.appendAssumeCapacity(try segment(gpa, @constCast(s), fault));
    return model.path(gpa, out.items) catch error.OutOfMemory;
}

/// `so_far` joined with every segment of `more`, a Path or a list whose
/// elements are checked as holes' values are.
pub fn join(gpa: Allocator, so_far: *Value, more: *Value, fault: *Fault) (Error || error{Fault})!*Value {
    const tail: []const *Value = switch (more.data) {
        .path => |p| p,
        .list => |l| l,
        else => {
            fault.* = .{ .operand = .{ .expected = "path", .value = more } };
            return error.Fault;
        },
    };
    var out: std.ArrayList(*Value) = .empty;
    defer {
        for (out.items) |x| x.release();
        out.deinit(gpa);
    }
    try out.ensureTotalCapacity(gpa, so_far.data.path.len + tail.len);
    for (so_far.data.path) |s| out.appendAssumeCapacity(s.retain());
    for (tail) |s| out.appendAssumeCapacity(if (more.data == .path) s.retain() else try segment(gpa, @constCast(s), fault));
    if (tail.len == 0) return so_far.retain();
    return model.path(gpa, out.items) catch error.OutOfMemory;
}

/// The steps of `p`, a Path or a Value Path, checked before any step as
/// `lookup` checks them: texts and integers, `0` included.
pub fn steps(p: *const Value, fault: *Fault) error{Fault}![]const *Value {
    switch (p.data) {
        .path => |segs| return segs,
        .list => |items| {
            for (items) |s| switch (s.data) {
                .text => {},
                .number => |n| if (!wholeNumber(n)) {
                    fault.* = .{ .operand = .{ .expected = "integer", .value = s } };
                    return error.Fault;
                },
                else => {
                    fault.* = .{ .operand = .{ .expected = "text", .value = s } };
                    return error.Fault;
                },
            };
            return items;
        },
        else => {
            fault.* = .{ .operand = .{ .expected = "path", .value = p } };
            return error.Fault;
        },
    }
}

/// The Path of the first `depth` steps, for an error's `path` field.
pub fn prefix(gpa: Allocator, segs: []const *Value, depth: usize) Error!*Value {
    var out: std.ArrayList(*Value) = .empty;
    defer {
        for (out.items) |x| x.release();
        out.deinit(gpa);
    }
    for (segs[0..depth]) |s| {
        var ignored: Fault = undefined;
        // A Value Path's steps were checked as texts and integers; a step
        // a Path can't hold is kept as the integer it is.
        try out.append(gpa, segment(gpa, @constCast(s), &ignored) catch |e| switch (e) {
            error.OutOfMemory => return error.OutOfMemory,
            error.Fault => blk: {
                if (ignored == .out_of_range) ignored.out_of_range.value.release();
                break :blk s.retain();
            },
        });
    }
    return model.path(gpa, out.items) catch error.OutOfMemory;
}

/// A position step's index, or null past every i64.
fn position(s: *const Value) ?i64 {
    return s.data.number.integer(i64) catch null;
}

/// The 1-based slot a position names in a list of `n`, or null.
fn slot(i: ?i64, n: usize) ?usize {
    const k = i orelse return null;
    const len: i64 = @intCast(n);
    const r = if (k < 0) len + k + 1 else k;
    if (r < 1 or r > len) return null;
    return @intCast(r);
}

/// The Fuel of reading one step, as `get-key` or `chunk-get` of an item.
fn readFuel(s: *const Value, n: usize) u64 {
    if (s.data == .text) return 3;
    const scanned: u64 = slot(position(s), n) orelse n;
    return 3 + ceilDiv(scanned, 8);
}

pub const Read = union(enum) { value: *Value, missing, fault: Fault };

/// Reads through `segs` from `x`. Lenient, as `x at p`: a missing step or
/// Nothing gives Nothing. Strict, as a Path Pattern: those, and a step of
/// the wrong kind, are `missing`. Adds each step's Fuel to `fuel`.
pub fn get(x: *Value, segs: []const *Value, strict: bool, fuel: *u64) Read {
    var cur = x;
    for (segs, 0..) |s, depth| {
        if (cur.data == .nothing and !strict) return .{ .value = cur.retain() };
        if (s.data == .text) {
            if (cur.data != .map) return if (strict) .missing else .{ .fault = .{ .step = .{ .expected = "map", .value = cur, .depth = depth } } };
            fuel.* += 3;
            cur = cur.get(s.data.text) orelse return .missing;
        } else {
            if (cur.data != .list) return if (strict) .missing else .{ .fault = .{ .step = .{ .expected = "list", .value = cur, .depth = depth } } };
            const items = cur.data.list;
            fuel.* += readFuel(s, items.len);
            const k = slot(position(s), items.len) orelse return .missing;
            cur = items[k - 1];
        }
    }
    return .{ .value = cur.retain() };
}

/// One level of a write: the value at it and the step that leads below.
const Level = struct { whole: *Value, step: *const Value };

/// `x` with `v` at `segs`, as `withPath` builds it. Missing parents are
/// never made. Returns an owned value, or null with `fault` set.
pub fn set(a: Allocator, gpa: Allocator, x: *Value, segs: []const *Value, v: *Value, charge: *Charge, fault: *Fault) Error!?*Value {
    if (segs.len == 0) return v.retain();
    var levels: std.ArrayList(Level) = .empty;
    defer levels.deinit(a);
    var cur = x;
    for (segs, 0..) |s, depth| {
        if (s.data == .text) {
            if (cur.data != .map) {
                fault.* = .{ .step = .{ .expected = "map", .value = cur, .depth = depth } };
                return null;
            }
        } else if (cur.data != .list) {
            fault.* = .{ .step = .{ .expected = "list", .value = cur, .depth = depth } };
            return null;
        }
        try levels.append(a, .{ .whole = cur, .step = s });
        // Each level is read, the leaf's included, as the Container write
        // reads its level, then written once the level below is.
        if (depth + 1 == segs.len) {
            charge.fuel += if (s.data == .text) 3 else readFuel(s, cur.data.list.len);
            break;
        }
        if (s.data == .text) {
            charge.fuel += 3;
            cur = cur.get(s.data.text) orelse try sharedNothing(a);
        } else {
            const items = cur.data.list;
            charge.fuel += readFuel(s, items.len);
            cur = if (slot(position(s), items.len)) |k| items[k - 1] else try sharedNothing(a);
        }
    }
    return writeBack(a, gpa, levels.items, v.retain(), charge, fault);
}

/// A Nothing for a missing step, freed with the operation's scratch.
fn sharedNothing(a: Allocator) Error!*Value {
    return model.scalar(a, .nothing) catch error.OutOfMemory;
}

/// Writes `part` into each level from the leaf back to the root, charging
/// each write as `set-key` or `chunk-set` of an item. Consumes `part`.
fn writeBack(a: Allocator, gpa: Allocator, levels: []const Level, part: *Value, charge: *Charge, fault: *Fault) Error!?*Value {
    var v = part;
    errdefer v.release();
    var i = levels.len;
    while (i > 0) {
        i -= 1;
        const l = levels[i];
        const below = v;
        if (l.step.data == .text) {
            // mapSet takes the root's reference and retains the part.
            var root = l.whole.retain();
            model.mapSet(&root, l.step.data.text, below) catch {
                root.release();
                return error.OutOfMemory;
            };
            charge.fuel += 4 + ceilDiv(root.data.map.len, 16);
            charge.alloc += 8 + model.logicalSize(below);
            v = root;
        } else {
            var effect: chunks.Effect = .{};
            const r = chunks.set(a, gpa, l.whole, .item, l.step, below, ",", &effect) catch |e| switch (e) {
                error.OutOfMemory => return error.OutOfMemory,
                error.Raised => {
                    switch (effect.raise.?) {
                        .out_of_range => |o| fault.* = .{ .out_of_range = .{ .field = o.field, .value = o.value } },
                        .wrong_kind => |w| fault.* = .{ .operand = .{ .expected = w, .value = l.whole } },
                    }
                    below.release();
                    return null;
                },
            };
            charge.fuel += 4 + ceilDiv(r.data.list.len, 8);
            charge.alloc += model.logicalSize(below);
            v = r;
        }
        below.release();
    }
    return v;
}

/// `x` without the key or item at `segs`, as `withoutPath` builds it: a
/// step that reaches Nothing leaves `x` as it was. Returns an owned value,
/// or null with `fault` set.
pub fn delete(a: Allocator, gpa: Allocator, x: *Value, segs: []const *Value, charge: *Charge, fault: *Fault) Error!?*Value {
    if (segs.len == 0) {
        fault.* = .empty_delete;
        return null;
    }
    var levels: std.ArrayList(Level) = .empty;
    defer levels.deinit(a);
    var cur = x;
    for (segs, 0..) |s, depth| {
        if (cur.data == .nothing) return x.retain();
        if (s.data == .text) {
            if (cur.data != .map) {
                fault.* = .{ .step = .{ .expected = "map", .value = cur, .depth = depth } };
                return null;
            }
        } else if (cur.data != .list) {
            fault.* = .{ .step = .{ .expected = "list", .value = cur, .depth = depth } };
            return null;
        }
        const child: ?*Value = if (s.data == .text) cur.get(s.data.text) else if (slot(position(s), cur.data.list.len)) |k| cur.data.list[k - 1] else null;
        if (depth + 1 == segs.len) {
            if (child == null or child.?.data == .nothing) return x.retain();
            // The leaf is deleted as `delete-key` or `chunk-delete` charges.
            const removed: *Value = if (s.data == .text) blk: {
                const r = model.mapDelete(gpa, cur, s.data.text) catch return error.OutOfMemory;
                charge.fuel += 4 + ceilDiv(r.data.map.len, 16);
                charge.alloc += 8;
                break :blk r;
            } else blk: {
                var effect: chunks.Effect = .{};
                const r = chunks.delete(a, gpa, cur, .item, s, ",", &effect) catch |e| switch (e) {
                    error.OutOfMemory => return error.OutOfMemory,
                    error.Raised => unreachable,
                };
                charge.fuel += 4 + ceilDiv(r.data.list.len, 8);
                break :blk r;
            };
            return writeBack(a, gpa, levels.items, removed, charge, fault);
        }
        charge.fuel += if (s.data == .text) 3 else readFuel(s, cur.data.list.len);
        try levels.append(a, .{ .whole = cur, .step = s });
        cur = child orelse return x.retain();
    }
    unreachable;
}

test "reads, writes and deletes follow lookup, withPath and withoutPath" {
    const gpa = std.testing.allocator;
    var arena: std.heap.ArenaAllocator = .init(gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const one = try model.scalar(gpa, .{ .number = model.Decimal.fromInt(1) });
    defer one.release();
    const two = try model.scalar(gpa, .{ .number = model.Decimal.fromInt(2) });
    defer two.release();
    const list = try model.list(gpa, &.{ one, two });
    defer list.release();
    const m = try model.map(gpa, &.{.{ .key = "a", .value = list }});
    defer m.release();
    const key = try model.text(gpa, "a");
    defer key.release();
    const neg = try model.scalar(gpa, .{ .number = model.Decimal.fromInt(-1) });
    defer neg.release();
    var fuel: u64 = 0;
    const r = get(m, &.{ key, neg }, false, &fuel);
    try std.testing.expect(try r.value.equal(two));
    r.value.release();
    try std.testing.expectEqual(@as(u64, 3 + 4), fuel);
    var charge: Charge = .{};
    var fault: Fault = undefined;
    const written = (try set(a, gpa, m, &.{ key, one }, two, &charge, &fault)).?;
    defer written.release();
    try std.testing.expect(try written.data.map.at(0).value.data.list[0].equal(two));
    const deleted = (try delete(a, gpa, m, &.{ key, one }, &charge, &fault)).?;
    defer deleted.release();
    try std.testing.expectEqual(@as(usize, 1), deleted.data.map.at(0).value.data.list.len);
    try std.testing.expect(try m.data.map.at(0).value.equal(list));
}
