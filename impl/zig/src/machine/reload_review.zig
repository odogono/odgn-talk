//! Detached evidence for Batch Reload. No borrowed source, queue or frame
//! storage survives a review. Only identities and warning keys enter a plan.
const std = @import("std");
const m = @import("machine.zig");
const lower = @import("../lower/lower.zig");
const parser = @import("../syntax/parser.zig");
const ast = @import("../syntax/ast.zig");
const sorting = @import("../sort.zig");
const Allocator = std.mem.Allocator;
const Text = []const u8;
const Value = @import("../value.zig").Value;
const eql = std.mem.eql;

pub const Identity = struct { loaded: [32]u8, candidate: [32]u8 };
pub const Change = struct {
    script: Text,
    previous: Text,
    identity: Text,
    extensions: []const Text,
    carried: []const Text,
    added: []const Text,
    removed: []const Text,
};
pub const Kind = enum { duplicate, unknown, stopped, @"state too large", load, @"live run", identity, invocation, @"removed declaration", @"removed variable", @"removed extension", function, message };
const Declaration = enum { constant, function, handler, variable };
const Range = struct { unit: usize, start: usize, end: usize, line: usize, col: usize };
const Live = struct {
    id: Text,
    script: Text,
    status: enum { preempted, ready, parked, suspended },
    target: ?struct { kind: Text, id: Text } = null,
};
const Clause = struct { arity: usize, deciding: bool, policy: ?lower.Policy };
const Handlers = struct {
    clauses: []const Clause,
    fallback: []const Clause,

    fn read(a: Allocator, s: *const m.Script, name: Text) !Handlers {
        var clauses: std.ArrayList(Clause) = .empty;
        var fallback: std.ArrayList(Clause) = .empty;
        for (0..s.extensions.items.len + 1) |i| {
            const unit = s.unitIn(if (i == 0) null else s.extensions.items[i - 1]);
            for (unit.bodies) |b| {
                const c: Clause = .{ .arity = b.params.len, .deciding = b.deciding, .policy = if (b.policy == .none) null else b.policy };
                if (b.kind == .handler and eql(u8, name, b.name)) try clauses.append(a, c);
                if (b.kind == .fallback) try fallback.append(a, c);
            }
        }
        return .{ .clauses = clauses.items, .fallback = fallback.items };
    }
};
pub const Finding = struct {
    script: Text,
    kind: Kind,
    severity: enum { refusal, warning } = .refusal,
    diagnostic: ?m.Diagnostic = null,
    run: ?Live = null,
    range: ?Range = null,
    declaration: ?Declaration = null,
    name: ?Text = null,
    location: ?Text = null,
    position: ?usize = null,
    identity: ?Text = null,
    previous: ?Text = null,
    current: ?Text = null,
    candidate: ?Text = null,
    queue: ?enum { input, mailbox } = null,
    id: ?Text = null,
    destination: ?Text = null,
    arity: ?usize = null,
    before: ?Handlers = null,
    after: ?Handlers = null,
    uncertain: ?bool = null,

    /// An unambiguous key, including clause metadata and stable message
    /// identity. Moving a message to its mailbox requires no new review.
    pub fn key(f: Finding, a: Allocator) !Text {
        var stable = f;
        stable.range = null;
        stable.queue = null;
        return std.json.Stringify.valueAlloc(a, stable, .{ .emit_null_optional_fields = false });
    }
};

fn contains(names: []const Text, name: Text) bool {
    for (names) |n| if (eql(u8, name, n)) return true;
    return false;
}

fn hex(a: Allocator, identity: [32]u8) !Text {
    return std.fmt.allocPrint(a, "{x}", .{identity});
}

const Binding = struct { kind: Declaration, name: Text, token: ast.Tok };
fn binding(a: Allocator, tree: *const ast.Tree, d: ast.Declaration) !?Binding {
    return switch (d.data) {
        .use => null,
        .handler => |h| .{ .kind = .handler, .name = try m.handlerSelector(a, tree, h), .token = h.name },
        inline .constant, .shape, .function, .script_variable => |x, tag| .{
            .kind = switch (tag) {
                .function => .function,
                .script_variable => .variable,
                else => .constant,
            },
            .name = tree.text(x.name),
            .token = x.name,
        },
    };
}

pub const Review = struct {
    arena: std.heap.ArenaAllocator,
    changes: std.ArrayList(Change) = .empty,
    findings: std.ArrayList(Finding) = .empty,
    identities: std.StringHashMapUnmanaged(Identity) = .empty,
    refused: bool = false,

    pub fn init(a: Allocator) Review {
        return .{ .arena = .init(a) };
    }
    pub fn deinit(r: *Review) void {
        r.arena.deinit();
        r.* = undefined;
    }
    pub fn take(r: *Review) Review {
        const taken = r.*;
        r.* = .init(taken.arena.child_allocator);
        return taken;
    }
    pub fn add(r: *Review, f: Finding) !void {
        const a = r.arena.allocator();
        var owned = f;
        owned.script = try a.dupe(u8, f.script);
        try r.findings.append(a, owned);
        if (f.severity == .refusal) r.refused = true;
    }

    pub fn identity(r: *Review, s: *m.Script, candidate: [32]u8, prior: ?Identity) !void {
        const a = r.arena.allocator();
        try r.identities.put(a, try a.dupe(u8, s.name), .{ .loaded = s.identity, .candidate = candidate });
        if (prior) |p| if (!eql(u8, &p.loaded, &s.identity) or !eql(u8, &p.candidate, &candidate)) {
            try r.add(.{ .script = s.name, .kind = .identity, .previous = try hex(a, p.loaded), .current = try hex(a, s.identity), .candidate = try hex(a, candidate) });
        };
    }

    pub fn live(r: *Review, s: *m.Script) !void {
        if (s.stopped != null) try r.add(.{ .script = s.name, .kind = .stopped });
        const a = r.arena.allocator();
        const runs = try a.dupe(*m.Run, s.live.items);
        defer a.free(runs);
        sorting.stable(*m.Run, runs, {}, struct {
            fn less(_: void, x: *m.Run, y: *m.Run) bool {
                return m.runNumber(x.id) < m.runNumber(y.id);
            }
        }.less);
        for (runs) |run| {
            const target = m.Group.targetOf(s, run.delivery);
            try r.add(.{ .script = s.name, .kind = .@"live run", .run = .{
                .script = try a.dupe(u8, s.name),
                .id = try a.dupe(u8, run.id),
                .status = if (m.run_lifecycle.continuing(run)) .preempted else if (run.resume_with != null) .ready else if (run.state == .parked) .parked else .suspended,
                .target = if (target) |o| .{ .kind = try a.dupe(u8, o.kind.name), .id = try a.dupe(u8, o.id) } else null,
            } });
        }
    }

    pub fn change(r: *Review, s: *m.Script, fresh: *m.Script) !void {
        const a = r.arena.allocator();
        var carried: std.ArrayList(Text) = .empty;
        var added: std.ArrayList(Text) = .empty;
        var removed: std.ArrayList(Text) = .empty;
        for (fresh.variableNames()) |n| {
            const set = if (contains(s.variableNames(), n)) &carried else &added;
            try set.append(a, try a.dupe(u8, n));
        }
        for (s.variableNames()) |n| if (!contains(fresh.variableNames(), n)) {
            try removed.append(a, try a.dupe(u8, n));
        };
        try r.declarations(s, fresh);
        const extensions = try a.alloc(Text, s.extensions.items.len);
        for (s.extensions.items, extensions, 1..) |ext, *id, i| {
            id.* = try hex(a, ext.identity);
            try r.add(.{ .script = s.name, .kind = .@"removed extension", .severity = .warning, .position = i, .identity = id.* });
        }
        try r.changes.append(a, .{
            .script = try a.dupe(u8, s.name),
            .previous = try hex(a, s.identity),
            .identity = try hex(a, fresh.identity),
            .extensions = extensions,
            .carried = carried.items,
            .added = added.items,
            .removed = removed.items,
        });
    }

    // Only the syntax tree retains exact declaration ranges. Reparse
    // without lowering or running initialisers a second time.
    fn declarations(r: *Review, s: *m.Script, fresh: *m.Script) !void {
        var scratch = std.heap.ArenaAllocator.init(r.arena.child_allocator);
        defer scratch.deinit();
        const a = scratch.allocator();
        const next = (try parser.parse(a, fresh.source)).tree;
        var names: std.ArrayList(Binding) = .empty;
        for (next.declarations) |d| if (try binding(a, &next, d)) |b| try names.append(a, b);
        for (0..s.extensions.items.len + 1) |i| {
            const src = if (i == 0) s.source else s.extensions.items[i - 1].source;
            const tree = (try parser.parse(a, src)).tree;
            var lines = try tree.lineIndex(a);
            for (tree.declarations) |d| {
                const b = try binding(a, &tree, d) orelse continue;
                for (names.items) |n| {
                    if (b.kind == n.kind and eql(u8, b.name, n.name)) break;
                } else {
                    const token = tree.token(b.token);
                    const p = lines.position(token.start);
                    const variable = b.kind == .variable;
                    try r.add(.{
                        .script = s.name,
                        .severity = .warning,
                        .kind = if (variable) .@"removed variable" else .@"removed declaration",
                        .name = try r.arena.allocator().dupe(u8, b.name),
                        .declaration = if (variable) null else b.kind,
                        .range = .{ .unit = i, .start = token.start, .end = token.end, .line = p.line, .col = p.column },
                    });
                }
            }
        }
    }
};

pub const Replacement = struct {
    live: *m.Script,
    fresh: *m.Script,
    grants: []const *const m.ScriptGrant = &.{},
};

/// Read only the live Group. Never ask the scheduler which Guard matches
/// or which Scripts will receive an undrained Broadcast.
pub fn inspectRetained(g: *m.Group, review: *Review, replacements: []const Replacement) !void {
    var scratch = std.heap.ArenaAllocator.init(g.gpa);
    defer scratch.deinit();
    const a = scratch.allocator();
    var clean: std.AutoHashMapUnmanaged(*Value, void) = .empty;
    var scan = Scan{ .clean = &clean, .a = a, .g = g, .review = review, .replacements = replacements };
    var order: std.StringHashMapUnmanaged(usize) = .empty;
    for (g.scripts.items, 0..) |s, i| {
        try order.put(a, s.name, i);
        const next = for (replacements) |x| {
            if (x.live == s) break x.fresh;
        } else s;
        for (s.variableNames(), s.variables) |name, v| {
            if (!contains(next.variableNames(), name)) continue;
            const place = try std.json.Stringify.valueAlloc(a, .{ s.name, name }, .{});
            try scan.value(v, try scan.path("variable {s}", .{place}));
        }
        for (s.work.items) |w| if (w == .message) try scan.delivery(w.message, s.name, true, null);
    }
    for (g.inputs.items) |input| switch (input) {
        .deliver => |x| try scan.delivery(x.delivery, x.script, false, null),
        .broadcast => |b| {
            const id = try scan.path("b{d}", .{b.id});
            try scan.message(b.message, b.args.len, id, null, null, false);
            try scan.values(b.args, try scan.path("broadcast {s}", .{id}));
        },
        .settle => |x| try scan.resumeWith(x.with, x.id),
        .settlement => |x| if (x.with) |v| try scan.resumeWith(v, x.id),
        else => {},
    };
    var runs = g.liveRuns();
    while (runs.next()) |run| try scan.runValues(run);
    for (g.waits.calls.items) |call| try scan.values(call.args, try scan.path("call {s}", .{call.id}));
    sorting.stable(Finding, review.findings.items, &order, struct {
        fn less(map: *std.StringHashMapUnmanaged(usize), x: Finding, y: Finding) bool {
            return (map.get(x.script) orelse map.count()) < (map.get(y.script) orelse map.count());
        }
    }.less);
}

const Scan = struct {
    a: Allocator,
    g: *m.Group,
    review: *Review,
    replacements: []const Replacement,
    // Only cache subtrees that contributed no warnings. Shared functions
    // must still be reported at every retained location.
    clean: *std.AutoHashMapUnmanaged(*Value, void),

    fn changed(self: Scan, name: Text) bool {
        const ids = self.review.identities.get(name) orelse return false;
        return !eql(u8, &ids.loaded, &ids.candidate);
    }
    fn path(self: Scan, comptime fmt: Text, args: anytype) !Text {
        return std.fmt.allocPrint(self.a, fmt, args);
    }
    fn values(self: Scan, vs: []const *Value, root: Text) !void {
        for (vs, 0..) |v, i| try self.value(v, try self.path("{s}.{d}", .{ root, i }));
    }

    // A Value may be shared by several paths. Walk each occurrence, with
    // explicit frames so Script-controlled nesting never recurses in Zig.
    fn value(self: Scan, v: *Value, root: Text) !void {
        const Node = struct { v: *Value, at: usize, next: usize = 0, before: usize = 0 };
        const a = self.g.gpa;
        var stack: std.ArrayList(Node) = .empty;
        defer stack.deinit(a);
        var location: std.ArrayList(u8) = .empty;
        defer location.deinit(a);
        if (v.data != .list and v.data != .map and v.data != .function) return;
        try location.appendSlice(a, root);
        try stack.append(a, .{ .v = v, .at = root.len });
        while (stack.items.len != 0) {
            const n = &stack.items[stack.items.len - 1];
            location.shrinkRetainingCapacity(n.at);
            const i = n.next;
            n.next += 1;
            if (i == 0) {
                if (self.clean.contains(n.v)) {
                    _ = stack.pop();
                    continue;
                }
                n.before = self.review.findings.items.len;
            }
            if (i == 0 and n.v.data == .function) {
                if (self.g.codeOfValue(n.v)) |code| if (self.changed(code.home)) {
                    if (self.g.script(code.home)) |home| if (code.generation == home.generation) {
                        try self.review.add(.{ .script = code.home, .kind = .function, .severity = .warning, .location = try self.review.arena.allocator().dupe(u8, location.items) });
                    };
                };
            }
            const data = if (n.v.data == .function) n.v.data.function.captures.data else n.v.data;
            const child: ?*Value = switch (data) {
                .list => |items| if (i < items.len) blk: {
                    try location.print(a, "[{d}]", .{i + 1});
                    break :blk items[i];
                } else null,
                .map => |map| if (i < map.len) blk: {
                    const p = map.at(i);
                    const key = try std.json.Stringify.valueAlloc(a, p.key, .{});
                    defer a.free(key);
                    try location.print(a, "[{s}]", .{key});
                    break :blk p.value;
                } else null,
                else => null,
            };
            if (child) |item| {
                try stack.append(a, .{ .v = item, .at = location.items.len });
            } else {
                if (n.before == self.review.findings.items.len and (data == .map or data == .list))
                    try self.clean.put(self.a, n.v, {});
                _ = stack.pop();
            }
        }
    }

    fn message(self: Scan, name: Text, arity: usize, id: ?Text, to: ?Text, target: ?*m.objects.Object, mailbox: bool) !void {
        const a = self.review.arena.allocator();
        for (self.replacements) |x| {
            if (to) |dest| if (!eql(u8, dest, x.live.name)) {
                var node = target;
                while (node) |o| : (node = o.parent) {
                    if (o.owner_of) |owner| if (eql(u8, owner, x.live.name)) break;
                } else continue;
            };
            const before = try Handlers.read(a, x.live, name);
            const after = try Handlers.read(a, x.fresh, name);
            if (to == null and before.clauses.len == 0 and after.clauses.len == 0) continue;
            try self.review.add(.{
                .script = x.live.name,
                .kind = .message,
                .severity = .warning,
                .name = try a.dupe(u8, name),
                .id = if (id) |text| try a.dupe(u8, text) else null,
                .destination = if (target) |o| try @import("../display.zig").string(a, o.value) else try a.dupe(u8, to orelse "broadcast"),
                .queue = if (mailbox) .mailbox else .input,
                .arity = arity,
                .before = before,
                .after = after,
                .uncertain = true,
            });
        }
    }

    fn delivery(self: Scan, d: m.Delivery, to: Text, mailbox: bool, run: ?Text) !void {
        const id = if (d.id != 0) try self.path("d{d}", .{d.id}) else d.from;
        const place = if (run) |r| r else try self.path("message {s}", .{try std.json.Stringify.valueAlloc(self.a, .{ id, d.message }, .{})});
        if (d.function) |f| {
            const home = f.data.function.home;
            if (self.changed(home)) try self.review.add(.{ .script = home, .kind = .invocation, .location = try self.review.arena.allocator().dupe(u8, place) });
            try self.value(f, try self.path("{s}.function", .{place}));
        } else if (run == null) try self.message(d.message, d.args.len, id, to, d.at orelse d.target, mailbox);
        try self.values(d.args, try self.path("{s}.args", .{place}));
        if (d.during) |v| try self.value(v, try self.path("{s}.during", .{place}));
    }

    fn resumeWith(self: Scan, x: m.Resume, id: Text) !void {
        const v = switch (x) {
            .answer => |ans| ans.value,
            .failed => |failure| failure.data,
            .reply => |item| item,
            .event => |e| e.message,
            .send_failed => |e| e.err,
            else => null,
        };
        if (v) |item| try self.value(item, try self.path("{s} {s}", .{ @tagName(x), id }));
    }

    fn slots(self: Scan, stack: []const m.Slot, root: Text) !void {
        for (stack, 0..) |slot, i| {
            const v = switch (slot) {
                .value => |v| v,
                .iterator => |it| it.subject,
                .stepped_iterator => |it| it.subject,
                .replacement => |x| x.matches,
                .reader, .deadline => null,
            };
            if (v) |item| try self.value(item, try self.path("{s}.stack.{d}", .{ root, i }));
        }
    }
    fn frames(self: Scan, fs: []const m.Frame, root: Text) !void {
        for (fs, 0..) |frame, i| {
            const path_ = try self.path("{s}.frames.{d}", .{ root, i });
            try self.values(frame.locals, try self.path("{s}.locals", .{path_}));
            try self.slots(frame.stack.items, path_);
        }
    }
    fn runValues(self: Scan, run: *m.Run) !void {
        const root = try self.path("run {s}", .{run.id});
        try self.delivery(run.delivery, run.script.name, false, root);
        try self.frames(run.frames.items, root);
        if (run.segment_base) |base| try self.values(base, try self.path("{s}.base", .{root}));
        if (run.resume_with) |x| try self.resumeWith(x, root);
        if (run.join) |join| for (join.members.items, 0..) |member, i| {
            if (member.with) |x| try self.resumeWith(x, try self.path("{s}.join.{d}", .{ root, i }));
        };
        for (run.controls.items, 0..) |control, i| {
            const place = try self.path("{s}.controls.{d}", .{ root, i });
            switch (control) {
                .dispatch => |d| {
                    try self.value(d.err, try self.path("{s}.error", .{place}));
                    try self.frames(d.held, place);
                    try self.slots(d.owner_stack.items, place);
                },
                .cleanup => |c| {
                    try self.value(c.err, try self.path("{s}.error", .{place}));
                    try self.frames(c.held.items, place);
                    switch (c.then) {
                        .accept => |x| try self.slots(x.stack.items, place),
                        .transfer => |x| try self.values(x.args, try self.path("{s}.transfer", .{place})),
                        else => {},
                    }
                },
            }
        }
    }
};
