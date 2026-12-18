//! Detached code and Group-owned attempts for Batch Reload. The worker
//! serializes decisions. Concurrent completions use the input lock.
const std = @import("std");
const machine = @import("machine.zig");
const display = @import("../display.zig");
const Group = machine.Group;
const Script = machine.Script;
const eql = std.mem.eql;

pub const Candidate = struct { name: []const u8, source: []const u8 };
const Change = struct {
    live: *Script,
    fresh: *Script,
    grants: []const *const machine.ScriptGrant = &.{},
};

pub const Stage = struct {
    group: *Group,
    // Initialisation must not populate the live Group's Function table,
    // replace diagnostic hints, or advance its generation counter.
    compiler: Group,
    changes: std.ArrayList(Change) = .empty,
    reports: machine.report.Reports,
    // Each existing suspended Call can transfer one answer without
    // allocating its id. Input storage is separate from publication.
    call_ids: std.StringHashMapUnmanaged(void) = .empty,
    trace: std.Io.Writer.Allocating,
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
        self.reports.deinit();
        self.trace.deinit();
        self.* = undefined;
    }

    /// Build in load order under the worker's input admission lock.
    pub fn build(g: *Group, candidates: []const Candidate) !Stage {
        try g.checkCodeChange();
        var stage: Stage = .{ .group = g, .compiler = .init(g.gpa, null), .reports = .init(g.gpa), .trace = .init(g.gpa) };
        errdefer stage.deinit();
        stage.compiler.generations = g.generations;
        try stage.compiler.libraries.appendSlice(g.gpa, g.heldLibraries());
        for (candidates, 0..) |c, i| {
            if (g.script(c.name) == null) return error.UnknownScript;
            for (candidates[0..i]) |prior| if (eql(u8, prior.name, c.name)) return error.DuplicateScript;
        }
        for (g.scripts.items) |s| {
            for (candidates) |c| if (eql(u8, s.name, c.name)) {
                try stage.add(s, c.source);
                break;
            };
        }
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
        if (eql(u8, &fresh.identity, &s.identity)) {
            compiler.generations -= 1;
            return;
        }
        if (s.stopped != null) return error.StoppedScript;
        if (s.live.items.len != 0) return error.LiveRun;
        for (self.group.inputs.items) |input| if (input == .deliver and invokes(input.deliver.delivery, s)) return error.PendingInvocation;
        for (self.group.scripts.items) |owner| {
            for (owner.work.items) |w| if (w == .message and invokes(w.message, s)) return error.PendingInvocation;
            for (owner.live.items) |r| if (invokes(r.delivery, s)) return error.PendingInvocation;
        }
        if (!try compiler.buildCode(s, fresh, &parsed, &.{}, false)) return error.LoadRefused;
        try compiler.carryOver(s, fresh);
        if (compiler.carriedState(s, fresh, true) > s.limits.persistent_state) return error.StateTooLarge;
        try self.changes.append(compiler.gpa, .{ .live = s, .fresh = fresh });
        owned = false;
    }

    fn invokes(d: machine.Delivery, s: *const Script) bool {
        const f = d.function orelse return false;
        return eql(u8, f.data.function.home, s.name);
    }

    /// Reserve the Core's installation resources. The caller must discard
    /// the stage on failure and exclude other code changes until resolution.
    pub fn reserve(self: *Stage) !void {
        std.debug.assert(self.state == .built);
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
        try g.inputs.ensureUnusedCapacity(g.gpa, slots);
        if (g.restored) |*restored| try restored.settled.ensureTotalCapacity(g.gpa, restored.pending.items.len);
        try g.functions.ensureUnusedCapacity(g.gpa, self.compiler.functions.items.len);
        self.state = .reserved;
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
            g.traceAdmissions();
            g.trace.?.writeAll(self.trace.written()) catch {};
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
    entries: std.StringHashMapUnmanaged(Outcome) = .empty,
    busy: std.atomic.Value(bool) = .init(false),
    // Protected by input_lock. Do not expose the worker-owned map to
    // concurrent answer submissions.
    active: ?*Stage = null,

    pub fn takeCallId(self: *Attempts, a: std.mem.Allocator, id: []const u8) ![]const u8 {
        if (self.active) |stage| {
            if (stage.call_ids.fetchRemove(id)) |owned| return owned.key;
        }
        return a.dupe(u8, id);
    }

    pub fn deinit(self: *Attempts, a: std.mem.Allocator) void {
        var it = self.entries.iterator();
        while (it.next()) |entry| {
            a.free(entry.key_ptr.*);
            entry.value_ptr.clear(a);
        }
        self.entries.deinit(a);
    }

    pub fn query(self: *Attempts, id: []const u8) !*const Outcome {
        const result = self.entries.getPtr(id) orelse return error.UnknownAttempt;
        if (result.* == .retired) return error.UnknownAttempt;
        return result;
    }

    /// The caller supplies reviewed candidates. Claim the id only after
    /// staging and all associated bookkeeping have succeeded.
    pub fn prepare(g: *Group, id: []const u8, candidates: []const Candidate) !void {
        try g.checkCodeChange();
        const self = &g.reload_attempts;
        if (id.len == 0 or self.entries.contains(id)) return error.InvalidValue;
        const a = g.gpa;
        const key = try a.dupe(u8, id);
        errdefer a.free(key);
        const stage = try a.create(Stage);
        errdefer a.destroy(stage);
        try self.entries.ensureUnusedCapacity(a, 1);
        g.input_lock.lock();
        defer g.input_lock.unlock();
        stage.* = try Stage.build(g, candidates);
        errdefer stage.deinit();
        try stage.reserve();
        self.entries.putAssumeCapacity(key, .{ .prepared = stage });
        self.active = stage;
        self.busy.store(true, .release);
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
