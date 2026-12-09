//! Error unwinding, cleanup scheduling, Recovery Offer lookup/transfer,
//! and limit-fault helpers for `machine.zig`.
const std = @import("std");
const Allocator = std.mem.Allocator;
const model = @import("../value.zig");
const display = @import("../display.zig");
const lower = @import("../lower/lower.zig");
const costs = @import("costs.zig");

pub fn bind(comptime machine: type) type {
    return struct {
        const Value = model.Value;
        const Group = machine.Group;
        const Run = machine.Run;
        const Frame = machine.Frame;
        const Slot = machine.Slot;
        const Control = machine.Control;
        const Dispatch = machine.Dispatch;
        const Unwinding = machine.Unwinding;
        const Cleanup = machine.Cleanup;
        const Accept = machine.Accept;
        const Transfer = machine.Transfer;
        const Then = machine.Then;
        const Limit = machine.Limit;
        const Search = machine.Search;
        const Fault = machine.Fault;
        const Outcome = Group.Outcome;
        const Step = Group.Step;
        const unitOf = machine.unitOf;
        const unitName = machine.unitName;
        const topName = machine.topName;
        const fuelLeft = machine.fuelLeft;
        const retainSlot = machine.retainSlot;
        const validName = machine.validName;
        const finallyPrefix = machine.finallyPrefix;
        const prefixSize = machine.prefixSize;
        const frameSize = machine.frameSize;
        const stackSize = machine.stackSize;
        const withDuring = machine.withDuring;
        const releaseAll = machine.releaseAll;
        const boolean = machine.boolean;

        // ------------------------------------------------------------ unwinding

        pub fn covers(e: lower.Unwind, pc: u32) bool {
            return e.first <= pc and pc <= e.last;
        }

        /// The guard region of the top frame covering `pc`.
        pub fn guardEntry(g: *Group, run: *Run, pc: u32) ?lower.Unwind {
            _ = g;
            for (unitOf(run, &run.frames.items[run.frames.items.len - 1]).unwind) |e| if (e.kind == .guard and covers(e, pc)) return e;
            return null;
        }

        /// The pc a frame is at: the raising instruction for the top frame, the
        /// call it waits on for a caller.
        pub fn framePc(run: *Run, index: usize, raised: u32) u32 {
            if (index == run.frames.items.len - 1) return raised;
            return run.frames.items[index].pc - 1;
        }

        /// Cuts a frame's operand stack to `depth` slots.
        pub fn cutStack(g: *Group, run: *Run, index: usize, depth: u32) !void {
            const f = &run.frames.items[index];
            while (f.stack.items.len > depth) f.stack.pop().?.release(g.gpa);
        }

        /// Whether entry `ei` of frame `index`'s unit is one a search or a
        /// cleanup may use: in the frame's own body, inside `limit` at its
        /// frame, and not one `skip` has already done.
        pub fn usable(run: *Run, index: usize, e: lower.Unwind, ei: usize, limit: ?Limit, skip: ?Limit) bool {
            const unit = unitOf(run, &run.frames.items[index]);
            const body = unit.bodies[run.frames.items[index].body];
            if (e.first < body.first or e.last > body.last) return false;
            if (limit) |l| if (index == l.frame and ei >= l.entry) return false;
            if (skip) |s| if (index == s.frame and ei < s.entry) return false;
            return true;
        }

        /// The innermost control bounding an error raised now: a dispatch's
        /// policy, or the `finally` block a cleanup is running.
        pub fn limitOf(run: *Run) ?Limit {
            const c = if (run.controls.items.len > 0) &run.controls.items[run.controls.items.len - 1] else return null;
            return switch (c.*) {
                .dispatch => |d| .{ .frame = d.owner, .entry = d.search.entry - 1 },
                .cleanup => |u| if (u.next > 0 and !u.cleanups.items[u.next - 1].leave)
                    .{ .frame = u.cleanups.items[u.next - 1].frame, .entry = u.cleanups.items[u.next - 1].entry }
                else
                    null,
            };
        }

        /// Takes a raised error: a guard region skips its clause; otherwise a
        /// two-phase catch search runs each catch's tests before anything is
        /// discarded, then the exited `finally` blocks run, innermost first.
        /// An error inside a Recovery policy or a `finally` block a cleanup is
        /// running searches only inside it first. Returns the Run's end, if the
        /// error ends it.
        pub fn unwind(g: *Group, run: *Run, err: *Value, pc: u32, ins: lower.Instruction, charged: bool) !?Outcome {
            const top = run.frames.items.len - 1;
            if (guardEntry(g, run, pc)) |entry| {
                defer err.release();
                if (g.trace) |w| {
                    w.print("guard-skip {s} at={s}:{d} pos={d}:{d} code=", .{ run.id, topName(run), pc, ins.position.line, ins.position.column }) catch {};
                    display.writeTrace(w, err.get("code").?) catch {};
                    w.writeAll("\n") catch {};
                }
                try cutStack(g, run, top, entry.depth);
                run.frames.items[top].pc = entry.target;
                return null;
            }
            g.writeRaise(run, err, pc, ins);
            return search(g, run, err, .{ .frame = top, .entry = 0, .raised = pc, .limit = limitOf(run), .position = top + 1 }, charged);
        }

        /// Charges `unwind` for frames a search leaves, as part of the charge of
        /// the instruction driving it, which faults if the Run can't cover it.
        pub fn chargeUnwind(g: *Group, run: *Run, fuel: u64) ?Outcome {
            if (run.base == 0 and fuel > fuelLeft(run)) {
                const d = g.driving;
                return limitFault(g, run, .fuel, d.unit, d.pc, d.ins);
            }
            run.fuel += fuel;
            return null;
        }

        /// Searches for a catch from `s`'s frame and entry outward, within its
        /// limit. A covering catch starts its dispatch, and the run loop runs
        /// its tests. Takes `err`.
        pub fn search(g: *Group, run: *Run, err: *Value, s: Search, charged: bool) Allocator.Error!?Outcome {
            var position = s.position;
            const lowest = if (s.limit) |l| l.frame else 0;
            var index = s.frame + 1;
            while (index > lowest) {
                index -= 1;
                const unit = unitOf(run, &run.frames.items[index]);
                const fpc = framePc(run, index, s.raised);
                for (unit.unwind, 0..) |e, ei| {
                    if (e.kind != .@"catch" or !covers(e, fpc)) continue;
                    if (index == s.frame and ei < s.entry) continue;
                    if (!usable(run, index, e, ei, s.limit, null)) continue;
                    // Each search step charges the frames it leaves.
                    if (charged) if (chargeUnwind(g, run, 4 * (position -| (index + 1)))) |end| {
                        err.release();
                        return end;
                    };
                    position = index + 1;
                    try beginDispatch(g, run, err, index, e, .{ .frame = index, .entry = ei + 1, .raised = s.raised, .limit = s.limit, .position = position, .skip = s.skip });
                    return null;
                }
            }
            if (s.limit == null) {
                // Nothing catches it, so it leaves any Join; a caught error
                // abandons one in `catchLeavesJoin`. A limited search goes on
                // in a later one, or ends a cancelled Run, whose Join is
                // already dropped.
                g.abandonJoin(run);
                if (charged) if (chargeUnwind(g, run, 4 * position)) |end| {
                    err.release();
                    return end;
                };
                var cleanups: std.ArrayList(Cleanup) = .empty;
                errdefer cleanups.deinit(g.gpa);
                try collect(g, run, &cleanups, 0, null, s.skip, s.raised);
                try startCleanup(g, run, err, cleanups, .end);
                // The failing frame's continuation keeps the failed
                // instruction's operands.
                if (g.failing_operands > 0) {
                    const u = &run.controls.items[run.controls.items.len - 1].cleanup;
                    const top = run.frames.items.len - 1;
                    u.failed = stackSize(run.frames.items[top].stack.items) + g.failing_operands;
                    u.failed_frame = top;
                    g.failing_operands = 0;
                }
                return nextCleanup(g, run, charged);
            }
            // It escapes the control that bounds it.
            const bound = &run.controls.items[run.controls.items.len - 1];
            switch (bound.*) {
                .dispatch => return abortRecovery(g, run, err, s.raised, position, s.skip, charged),
                .cleanup => |*u| {
                    // An error ending a cancelled Run's cleanup keeps its
                    // writes; the rest of the cleanup doesn't run.
                    if (u.then == .cancel) {
                        if (run.cleanup_code == null) run.cleanup_code = err.get("code").?.retain();
                        if (g.trace) |w| {
                            w.print("cleanup-failed {s} code=", .{run.id}) catch {};
                            display.writeTrace(w, err.get("code").?) catch {};
                            w.writeAll("\n") catch {};
                        }
                        err.release();
                        return g.cleanupFailed(run);
                    }
                    const at = u.cleanups.items[u.next - 1];
                    // An aborted policy's own `finally` blocks run in its
                    // activation, which this search leaves as a frame.
                    if (charged and u.then == .search and !u.left) if (chargeUnwind(g, run, 4)) |end| {
                        err.release();
                        return end;
                    };
                    const replaced = try withDuring(g.gpa, err, u.err);
                    err.release();
                    var popped = run.controls.pop().?;
                    disposeControl(g, &popped);
                    return search(g, run, replaced, .{ .frame = at.frame, .entry = at.entry, .raised = s.raised, .limit = limitOf(run), .position = position }, charged);
                },
            }
        }

        /// Starts a catch's tests in a dispatch activation of frame `owner`: its
        /// own operand stack, the owner's iterator prefix and the error, over
        /// the owner's locals. The failed frames above it are held aside, and
        /// stay retained, until the dispatch ends.
        pub fn beginDispatch(g: *Group, run: *Run, err: *Value, owner: usize, entry: lower.Unwind, s: Search) !void {
            errdefer err.release();
            const held = try g.gpa.dupe(Frame, run.frames.items[owner + 1 ..]);
            errdefer g.gpa.free(held);
            try run.controls.ensureUnusedCapacity(g.gpa, 1);
            var activation: std.ArrayList(Slot) = .empty;
            errdefer {
                for (activation.items) |slot| slot.release(g.gpa);
                activation.deinit(g.gpa);
            }
            const f = &run.frames.items[owner];
            for (f.stack.items[0..@min(entry.depth, f.stack.items.len)]) |slot| try activation.append(g.gpa, retainSlot(slot));
            try activation.append(g.gpa, .{ .value = err.retain() });
            run.frames.shrinkRetainingCapacity(owner + 1);
            run.controls.appendAssumeCapacity(.{ .dispatch = .{ .err = err, .owner = owner, .place = framePcHeld(run, owner, held, s.raised), .held = held, .owner_stack = f.stack, .owner_pc = f.pc, .search = s } });
            f.stack = activation;
            f.pc = entry.target;
        }

        /// An owner's place, with the frames above it held aside.
        pub fn framePcHeld(run: *Run, owner: usize, held: []const Frame, raised: u32) u32 {
            if (held.len == 0) return raised;
            return run.frames.items[owner].pc - 1;
        }

        /// Ends the top dispatch: the owner gets its own stack and place back,
        /// and the held frames return. Returns it, the caller owning its error.
        pub fn endDispatch(g: *Group, run: *Run) Dispatch {
            const d = run.controls.pop().?.dispatch;
            const f = &run.frames.items[d.owner];
            for (f.stack.items) |slot| slot.release(g.gpa);
            f.stack.deinit(g.gpa);
            f.stack = d.owner_stack;
            f.pc = d.owner_pc;
            // The frames were held from this list, so there is room.
            run.frames.appendSliceAssumeCapacity(d.held);
            g.gpa.free(d.held);
            return d;
        }

        /// `catch-next`: the search goes on outward from the next entry.
        pub fn catchNext(g: *Group, run: *Run, charged: bool) !?Outcome {
            const d = endDispatch(g, run);
            return search(g, run, d.err, d.search, charged);
        }

        /// `catch-accept`: the exited `finally` blocks run, innermost first,
        /// then the owner goes on at the binding moves with the activation's
        /// stack.
        pub fn catchAccept(g: *Group, run: *Run, charged: bool) !?Outcome {
            const d = &run.controls.items[run.controls.items.len - 1].dispatch;
            const f = &run.frames.items[d.owner];
            const accept: Accept = .{ .frame = d.owner, .pc = f.pc, .stack = f.stack };
            // The activation's stack goes with the acceptance.
            f.stack = .empty;
            const ended = endDispatch(g, run);
            if (catchLeavesJoin(run, ended)) g.abandonJoin(run);
            var cleanups: std.ArrayList(Cleanup) = .empty;
            errdefer cleanups.deinit(g.gpa);
            try collect(g, run, &cleanups, ended.owner, ended.search.entry - 1, ended.search.skip, ended.search.raised);
            try startCleanup(g, run, ended.err, cleanups, .{ .accept = accept });
            return nextCleanup(g, run, charged);
        }

        /// Whether an accepted catch is outside the Join's body, so the error
        /// left it and abandons its members. A catch inside the body keeps
        /// them; rejected catches leave the Join intact while the search goes
        /// on. An uncaught error abandons them in `search`.
        pub fn catchLeavesJoin(run: *Run, ended: Dispatch) bool {
            const join = run.join orelse return false;
            if (ended.owner != join.frame) return ended.owner < join.frame;
            const entry = unitOf(run, &run.frames.items[ended.owner]).unwind[ended.search.entry - 1];
            return entry.first <= join.start;
        }

        /// An error escaping a Recovery policy: its original error becomes the
        /// new one's `during`, the policy's exited `finally` blocks and then
        /// the failure's run, and the search goes on outward from the catching
        /// `try`, past its other catches.
        pub fn abortRecovery(g: *Group, run: *Run, err: *Value, raised: u32, position: usize, skip: ?Limit, charged: bool) Allocator.Error!?Outcome {
            const d = &run.controls.items[run.controls.items.len - 1].dispatch;
            const replaced = try withDuring(g.gpa, err, d.err);
            err.release();
            errdefer replaced.release();
            var cleanups: std.ArrayList(Cleanup) = .empty;
            errdefer cleanups.deinit(g.gpa);
            try collect(g, run, &cleanups, d.owner, d.search.entry - 1, skip, raised);
            try cleanups.append(g.gpa, .{ .leave = true });
            // The search goes on from where the policy failed, which is outside
            // the catching `try`'s own offers.
            var then = d.search;
            then.position = position;
            then.raised = if (run.frames.items.len - 1 == d.owner) raised else run.frames.items[d.owner].pc - 1;
            try startCleanup(g, run, replaced, cleanups, .{ .search = then });
            return nextCleanup(g, run, charged);
        }

        /// Appends the `finally` entries covering each frame's place from the
        /// top down to `low`, innermost first: in `low`, only those before
        /// `before`, and none `skip` has run.
        pub fn collect(g: *Group, run: *Run, list: *std.ArrayList(Cleanup), low: usize, before: ?usize, skip: ?Limit, raised: u32) !void {
            var index = run.frames.items.len;
            const limit: ?Limit = if (before) |b| .{ .frame = low, .entry = b } else null;
            while (index > low) {
                index -= 1;
                const unit = unitOf(run, &run.frames.items[index]);
                const fpc = framePc(run, index, raised);
                for (unit.unwind, 0..) |e, ei| {
                    if (e.kind != .finally or !covers(e, fpc)) continue;
                    if (!usable(run, index, e, ei, limit, skip)) continue;
                    try list.append(g.gpa, .{ .frame = index, .target = e.target, .depth = e.depth, .entry = ei });
                }
            }
        }

        /// Pushes a cleanup: its `finally` blocks run for `err`, then `then`.
        /// Takes `err` and `cleanups`.
        pub fn startCleanup(g: *Group, run: *Run, err: *Value, cleanups: std.ArrayList(Cleanup), then: Then) !void {
            run.controls.append(g.gpa, .{ .cleanup = .{ .err = err, .cleanups = cleanups, .then = then } }) catch |e| {
                var c: Control = .{ .cleanup = .{ .err = err, .cleanups = cleanups, .then = then } };
                disposeControl(g, &c);
                return e;
            };
        }

        /// Runs the next scheduled `finally` block, or what follows the last.
        pub fn nextCleanup(g: *Group, run: *Run, charged: bool) Allocator.Error!?Outcome {
            while (true) {
                if (run.controls.items.len == 0) return null;
                const u = &run.controls.items[run.controls.items.len - 1].cleanup;
                if (u.next < u.cleanups.items.len) {
                    const c = u.cleanups.items[u.next];
                    u.next += 1;
                    if (c.leave) {
                        try leaveDispatch(g, run);
                        continue;
                    }
                    // Entering cleanup doesn't replace the failed continuation's
                    // operands; a cancellation keeps only the prefix.
                    if (u.then != .cancel and u.failed_frame != c.frame) {
                        // A held frame keeps what its own cleanup cut.
                        var carried: u64 = 0;
                        if (u.failed_frame) |k| if (k > c.frame and k < run.frames.items.len) {
                            carried = u.failed -| stackSize(run.frames.items[k].stack.items);
                        };
                        u.failed = carried + stackSize(run.frames.items[c.frame].stack.items);
                        u.failed_frame = c.frame;
                    }
                    // The failed frames above stay retained until the cleanup
                    // ends; a cancellation's are gone.
                    if (u.then == .cancel) {
                        while (run.frames.items.len > c.frame + 1) g.popFrame(run);
                    } else if (run.frames.items.len > c.frame + 1) {
                        try u.held.insertSlice(g.gpa, 0, run.frames.items[c.frame + 1 ..]);
                        run.frames.shrinkRetainingCapacity(c.frame + 1);
                    }
                    try cutStack(g, run, c.frame, c.depth);
                    run.frames.items[c.frame].pc = c.target;
                    return null;
                }
                var done = run.controls.pop().?.cleanup;
                done.cleanups.deinit(g.gpa);
                releaseHeld(g, &done);
                switch (done.then) {
                    .accept => |acc| {
                        done.err.release();
                        while (run.frames.items.len > acc.frame + 1) g.popFrame(run);
                        const f = &run.frames.items[acc.frame];
                        for (f.stack.items) |slot| slot.release(g.gpa);
                        f.stack.deinit(g.gpa);
                        f.stack = acc.stack;
                        f.pc = acc.pc;
                        return null;
                    },
                    .end => {
                        while (run.frames.items.len > 0) g.popFrame(run);
                        return .{ .errored = done.err };
                    },
                    .cancel => {
                        done.err.release();
                        while (run.frames.items.len > 0) g.popFrame(run);
                        return .cancelled;
                    },
                    .transfer => |t| {
                        done.err.release();
                        defer releaseAll(t.args, g.gpa);
                        try enterOffer(g, run, t);
                        return null;
                    },
                    .search => |s| {
                        // The frames above the catching one are gone; it goes on
                        // from its own place.
                        while (run.frames.items.len > s.frame + 1) g.popFrame(run);
                        return search(g, run, done.err, .{ .frame = s.frame, .entry = s.entry, .raised = s.raised, .limit = s.limit, .position = s.position, .skip = .{ .frame = s.frame, .entry = s.entry } }, charged);
                    },
                }
            }
        }

        /// Ends the dispatch under the running cleanup once its policy's own
        /// `finally` blocks have run, and schedules the failure's: down to the
        /// offering frame for a transfer, or to the catching one for an abort.
        pub fn leaveDispatch(g: *Group, run: *Run) !void {
            const u_index = run.controls.items.len - 1;
            const d_index = u_index - 1;
            // Moved to the top, so the dispatch can end as the top control.
            std.mem.swap(Control, &run.controls.items[u_index], &run.controls.items[d_index]);
            const raised = run.controls.items[u_index].dispatch.search.raised;
            const ended = endDispatch(g, run);
            const u = &run.controls.items[d_index].cleanup;
            u.left = true;
            var more: std.ArrayList(Cleanup) = .empty;
            defer more.deinit(g.gpa);
            switch (u.then) {
                .transfer => |t| try collect(g, run, &more, t.frame, t.offer_entry, null, raised),
                // A cancellation's cleanup goes on to the next dispatch's
                // policy, which it leaves in turn, or to the Run's first frame.
                .cancel => if (d_index > 0 and run.controls.items[d_index - 1] == .dispatch) {
                    const outer = run.controls.items[d_index - 1].dispatch;
                    try collect(g, run, &more, outer.owner, outer.search.entry - 1, null, raised);
                    try more.append(g.gpa, .{ .leave = true });
                } else try collect(g, run, &more, 0, null, null, raised),
                else => try collect(g, run, &more, ended.owner, ended.search.entry - 1, null, raised),
            }
            // The cleanup holds its own error.
            ended.err.release();
            try u.cleanups.insertSlice(g.gpa, u.next, more.items);
        }

        /// Releases a control's own resources, for a Run that is dropped or a
        /// control that is abandoned.
        pub fn disposeControl(g: *Group, c: *Control) void {
            switch (c.*) {
                .dispatch => |*d| {
                    d.err.release();
                    for (d.owner_stack.items) |slot| slot.release(g.gpa);
                    d.owner_stack.deinit(g.gpa);
                    for (d.held) |*f| {
                        for (f.locals) |v| v.release();
                        g.gpa.free(f.locals);
                        for (f.stack.items) |slot| slot.release(g.gpa);
                        f.stack.deinit(g.gpa);
                    }
                    g.gpa.free(d.held);
                },
                .cleanup => |*u| {
                    switch (u.then) {
                        .accept => |acc| {
                            var stack = acc.stack;
                            for (stack.items) |slot| slot.release(g.gpa);
                            stack.deinit(g.gpa);
                        },
                        .transfer => |t| releaseAll(t.args, g.gpa),
                        .end, .cancel, .search => {},
                    }
                    u.err.release();
                    u.cleanups.deinit(g.gpa);
                    releaseHeld(g, u);
                },
            }
        }

        /// Releases the failed frames a cleanup holds aside.
        pub fn releaseHeld(g: *Group, u: *Unwinding) void {
            for (u.held.items) |*f| {
                for (f.locals) |v| v.release();
                @import("group_allocator.zig").freeFrameBuffer(g.gpa, *Value, f.locals);
                for (f.stack.items) |slot| slot.release(g.gpa);
                @import("group_allocator.zig").freeFrameBuffer(g.gpa, Slot, f.stack.allocatedSlice());
            }
            u.held.deinit(g.gpa);
            u.held = .empty;
        }

        /// Drops every control, innermost first, for a Run that ends without
        /// them.
        pub fn abandonUnwinding(g: *Group, run: *Run) void {
            while (run.controls.pop()) |c| {
                var x = c;
                disposeControl(g, &x);
            }
            run.controls.deinit(g.gpa);
            run.controls = .empty;
        }

        // ------------------------------------------------------------ offers

        /// The innermost dispatch, whose failure chain offers are chosen from.
        pub fn recovery(run: *Run) ?*Dispatch {
            var i = run.controls.items.len;
            while (i > 0) {
                i -= 1;
                switch (run.controls.items[i]) {
                    .dispatch => |*d| return d,
                    .cleanup => {},
                }
            }
            return null;
        }

        /// The current recovery's failure chain: the innermost dispatch's, or
        /// once a transfer's dispatch has ended, the frames its cleanup is
        /// leaving, whose offers stay eligible until the action is entered.
        const Chain = union(enum) { dispatch: *const Dispatch, frames: ?Limit };

        pub fn chainOf(run: *Run) ?Chain {
            var i = run.controls.items.len;
            while (i > 0) {
                i -= 1;
                switch (run.controls.items[i]) {
                    .dispatch => |*d| return .{ .dispatch = d },
                    .cleanup => |u| if (u.left and u.then == .transfer) return .{ .frames = u.then.transfer.limit },
                }
            }
            return null;
        }

        /// A found offer: its frame, counted with the held frames back in
        /// place, its `offer` entry and record, and its place in the record.
        const Found = struct { frame: usize, entry: usize, record: u32, offer: u32 };

        /// Looks `name` up in a dispatch's failure chain: the held frames, the
        /// owner at its place, then the frames below it within its limit,
        /// innermost first, each try's offers in source order. `examined`
        /// counts the frames scanned.
        pub fn lookupOffer(run: *Run, chain: Chain, name: []const u8, examined: *u64) ?Found {
            const d = switch (chain) {
                .dispatch => |d| d,
                .frames => |limit| return lookupFrames(run, limit, name, examined),
            };
            const lowest = if (d.search.limit) |l| l.frame else 0;
            var level: usize = d.owner + d.held.len + 1;
            while (level > lowest) {
                level -= 1;
                examined.* += 1;
                // The frame at this level, and its place in the failure.
                const frame: *const Frame = if (level > d.owner) &d.held[level - d.owner - 1] else &run.frames.items[level];
                const place: u32 = if (level == d.owner + d.held.len) d.search.raised else if (level >= d.owner) (if (level == d.owner) d.place else frame.pc - 1) else frame.pc - 1;
                const unit = unitOf(run, frame);
                const body = unit.bodies[frame.body];
                for (unit.unwind, 0..) |e, ei| {
                    if (e.kind != .offer or !covers(e, place)) continue;
                    if (e.first < body.first or e.last > body.last) continue;
                    if (d.search.limit) |l| if (level == l.frame and ei >= l.entry) continue;
                    for (unit.offers[e.target].offers, 0..) |o, j| if (std.mem.eql(u8, o.name, name)) return .{ .frame = level, .entry = ei, .record = e.target, .offer = @intCast(j) };
                }
            }
            return null;
        }

        /// Looks `name` up in the Run's frames, innermost first, each at the
        /// instruction it is running or waiting on.
        pub fn lookupFrames(run: *Run, limit: ?Limit, name: []const u8, examined: *u64) ?Found {
            const lowest = if (limit) |l| l.frame else 0;
            var level = run.frames.items.len;
            while (level > lowest) {
                level -= 1;
                examined.* += 1;
                const frame = &run.frames.items[level];
                const place = frame.pc - 1;
                const unit = unitOf(run, frame);
                for (unit.unwind, 0..) |e, ei| {
                    if (e.kind != .offer or !covers(e, place)) continue;
                    if (!usable(run, level, e, ei, limit, null)) continue;
                    for (unit.offers[e.target].offers, 0..) |o, j| if (std.mem.eql(u8, o.name, name)) return .{ .frame = level, .entry = ei, .record = e.target, .offer = @intCast(j) };
                }
            }
            return null;
        }

        /// `choose-offer`: the nearest offer named `name` in the failure chain,
        /// with exactly `args.len` parameters. Its policy's own `finally`
        /// blocks run, then the failure's down to the offering `try`, then the
        /// action is entered. Takes `args`.
        pub fn chooseOffer(g: *Group, run: *Run, name: []const u8, args: []*Value, pc: u32, ins: lower.Instruction, m: *costs.Measures) !Step {
            m.count = args.len;
            const d = recovery(run) orelse {
                releaseAll(args, g.gpa);
                return raiseUnavailable(g, name);
            };
            var examined: u64 = 0;
            const found = lookupOffer(run, .{ .dispatch = d }, name, &examined);
            m.fuel_extra = 4 * examined;
            const f = found orelse {
                releaseAll(args, g.gpa);
                return raiseUnavailable(g, name);
            };
            const frame: *const Frame = if (f.frame > d.owner) &d.held[f.frame - d.owner - 1] else &run.frames.items[f.frame];
            const offer = unitOf(run, frame).offers[f.record].offers[f.offer];
            if (offer.binds.len != args.len) {
                releaseAll(args, g.gpa);
                return g.raise("wrong arity", &.{});
            }
            run.attempts += 1;
            if (g.trace) |w| {
                w.print("offer-chosen {s} attempt={d} name=", .{ run.id, run.attempts }) catch {};
                const shown_name = try model.text(g.gpa, name);
                defer shown_name.release();
                display.writeTrace(w, shown_name) catch {};
                w.print(" at={s}:{d} target={s}:{d}", .{ topName(run), pc, unitName(run, frame), offer.entry }) catch {};
                if (args.len > 0) {
                    w.writeAll(" args=") catch {};
                    const shown = try model.list(g.gpa, args);
                    defer shown.release();
                    display.writeTrace(w, shown) catch {};
                }
                w.writeAll("\n") catch {};
            }
            _ = ins;
            return .{ .transfer = .{ .frame = f.frame, .offer_entry = f.entry, .record = f.record, .offer = f.offer, .args = args, .attempt = run.attempts, .limit = d.search.limit } };
        }

        pub fn raiseUnavailable(g: *Group, name: []const u8) error{ Raised, OutOfMemory } {
            const n = model.text(g.gpa, name) catch return error.OutOfMemory;
            defer n.release();
            return g.raise("offer unavailable", &.{.{ .key = "name", .value = n }});
        }

        /// Starts a chosen transfer: the policy's own `finally` blocks, then
        /// the failure's, then the action.
        pub fn startTransfer(g: *Group, run: *Run, t: Transfer, pc: u32, charged: bool) !?Outcome {
            errdefer releaseAll(t.args, g.gpa);
            const d = recovery(run).?;
            var cleanups: std.ArrayList(Cleanup) = .empty;
            errdefer cleanups.deinit(g.gpa);
            try collect(g, run, &cleanups, d.owner, d.search.entry - 1, null, pc);
            try cleanups.append(g.gpa, .{ .leave = true });
            const err = d.err.retain();
            try startCleanup(g, run, err, cleanups, .{ .transfer = t });
            return nextCleanup(g, run, charged);
        }

        /// Enters a chosen action: the frames above its `try` are gone, its
        /// parameters bind at once, and it starts at its entry.
        pub fn enterOffer(g: *Group, run: *Run, t: Transfer) !void {
            while (run.frames.items.len > t.frame + 1) g.popFrame(run);
            const f = &run.frames.items[t.frame];
            const unit = unitOf(run, f);
            const record = unit.offers[t.record];
            const offer = record.offers[t.offer];
            try cutStack(g, run, t.frame, record.depth);
            for (offer.binds, t.args) |slot, v| {
                f.locals[slot].release();
                f.locals[slot] = v.retain();
            }
            f.pc = offer.entry;
            g.write("offer-entered {s} attempt={d} target={s}:{d}\n", .{ run.id, t.attempt, unitName(run, f), offer.entry });
        }

        fn chainFrame(run: *const Run, chain: Chain, level: usize) *const Frame {
            return switch (chain) {
                .dispatch => |d| if (level > d.owner) &d.held[level - d.owner - 1] else &run.frames.items[level],
                .frames => &run.frames.items[level],
            };
        }

        fn raiseOutOfDomain(g: *Group, fn_name: []const u8, value: *Value) error{ Raised, OutOfMemory } {
            const f = model.text(g.gpa, fn_name) catch return error.OutOfMemory;
            defer f.release();
            return g.raise("out of domain", &.{ .{ .key = "function", .value = f }, .{ .key = "value", .value = value } });
        }

        /// `offerAvailable`: whether the current recovery's failure chain
        /// offers a valid Name (and exact arity, when given), with the frames
        /// it scanned (ADR 0195).
        pub fn offerAvailable(g: *Group, run: *Run, args: []const *Value, m: *costs.Measures) !*Value {
            m.builtin = "offerAvailable";
            m.args = args;
            if (args[0].data != .text) return g.wrongKind("text", args[0]);
            const arity: ?u128 = if (args.len < 2 or args[1].data == .nothing)
                null
            else blk: {
                if (args[1].data != .number) return g.wrongKind("number", args[1]);
                const n = args[1].data.number.integer(i128) catch return raiseOutOfDomain(g, "offerAvailable", args[1]);
                if (n < 0) return raiseOutOfDomain(g, "offerAvailable", args[1]);
                break :blk @intCast(n);
            };
            const name = args[0].data.text;
            const chain = chainOf(run) orelse return boolean(g.gpa, false);
            if (!validName(name)) return boolean(g.gpa, false);
            var examined: u64 = 0;
            const found = lookupOffer(run, chain, name, &examined);
            m.fuel_extra = 4 * examined;
            const f = found orelse return boolean(g.gpa, false);
            if (arity) |expected| {
                const frame = chainFrame(run, chain, f.frame);
                const offer = unitOf(run, frame).offers[f.record].offers[f.offer];
                return boolean(g.gpa, @as(u128, offer.binds.len) == expected);
            }
            return boolean(g.gpa, true);
        }

        /// `availableOffers`: active Recovery Offers in the current recovery's
        /// bounded failure chain as `[{name, arity}]`, innermost first and
        /// deduplicated by nearest winning Name (ADR 0195).
        pub fn availableOffers(g: *Group, run: *Run, m: *costs.Measures) !*Value {
            m.builtin = "availableOffers";
            const chain = chainOf(run) orelse return model.list(g.gpa, &.{});
            var seen: std.StringHashMapUnmanaged(void) = .empty;
            defer seen.deinit(g.gpa);
            var items: std.ArrayList(*Value) = .empty;
            defer {
                for (items.items) |it| it.release();
                items.deinit(g.gpa);
            }
            var examined: u64 = 0;
            var scanned: u64 = 0;
            switch (chain) {
                .dispatch => |d| {
                    const lowest = if (d.search.limit) |l| l.frame else 0;
                    var level: usize = d.owner + d.held.len + 1;
                    while (level > lowest) {
                        level -= 1;
                        examined += 1;
                        const frame: *const Frame = if (level > d.owner) &d.held[level - d.owner - 1] else &run.frames.items[level];
                        const place: u32 = if (level == d.owner + d.held.len) d.search.raised else if (level >= d.owner) (if (level == d.owner) d.place else frame.pc - 1) else frame.pc - 1;
                        const unit = unitOf(run, frame);
                        const body = unit.bodies[frame.body];
                        for (unit.unwind, 0..) |e, ei| {
                            if (e.kind != .offer or !covers(e, place)) continue;
                            if (e.first < body.first or e.last > body.last) continue;
                            if (d.search.limit) |l| if (level == l.frame and ei >= l.entry) continue;
                            for (unit.offers[e.target].offers) |o| {
                                scanned += 1;
                                if (seen.contains(o.name)) continue;
                                try seen.put(g.gpa, o.name, {});
                                try appendOfferRecord(g.gpa, &items, o.name, o.binds.len);
                            }
                        }
                    }
                },
                .frames => |limit| {
                    const lowest = if (limit) |l| l.frame else 0;
                    var level = run.frames.items.len;
                    while (level > lowest) {
                        level -= 1;
                        examined += 1;
                        const frame = &run.frames.items[level];
                        const place = frame.pc - 1;
                        const unit = unitOf(run, frame);
                        for (unit.unwind, 0..) |e, ei| {
                            if (e.kind != .offer or !covers(e, place)) continue;
                            if (!usable(run, level, e, ei, limit, null)) continue;
                            for (unit.offers[e.target].offers) |o| {
                                scanned += 1;
                                if (seen.contains(o.name)) continue;
                                try seen.put(g.gpa, o.name, {});
                                try appendOfferRecord(g.gpa, &items, o.name, o.binds.len);
                            }
                        }
                    }
                },
            }
            m.scanned = scanned;
            m.fuel_extra = 4 * examined;
            return model.list(g.gpa, items.items);
        }

        fn appendOfferRecord(gpa: Allocator, items: *std.ArrayList(*Value), name: []const u8, arity: usize) !void {
            const name_val = try model.text(gpa, name);
            defer name_val.release();
            const arity_val = try model.scalar(gpa, .{ .number = model.Decimal.fromInt(arity) });
            defer arity_val.release();
            const entry = try model.map(gpa, &.{
                .{ .key = "name", .value = name_val },
                .{ .key = "arity", .value = arity_val },
            });
            errdefer entry.release();
            try items.append(gpa, entry);
        }

        /// A Limit Fault at an instruction: its `fault` record, naming the
        /// Script Variables the rollback changes back, then the Segment's
        /// bindings restored, its pending calls abandoned and its frames gone.
        /// Nothing of the instruction's charge is made.
        pub fn limitFault(g: *Group, run: *Run, limit: Fault, unit: []const u8, pc: u32, ins: lower.Instruction) Outcome {
            // A limit during a cancelled Run's cleanup ends the cleanup, and
            // rolls back its writes.
            if (run.cleanup_from != null) {
                return cleanupLimit(g, run, limit);
            }
            // The fault names the Handler or function the code is in, as
            // talk.go's does. Unlike a raise, a Lambda keeps its own body name.
            const handler = if (run.frames.items.len > 0) blk: {
                const f = &run.frames.items[run.frames.items.len - 1];
                break :blk unitOf(run, f).bodies[f.body].name;
            } else run.handler;
            run.end_at = .{ .unit = unit, .line = ins.position.line, .column = ins.position.column, .handler = handler, .pc = pc };
            if (g.trace) |w| {
                w.print("fault {s} limit={s} at={s}:{d} pos={d}:{d}", .{ run.id, @tagName(limit), unit, pc, ins.position.line, ins.position.column }) catch {};
                if (run.segment_base) |base| {
                    var first = true;
                    // Variables an extension added since the Segment began
                    // aren't in its base.
                    for (run.script.variables[0..base.len], base, run.script.variableNames()[0..base.len]) |v, b, name| {
                        if (v == b or (v.equal(b) catch false)) continue;
                        w.print("{s}{s}", .{ if (first) " rollback=[" else ", ", name }) catch {};
                        first = false;
                    }
                    if (!first) w.writeAll("]") catch {};
                }
                w.writeAll("\n") catch {};
            }
            g.restoreBase(run);
            // A suspension's wait goes with the Run.
            if (run.waiting) |p| {
                // A call or a send that waits for a reply is abandoned.
                if (run.join == null) {
                    const call_id = if (p.call) |c| c.id else p.id;
                    if (call_id.len > 0) g.write("abandon {s}\n", .{call_id});
                }
                g.waits.take(p);
                g.waits.abandonWait(p, .limit);
                g.destroyPending(p);
            }
            g.abandonJoin(run);
            abandonUnwinding(g, run);
            while (run.frames.items.len > 0) g.popFrame(run);
            return .{ .faulted = limit };
        }

        pub fn cleanupLimit(g: *Group, run: *Run, limit: Fault) Outcome {
            // The Fuel a cleanup runs out of is its Cleanup Budget.
            g.write("cleanup-failed {s} limit={s}\n", .{ run.id, @tagName(if (limit == .fuel) .cleanup else limit) });
            run.cleanup_limit = @tagName(if (limit == .fuel) .cleanup else limit);
            g.restoreBase(run);
            run.cleanup_limited = true;
            return g.cleanupFailed(run);
        }

        /// Faults the current instruction on its own limit.
        pub fn faultOn(g: *Group, limit: Fault) error{LimitFault} {
            g.pending_fault = limit;
            return error.LimitFault;
        }
    };
}
