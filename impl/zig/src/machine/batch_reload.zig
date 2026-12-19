//! Detached code and Group-owned attempts for Batch Reload. The worker
//! serializes decisions. Concurrent completions use the input lock.
const std = @import("std");
const machine = @import("machine.zig");
const display = @import("../display.zig");
const Group = machine.Group;
const Script = machine.Script;
const eql = std.mem.eql;

pub const Candidate = struct { name: []const u8, source: []const u8 };
const review = @import("reload_review.zig");
pub const Review = review.Review;
const Change = review.Replacement;

pub const Plan = struct {
    arena: std.heap.ArenaAllocator,
    candidates: []const Candidate,
    identities: std.StringHashMapUnmanaged(review.Identity) = .empty,
    warnings: std.StringHashMapUnmanaged(usize) = .empty,
    consumed: bool = false,

    fn freeze(g: *Group, candidates: []const Candidate, evidence: *Review) !*Plan {
        var arena = std.heap.ArenaAllocator.init(g.gpa);
        errdefer arena.deinit();
        const a = arena.allocator();
        const plan = try a.create(Plan);
        const copy = try a.alloc(Candidate, candidates.len);
        plan.* = .{ .arena = undefined, .candidates = copy };
        for (candidates, copy) |c, *frozen| {
            frozen.* = .{ .name = try a.dupe(u8, c.name), .source = try a.dupe(u8, c.source) };
            try plan.identities.put(a, frozen.name, evidence.identities.get(c.name).?);
        }
        for (evidence.findings.items) |f| {
            const entry = try plan.warnings.getOrPut(a, try f.key(a));
            if (!entry.found_existing) entry.value_ptr.* = 0;
            entry.value_ptr.* += 1;
        }
        try g.reload_attempts.plans.put(g.gpa, plan, {});
        plan.arena = arena;
        return plan;
    }

    fn matches(plan: *const Plan, current: *Review) !bool {
        if (current.refused) return false;
        var scratch = std.heap.ArenaAllocator.init(current.arena.child_allocator);
        defer scratch.deinit();
        const a = scratch.allocator();
        var counts: std.StringHashMapUnmanaged(usize) = .empty;
        for (current.findings.items) |finding| {
            const key = try finding.key(a);
            const limit = plan.warnings.get(key) orelse return false;
            const entry = try counts.getOrPut(a, key);
            if (!entry.found_existing) entry.value_ptr.* = 0;
            entry.value_ptr.* += 1;
            if (entry.value_ptr.* > limit) return false;
        }
        return true;
    }

    fn destroy(plan: *Plan) void {
        var arena = plan.arena;
        arena.deinit();
    }
};

pub const Preflight = struct { evidence: Review, plan: ?*Plan };

pub const Stage = struct {
    group: *Group,
    // Initialisation must not populate the live Group's Function table,
    // replace diagnostic hints, or advance its generation counter.
    compiler: Group,
    evidence: Review,
    plan: ?*Plan = null,
    changes: std.ArrayList(Change) = .empty,
    reports: machine.report.Reports,
    // Each existing suspended Call can transfer one answer without
    // allocating its id. Input storage is separate from publication.
    call_ids: std.StringHashMapUnmanaged(void) = .empty,
    trace: std.Io.Writer.Allocating,
    prefix: std.Io.Writer.Allocating,
    destination: ?*std.Io.Writer.Allocating = null,
    // A transport carrying Trace in its final frame stages the initial
    // prefix and publication at preparation, then each late input here.
    transport: ?struct {
        context: *anyopaque,
        skipRefusals: ?*const fn (*anyopaque) void = null,
        append: *const fn (*anyopaque, []const u8, usize) std.mem.Allocator.Error!void,
    } = null,
    refusal_bytes: usize = 0,
    prefix_closed: bool = false,
    withdrawal_bytes: usize = 0,
    state: enum { built, reserved, releasing, installed } = .built,
    script_index: usize = 0,
    grant_index: usize = 0,

    pub fn deinit(self: *Stage) void {
        const a = self.group.gpa;
        for (self.changes.items) |change| {
            a.free(change.grants);
            self.compiler.dropFresh(change.fresh);
        }
        self.changes.deinit(a);
        var keys = self.call_ids.keyIterator();
        while (keys.next()) |key| a.free(key.*);
        self.call_ids.deinit(a);
        self.compiler.deinit();
        self.evidence.deinit();
        self.reports.deinit();
        self.prefix.deinit();
        self.trace.deinit();
        self.* = undefined;
    }

    /// Build in load order under the worker's input admission lock.
    pub fn build(g: *Group, candidates: []const Candidate, plan: ?*Plan) !Stage {
        try g.checkCodeChange();
        var stage: Stage = .{ .group = g, .compiler = .init(g.gpa, null), .evidence = .init(g.gpa), .plan = plan, .reports = .init(g.gpa), .trace = .init(g.gpa), .prefix = .init(g.gpa) };
        errdefer stage.deinit();
        stage.compiler.generations = g.generations;
        try stage.compiler.libraries.appendSlice(g.gpa, g.heldLibraries());
        var first: std.StringHashMapUnmanaged(struct { index: usize, duplicate: bool }) = .empty;
        defer first.deinit(g.gpa);
        for (candidates, 0..) |c, i| {
            const entry = try first.getOrPut(g.gpa, c.name);
            if (entry.found_existing) entry.value_ptr.duplicate = true else entry.value_ptr.* = .{ .index = i, .duplicate = false };
        }
        for (g.scripts.items) |s| {
            const entry = first.get(s.name) orelse continue;
            if (entry.duplicate) try stage.evidence.add(.{ .script = s.name, .kind = .duplicate });
            try stage.add(s, candidates[entry.index].source);
        }
        for (candidates, 0..) |c, i| {
            const entry = first.get(c.name).?;
            if (i != entry.index or g.script(c.name) != null) continue;
            try stage.evidence.add(.{ .script = c.name, .kind = .unknown });
            if (entry.duplicate) try stage.evidence.add(.{ .script = c.name, .kind = .duplicate });
        }
        try review.inspectRetained(g, &stage.evidence, stage.changes.items);
        return stage;
    }

    fn add(self: *Stage, s: *Script, source: []const u8) !void {
        const compiler = &self.compiler;
        const fresh = try compiler.newCode(s);
        var owned = true;
        defer if (owned) compiler.dropFresh(fresh);
        const a = fresh.code.allocator();
        fresh.source = try a.dupe(u8, source);
        var parsed = try compiler.parseCode(a, fresh.source);
        defer parsed.deinit();
        fresh.imports = parsed.imports;
        fresh.identity = machine.codeIdentity(s.name, fresh.source, .script, fresh.imports);
        try self.evidence.identity(s, fresh.identity, if (self.plan) |plan| plan.identities.get(s.name) else null);
        if (eql(u8, &fresh.identity, &s.identity)) {
            compiler.generations -= 1;
            return;
        }
        var diagnostics: std.ArrayList(machine.Diagnostic) = .empty;
        defer diagnostics.deinit(compiler.gpa);
        compiler.load_diagnostics = &diagnostics;
        defer compiler.load_diagnostics = null;
        if (try compiler.buildCode(s, fresh, &parsed, &.{}, false)) {
            try compiler.carryOver(s, fresh);
            if (compiler.carriedState(s, fresh, true) > s.limits.persistent_state) {
                try self.evidence.add(.{ .script = s.name, .kind = .@"state too large" });
            } else {
                try self.evidence.change(s, fresh);
                try self.changes.append(compiler.gpa, .{ .live = s, .fresh = fresh });
                owned = false;
            }
        } else {
            std.debug.assert(diagnostics.items.len != 0);
            for (diagnostics.items) |d| try self.evidence.add(.{ .script = s.name, .kind = .load, .diagnostic = d });
        }
        try self.evidence.live(s);
    }

    /// Reserve the Core's installation resources. The caller must discard
    /// the stage on failure and exclude other code changes until resolution.
    pub fn reserve(self: *Stage) !void {
        std.debug.assert(self.state == .built and !self.evidence.refused);
        const g = self.group;
        for (self.changes.items) |*change| {
            change.grants = try Group.grantOrder(g.gpa, change.live);
            try self.reports.add(.{ .stop = .{ .script = try self.reports.text(change.live.name), .reason = "reload" } });
        }
        if (g.trace != null and self.changes.items.len != 0) self.formatTrace() catch return error.OutOfMemory;
        for (g.waits.all()) |pending| if (pending.call) |call| {
            const id = try g.gpa.dupe(u8, call.id);
            errdefer g.gpa.free(id);
            try self.call_ids.putNoClobber(g.gpa, id, {});
        };
        // A caller can also withdraw each outstanding Request or Decision.
        // Count all queued and running work as an upper bound.
        var slots: usize = self.call_ids.count();
        for (g.inputs.items) |input| switch (input) {
            .deliver, .broadcast => slots += 1,
            else => {},
        };
        for (g.scripts.items) |s| slots += s.live.items.len + s.work.items.len;
        slots += g.open_broadcasts.count();
        if (self.trace.written().len != 0) {
            // Like Pump, put standalone charge refusals before queued
            // inputs. Keep the originals live for reads and abort.
            for (g.refused_charges.items) |row| try self.record(.{ .charge_refusal = row });
            self.refusal_bytes = self.prefix.written().len;
            for (g.inputs.items[g.traced_inputs..]) |input| try self.record(input);
            // Each withdrawal is a single line containing a u64 id.
            self.withdrawal_bytes = std.math.mul(usize, slots - self.call_ids.count(), 64) catch return error.OutOfMemory;
            try self.prefix.ensureUnusedCapacity(self.withdrawal_bytes);
        }
        try g.inputs.ensureUnusedCapacity(g.gpa, slots);
        if (g.restored) |*restored| try restored.settled.ensureTotalCapacity(g.gpa, restored.pending.items.len);
        try g.functions.ensureUnusedCapacity(g.gpa, self.compiler.functions.items.len);
        self.state = .reserved;
    }

    /// input_lock serializes prefix updates with publication. No prefix
    /// is exposed on abort. Input Values can require temporary allocations
    /// for display, so encode them at admission, never during publication.
    pub fn record(self: *Stage, input: machine.Input) std.mem.Allocator.Error!void {
        if (self.prefix_closed or self.trace.written().len == 0 or self.group.sealedCancellation(input)) return;
        const start = self.prefix.written().len;
        errdefer self.prefix.shrinkRetainingCapacity(start);
        self.group.writeInputTo(&self.prefix.writer, input) catch return error.OutOfMemory;
        if (self.state == .built) return;
        // An arbitrary answer must not spend storage promised to later
        // withdrawals. Refuse it before ownership transfers if needed.
        const spare = switch (input) {
            .cancel_delivery, .cancel_broadcast => self.withdrawal_bytes -| 64,
            else => self.withdrawal_bytes,
        };
        try self.prefix.ensureUnusedCapacity(spare);
        if (self.destination) |dest| try dest.ensureUnusedCapacity(self.prefix.written().len + self.trace.written().len + spare);
        if (self.transport) |t| try t.append(t.context, self.prefix.written()[start..], spare);
        self.withdrawal_bytes = spare;
    }

    fn formatTrace(self: *Stage) !void {
        const out = &self.trace.writer;
        try out.writeAll("> batch-reload scripts=[");
        for (self.changes.items, 0..) |change, i| {
            if (i != 0) try out.writeAll(", ");
            try out.writeByte('[');
            try display.writeSource(out, change.live.name);
            try out.writeAll(", ");
            try display.writeSource(out, change.fresh.source);
            try out.print(", \"{x}\"]", .{change.fresh.identity});
        }
        try out.writeAll("]\n");
        for (self.changes.items) |change| try out.print("stopped {s} reason=\"reload\"\n", .{change.live.name});
    }

    /// False means the transport owes a release acknowledgement. Advance
    /// before calling the hook so a resumed exchange never repeats it.
    pub fn publish(self: *Stage) bool {
        const g = self.group;
        std.debug.assert(self.state == .reserved or self.state == .releasing);
        if (g.releasePaused()) return false;
        self.state = .releasing;
        g.reworking = true;
        defer g.reworking = false;
        while (self.script_index < self.changes.items.len) : (self.script_index += 1) {
            const change = self.changes.items[self.script_index];
            while (self.grant_index < change.grants.len) {
                const grant = change.grants[self.grant_index];
                self.grant_index += 1;
                g.releaseGrant(change.live, grant, .reload);
                if (g.releasePaused()) return false;
            }
            self.grant_index = 0;
        }
        g.functions.appendSliceAssumeCapacity(self.compiler.functions.items);
        self.compiler.functions.clearRetainingCapacity();
        g.generations = self.compiler.generations;
        for (self.changes.items) |change| g.installCode(change.live, change.fresh);
        self.state = .installed;
        if (self.trace.written().len != 0) {
            g.input_lock.lock();
            defer g.input_lock.unlock();
            self.prefix_closed = true;
            g.traced_inputs = g.inputs.items.len;
            // An intervening worker read can already have flushed these.
            // New charge requests are barred under the same input lock.
            const skip = if (g.refused_charges.items.len == 0) self.refusal_bytes else 0;
            for (g.refused_charges.items) |row| g.gpa.free(row.call);
            g.refused_charges.clearRetainingCapacity();
            if (self.transport) |transport| {
                if (skip != 0) if (transport.skipRefusals) |remove| remove(transport.context);
            } else {
                g.trace.?.writeAll(self.prefix.written()[skip..]) catch {};
                g.trace.?.writeAll(self.trace.written()) catch {};
            }
        }
        return true;
    }
};

pub const Outcome = union(enum) {
    prepared: *Stage,
    published: machine.report.Reports,
    aborted,
    retired,

    fn clear(self: *Outcome, a: std.mem.Allocator) void {
        switch (self.*) {
            .prepared => |stage| {
                stage.deinit();
                a.destroy(stage);
            },
            .published => |*reports| reports.deinit(),
            .aborted, .retired => {},
        }
        self.* = .retired;
    }
};

/// Worker-owned. The keys outlive released results so delayed decisions
/// cannot address a different attempt. Query borrows until the next mutation.
pub const Attempts = struct {
    plans: std.AutoHashMapUnmanaged(*Plan, void) = .empty,
    entries: std.StringHashMapUnmanaged(Outcome) = .empty,
    busy: std.atomic.Value(bool) = .init(false),
    // Protected by input_lock. Do not expose the worker-owned map to
    // concurrent answer submissions.
    active: ?*Stage = null,

    // Borrow until the Trace prefix accepts the answer. A failed
    // submission leaves the same reserved storage available for retry.
    pub fn reservedCallId(self: *Attempts, id: []const u8) ?[]const u8 {
        const stage = self.active orelse return null;
        return stage.call_ids.getKey(id);
    }

    pub fn claimCallId(self: *Attempts, id: []const u8) void {
        const removed = self.active.?.call_ids.remove(id);
        std.debug.assert(removed);
    }

    pub fn deinit(self: *Attempts, a: std.mem.Allocator) void {
        var it = self.entries.iterator();
        while (it.next()) |entry| {
            a.free(entry.key_ptr.*);
            entry.value_ptr.clear(a);
        }
        self.entries.deinit(a);
        var plans = self.plans.keyIterator();
        while (plans.next()) |p| p.*.destroy();
        self.plans.deinit(a);
    }

    pub fn query(self: *Attempts, id: []const u8) !*const Outcome {
        const result = self.entries.getPtr(id) orelse return error.UnknownAttempt;
        if (result.* == .retired) return error.UnknownAttempt;
        return result;
    }

    pub fn preflight(g: *Group, candidates: []const Candidate) !Preflight {
        try g.checkCodeChange();
        g.input_lock.lock();
        defer g.input_lock.unlock();
        var stage = try Stage.build(g, candidates, null);
        defer stage.deinit();
        const plan = if (stage.evidence.refused) null else try Plan.freeze(g, candidates, &stage.evidence);
        return .{ .plan = plan, .evidence = stage.evidence.take() };
    }

    pub fn discardPlan(g: *Group, plan: *Plan) !void {
        try g.checkWorker();
        const self = &g.reload_attempts;
        if (self.active) |stage| if (stage.plan == plan) return error.ReloadBusy;
        if (!self.plans.remove(plan)) return error.InvalidValue;
        plan.destroy();
    }

    /// A stale review owns its evidence and never claims the id. On
    /// success the prepared attempt owns both the evidence and staging.
    pub fn prepare(g: *Group, id: []const u8, plan: *Plan) !?Review {
        return prepareWith(g, id, plan, {});
    }

    /// Adapters reserve their own reply and release resources before the
    /// id is claimed. The final map insertion cannot allocate.
    pub fn prepareWith(g: *Group, id: []const u8, plan: *Plan, adapter: anytype) !?Review {
        try g.checkCodeChange();
        const self = &g.reload_attempts;
        if (id.len == 0 or self.entries.contains(id) or !self.plans.contains(plan) or plan.consumed) return error.InvalidValue;
        const a = g.gpa;

        const stage = try a.create(Stage);
        var claimed = false;
        defer if (!claimed) a.destroy(stage);
        try self.entries.ensureUnusedCapacity(a, 1);
        g.input_lock.lock();
        defer g.input_lock.unlock();
        stage.* = try Stage.build(g, plan.candidates, plan);
        defer if (!claimed) stage.deinit();
        if (!try plan.matches(&stage.evidence)) {
            plan.consumed = true;
            return stage.evidence.take();
        }
        const key = try a.dupe(u8, id);
        errdefer a.free(key);
        try stage.reserve();
        if (@TypeOf(adapter) != void) try adapter.reserve(stage, key);
        self.entries.putAssumeCapacity(key, .{ .prepared = stage });
        self.active = stage;
        self.busy.store(true, .release);
        claimed = true;
        return null;
    }

    pub const Decision = enum { publish, abort };

    pub fn resolve(g: *Group, id: []const u8, decision: Decision) !bool {
        try g.checkWorker();
        const self = &g.reload_attempts;
        const outcome = self.entries.getPtr(id) orelse return error.UnknownAttempt;
        switch (outcome.*) {
            .retired => return error.UnknownAttempt,
            .aborted => return if (decision == .abort) true else error.ConflictingDecision,
            .published => return if (decision == .publish) true else error.ConflictingDecision,
            .prepared => |stage| {
                if (decision == .abort and stage.state == .releasing) return error.ConflictingDecision;
                if (decision == .publish and !stage.publish()) return false;
                if (decision == .publish) stage.plan.?.consumed = true;
                outcome.* = if (decision == .abort) .aborted else .{ .published = stage.reports.take() };
                g.input_lock.lock();
                self.active = null;
                self.busy.store(false, .release);
                g.input_lock.unlock();
                stage.deinit();
                g.gpa.destroy(stage);
                return true;
            },
        }
    }

    pub fn release(g: *Group, id: []const u8) !void {
        try g.checkWorker();
        const outcome = g.reload_attempts.entries.getPtr(id) orelse return error.UnknownAttempt;
        switch (outcome.*) {
            .prepared => return error.ReloadBusy,
            .retired => return error.UnknownAttempt,
            .published, .aborted => outcome.clear(g.gpa),
        }
    }
};
