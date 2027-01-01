//! Paths (chapter 3, chapter 4 and ADR 0184): checking segments, reading
//! through a Path as `lookup` does, and writing and deleting through one as
//! `withPath` and `withoutPath` do. Each step's Fuel and allocation is the
//! matching key or item read or write's (chapter 8, `path-get`, `path-set`).
const std = @import("std");
const Allocator = std.mem.Allocator;
const model = @import("../value.zig");
const chunks = @import("chunks.zig");
const costs = @import("costs.zig");
const Value = model.Value;

pub const Error = error{OutOfMemory};

/// What a Path operation raises. Borrowed values stay alive while the
/// operation's inputs do; `depth` counts the steps that reached `value`.
pub const Fault = union(enum) {
    /// `wrong kind` at a step, with `path` the steps before it. `owned`
    /// when `value` is a Nothing made for a missing step, which the raiser
    /// releases.
    step: struct { expected: []const u8, value: *const Value, depth: usize, owned: bool = false },
    /// `wrong kind` for the Path operand or a segment, with no `path`.
    operand: struct { expected: []const u8, value: *const Value },
    /// `out of range`, owning its value.
    out_of_range: struct { field: []const u8, value: *Value },
    /// `withoutPath` of the empty Path.
    empty_delete,
};

/// A step's charges, summed over the steps an operation takes.
pub const Charge = struct { fuel: u64 = 0, alloc: u64 = 0 };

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

/// The longest prefix of the first `depth` steps that is a Path, for an
/// error's `path` field (chapter 3): it stops before the first step a Path
/// can't hold, such as a Value Path's `0` or a position past the limit.
pub fn prefix(gpa: Allocator, segs: []const *Value, depth: usize) Error!*Value {
    var out: std.ArrayList(*Value) = .empty;
    defer {
        for (out.items) |x| x.release();
        out.deinit(gpa);
    }
    for (segs[0..depth]) |s| {
        var refused: Fault = undefined;
        try out.append(gpa, segment(gpa, @constCast(s), &refused) catch |e| switch (e) {
            error.OutOfMemory => return error.OutOfMemory,
            error.Fault => {
                if (refused == .out_of_range) refused.out_of_range.value.release();
                break;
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
    if (s.data == .text) return costs.charge("get-key", &.{}).fuel;
    const scanned: u64 = slot(position(s), n) orelse n;
    return costs.charge("chunk-get", &.{ .scanned = scanned }).fuel;
}

/// Adds a level's write, as `set-key` or `chunk-set` of an item charges
/// it, with `part` the new part (null for a delete) and `whole` the result.
fn addWrite(charge: *Charge, key_step: bool, part: ?*Value, whole: *Value) void {
    const c = costs.charge(if (key_step) "set-key" else "chunk-set", &.{ .input = part, .result = whole });
    charge.fuel += c.fuel;
    charge.alloc += c.alloc;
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
            fuel.* += readFuel(s, 0);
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
    // A missing step reaches Nothing, which the next step refuses.
    var cur: ?*Value = x;
    for (segs, 0..) |s, depth| {
        const expected = if (s.data == .text) "map" else "list";
        const here = cur orelse {
            const missing = model.scalar(gpa, .nothing) catch return error.OutOfMemory;
            fault.* = .{ .step = .{ .expected = expected, .value = missing, .depth = depth, .owned = true } };
            return null;
        };
        const fits = if (s.data == .text) here.data == .map else here.data == .list;
        if (!fits) {
            fault.* = .{ .step = .{ .expected = expected, .value = here, .depth = depth } };
            return null;
        }
        try levels.append(a, .{ .whole = here, .step = s });
        // Each level above the leaf is read, as the Container write reads
        // it; the leaf is only written (chapter 8, `path-set`).
        if (depth + 1 == segs.len) break;
        if (s.data == .text) {
            charge.fuel += readFuel(s, 0);
            cur = here.get(s.data.text);
        } else {
            const items = here.data.list;
            charge.fuel += readFuel(s, items.len);
            cur = if (slot(position(s), items.len)) |k| items[k - 1] else null;
        }
    }
    return writeBack(a, gpa, levels.items, v.retain(), charge, fault);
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
            addWrite(charge, true, below, root);
            v = root;
        } else {
            var effect: chunks.Effect = .{};
            const r = chunks.set(a, gpa, l.whole, .item, l.step, below, ",", &effect) catch |e| switch (e) {
                error.OutOfMemory => return error.OutOfMemory,
                error.Raised => {
                    switch (effect.raise.?) {
                        .out_of_range => |o| fault.* = .{ .out_of_range = .{ .field = o.field, .value = o.value } },
                        .wrong_kind => |w| {
                            // `wrong_kind.value` is borrowed; ensure we never forward `below` right before releasing it.
                            std.debug.assert(w.value != below);
                            fault.* = .{ .operand = .{ .expected = w.expected, .value = w.value } };
                        },
                        .overflow => unreachable,
                    }
                    below.release();
                    return null;
                },
            };
            addWrite(charge, false, below, r);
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
                addWrite(charge, true, null, r);
                break :blk r;
            } else blk: {
                var effect: chunks.Effect = .{};
                const r = chunks.delete(a, gpa, cur, .item, s, ",", &effect) catch |e| switch (e) {
                    error.OutOfMemory => return error.OutOfMemory,
                    error.Raised => unreachable,
                };
                addWrite(charge, false, null, r);
                break :blk r;
            };
            return writeBack(a, gpa, levels.items, removed, charge, fault);
        }
        charge.fuel += readFuel(s, if (s.data == .text) 0 else cur.data.list.len);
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

test "a missing step's Nothing outlives the scratch, and error paths stop at a step a Path can't hold" {
    const gpa = std.testing.allocator;
    const name = try model.text(gpa, "x");
    defer name.release();
    const product = try model.map(gpa, &.{.{ .key = "name", .value = name }});
    defer product.release();
    const missing = try model.text(gpa, "missing");
    defer missing.release();
    const flag = try model.text(gpa, "flag");
    defer flag.release();
    const yes = try model.scalar(gpa, .{ .bool = true });
    defer yes.release();
    var fault: Fault = undefined;
    var charge: Charge = .{};
    {
        var arena: std.heap.ArenaAllocator = .init(gpa);
        defer arena.deinit();
        try std.testing.expectEqual(@as(?*Value, null), try set(arena.allocator(), gpa, product, &.{ missing, flag }, yes, &charge, &fault));
    }
    // The scratch is gone; the fault's Nothing is still the raiser's.
    try std.testing.expect(fault.step.owned and fault.step.value.data == .nothing);
    @constCast(fault.step.value).release();

    const xs = try model.text(gpa, "xs");
    defer xs.release();
    const zero = try model.scalar(gpa, .{ .number = model.Decimal.fromInt(0) });
    defer zero.release();
    const at = try prefix(gpa, &.{ xs, zero, flag }, 2);
    defer at.release();
    try std.testing.expectEqual(@as(usize, 1), at.data.path.len);
}
