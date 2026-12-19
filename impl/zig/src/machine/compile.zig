//! Library and Script compilation, `load`, `reload`, `extend`, `replaceLibrary`,
//! and pattern-size checks for `machine.zig`.
const std = @import("std");
const sorting = @import("../sort.zig");
const Allocator = std.mem.Allocator;
const model = @import("../value.zig");
const display = @import("../display.zig");
const lower = @import("../lower/lower.zig");
const check = @import("../check/check.zig");
const parser = @import("../syntax/parser.zig");
const lexer = @import("../syntax/lexer.zig");
const ast = @import("../syntax/ast.zig");
const capabilities = @import("capabilities.zig");
const shape_check = @import("shape_check.zig");
const objects = @import("objects.zig");
const verify = @import("verify.zig");
const matcher = @import("matcher.zig");
const precise = @import("../precise_arena.zig");
const costs = @import("costs.zig");
const run_lifecycle = @import("run_lifecycle.zig");
const version = @import("../generated/version.zig").version;
const stdlib_sources = @import("../generated/stdlib_sources.zig").sources;

pub fn bind(comptime machine: type, comptime executeRun: anytype) type {
    return struct {
        const Value = model.Value;
        const Group = machine.Group;
        const Script = machine.Script;
        const Library = machine.Library;
        const Run = machine.Run;
        const Compiled = machine.Compiled;
        const Diagnostic = machine.Diagnostic;
        const LoadOptions = machine.LoadOptions;
        const LoadResult = machine.LoadResult;
        const NamedObject = machine.NamedObject;
        const NamedGrant = machine.NamedGrant;
        const OperationRef = machine.OperationRef;
        const ScriptGrant = machine.ScriptGrant;
        const Place = machine.Place;
        const SiteMessage = machine.SiteMessage;
        const WhoseHint = machine.WhoseHint;
        const codeIdentity = machine.codeIdentity;
        const extendedIdentity = machine.extendedIdentity;
        const handlerSelector = machine.handlerSelector;
        const validName = machine.validName;
        const changed = machine.changed;
        const nothing = machine.nothing;
        const releaseAll = machine.releaseAll;
        const mailboxLen = machine.mailboxLen;
        const musical_clock = machine.musical_clock;
        const musicalClock = machine.musicalClock;
        const runNumber = machine.runNumber;

        const Parsed = Group.Parsed;
        const Lowered = Group.Lowered;
        const ExtendResult = Group.ExtendResult;
        const Adding = Group.Adding;
        const ReloadResult = Group.ReloadResult;
        const PausedWork = Group.PausedWork;
        const Rebuilt = Group.Rebuilt;
        const ReplaceStep = Group.ReplaceStep;
        const Resumed = Group.Resumed;
        const ReplaceResult = Group.ReplaceResult;
        const WorkerInput = Group.WorkerInput;

        /// A diagnostic at a raising instruction's position in the source map, which
        /// keeps only its start: its range is the token that starts there, lexed
        /// afresh, or empty where none does, as at a synthetic 1:1 (chapter 2).
        pub fn rangeAtPosition(a: Allocator, source: []const u8, at: ?lower.Position, mode: lexer.Mode) !struct { start: lower.Position, end: lower.Position } {
            const p = at orelse return .{ .start = .{ .line = 1, .column = 1 }, .end = .{ .line = 1, .column = 1 } };
            var lines: lexer.Lines = try .init(a, source);
            defer lines.deinit(a);
            const offset = lines.offsetOf(.{ .line = p.line, .column = p.column });
            const e = lines.position(try lexer.tokenEndAt(a, source, offset, mode));
            return .{ .start = p, .end = .{ .line = @intCast(e.line), .column = @intCast(e.column) } };
        }

        /// Compiles a Library against the Libraries it imports, which must hold
        /// every one its `use` lines name besides the stdlib's.
        pub fn compileLibrary(gpa: Allocator, name: []const u8, label: []const u8, source: []const u8, given: []const *Library, declarations: ?[]const capabilities.GrantDecls) !Compiled {
            var arena: std.heap.ArenaAllocator = .init(gpa);
            var owns_arena = true;
            defer if (owns_arena) arena.deinit();
            const kept = arena.allocator();
            var scratch: std.heap.ArenaAllocator = .init(gpa);
            defer scratch.deinit();
            const a = scratch.allocator();
            const src = try kept.dupe(u8, source);
            var lines: lexer.Lines = try .init(a, src);
            const refused = struct {
                fn one(al: Allocator, ls: *lexer.Lines, code: []const u8, offset: usize, end: usize) ![]const Diagnostic {
                    const p = ls.position(offset);
                    const e = ls.position(end);
                    const out = try al.alloc(Diagnostic, 1);
                    out[0] = .{ .code = code, .line = @intCast(p.line), .column = @intCast(p.column), .end_line = @intCast(e.line), .end_column = @intCast(e.column) };
                    return out;
                }
            };
            const tree = switch (try parser.parseWithScratch(a, gpa, src)) {
                .failure => |d| {
                    const diags = try refused.one(gpa, &lines, d.code.spelling(), d.offset, d.end);
                    return .{ .refused = diags };
                },
                .tree => |t| t,
            };
            const t = try a.create(ast.Tree);
            t.* = tree;
            const imports = try resolveImports(kept, t, given);
            var views: std.ArrayList(check.Library) = .empty;
            for (given) |l| try views.append(a, .{ .name = l.name, .exports = l.exports });
            var context: check.Context = .{ .library = true, .libraries = views.items };
            // Grant declarations by the names its source uses: the modes and
            // Shapes its Capability calls are checked and lowered against.
            // They are kept, their Shapes retained, for recompiling it.
            var shapes_kept = false;
            const grant_declarations: ?[]const capabilities.GrantDecls = if (declarations) |named| blk: {
                const declared = try kept.alloc(capabilities.GrantDecls, named.len);
                for (named, declared) |n, *k| {
                    const checks = try kept.alloc(capabilities.OperationCheck, n.operations.len);
                    for (n.operations, checks) |o, *x| {
                        const labels = try kept.alloc([]const u8, o.labels.len);
                        for (o.labels, labels) |l, *y| y.* = try kept.dupe(u8, l);
                        x.* = .{ .name = try kept.dupe(u8, o.name), .mode = o.mode, .args = try kept.dupe(*capabilities.Shape, o.args), .command = o.command, .labels = labels, .ask_for = o.ask_for };
                    }
                    k.* = .{ .name = try kept.dupe(u8, n.name), .operations = checks };
                }
                for (declared) |k| for (k.operations) |o| for (o.args) |x| {
                    _ = x.retain();
                };
                shapes_kept = true;
                break :blk declared;
            } else null;
            // Until the Library holds them, on a refusal too.
            defer if (shapes_kept) releaseDeclarations(grant_declarations);
            if (grant_declarations) |named| {
                const viewed = try a.alloc(check.Grant, named.len);
                for (named, viewed) |n, *v| v.* = .{ .name = n.name, .operations = try capabilities.declaredOperations(a, n.operations) };
                context.grants = viewed;
            }
            const checked = try check.check(a, t, context);
            if (checked.diagnostics.len > 0) {
                const diags = try gpa.alloc(Diagnostic, checked.diagnostics.len);
                for (checked.diagnostics, diags) |d, *x| {
                    const p = d.position(&lines);
                    const e = d.endPosition(&lines);
                    x.* = .{ .code = d.code.spelling(), .line = @intCast(p.line), .column = @intCast(p.column), .end_line = @intCast(e.line), .end_column = @intCast(e.column) };
                }
                return .{ .refused = diags };
            }
            const own_name = try kept.dupe(u8, name);
            const temporary = try lower.lower(a, t, &checked, .{ .name = own_name, .context = context, .values = gpa, .scratch = gpa });
            var owns_values = true;
            errdefer if (owns_values) for (temporary.values) |v| if (v == .value) v.value.release();
            const storage = @import("../lower/storage.zig");
            const unit = try storage.copy(kept, temporary);
            const exports_view = try check.exportsWithScratch(gpa, gpa, t, &checked);
            defer gpa.free(exports_view);
            const exported = try storage.copy(kept, exports_view);
            var needs: std.ArrayList(check.Need) = .empty;
            // Its own calls carry their site, which an importer's `use` line names,
            // in source order: the checker records a call after any Lambda in its
            // arguments (chapter 7).
            const direct = needs.items.len;
            for (checked.needs) |n| {
                const p = lines.position(n.offset);
                var sited = n;
                sited.unit = name;
                sited.site_line = @intCast(p.line);
                sited.site_column = @intCast(p.column);
                try needs.append(a, sited);
            }
            std.sort.block(check.Need, needs.items[direct..], {}, struct {
                fn lessThan(_: void, x: check.Need, y: check.Need) bool {
                    return x.offset < y.offset;
                }
            }.lessThan);
            // Walk original sites, not each import's already flattened list: two
            // branches of a diamond share their dependency's calls. Visit each
            // defining Library once, keeping distinct calls in its own source.
            var seen: std.AutoHashMap([32]u8, void) = .init(a);
            var pending: std.ArrayList(*Library) = .empty;
            var i = imports.len;
            while (i > 0) {
                i -= 1;
                try pending.append(a, imports[i]);
            }
            while (pending.pop()) |l| {
                if ((try seen.getOrPut(l.identity)).found_existing) continue;
                try needs.appendSlice(a, l.needs[0..l.direct_needs]);
                i = l.imports.len;
                while (i > 0) {
                    i -= 1;
                    try pending.append(a, l.imports[i]);
                }
            }
            const held_needs = try storage.copy(kept, needs.items);
            const operations = try operationRefs(kept, held_needs);
            const version_label = try kept.dupe(u8, label);
            const l = try gpa.create(Library);
            l.* = .{
                .gpa = gpa,
                .arena = arena,
                .name = own_name,
                .version = version_label,
                .source = src,
                .identity = codeIdentity(name, source, .library, imports),
                .unit = unit,
                .definitions = &.{},
                .imports = imports,
                .exports = exported,
                .needs = held_needs,
                .direct_needs = checked.needs.len,
                .operations = operations,
                .declarations = grant_declarations,
            };
            owns_arena = false;
            owns_values = false;
            shapes_kept = false;
            errdefer l.destroy();
            // Its Constants and defaults: its initialiser, which may use only
            // literals, Constants and Built-ins, run once.
            var group: Group = .init(gpa, null);
            defer group.deinit();
            group.compiling_library = true;
            l.definitions = try group.newValues(unit.definitions.len, unit.definitions, imports);
            var host: Script = .{ .name = own_name, .identity = l.identity, .arena = .init(gpa), .code = .init(gpa), .unit = unit, .variables = &.{}, .definitions = l.definitions };
            var run: Run = .{ .id = "", .script = &host, .delivery = .{ .id = 0, .message = "", .args = &.{}, .request = false } };
            defer {
                group.abandonUnwinding(&run);
                while (run.frames.items.len > 0) group.popFrame(&run);
                run.frames.deinit(gpa);
                if (run.end_handler) |h| h.release();
            }
            try group.pushFrame(&run, 0, &.{});
            switch (try executeRun(&group, &run, false)) {
                .returned => |v| v.release(),
                .errored => |v| {
                    // `initialiser failed`, at the raising instruction.
                    v.release();
                    const at = try rangeAtPosition(a, src, run.raised_at, .operator);
                    const diags = try gpa.alloc(Diagnostic, 1);
                    diags[0] = .{ .code = "initialiser failed", .line = at.start.line, .column = at.start.column, .end_line = at.end.line, .end_column = at.end.column };
                    l.destroy();
                    return .{ .refused = diags };
                },
                else => {},
            }
            // Values retain these identities after the temporary Group goes away.
            // Their code stays immutable and gains a real Home only in a caller.
            if (try checkDefaultShapes(a, gpa, &unit, l.definitions)) |bad_at| {
                const at = try rangeAtPosition(a, src, bad_at, .operand);
                const diags = try gpa.alloc(Diagnostic, 1);
                diags[0] = .{ .code = "bad default", .line = at.start.line, .column = at.start.column, .end_line = at.end.line, .end_column = at.end.column };
                l.destroy();
                return .{ .refused = diags };
            }
            l.constant_functions = group.functions;
            group.functions = .empty;
            for (l.constant_functions.items) |f| if (f.library == null) {
                f.library = l;
                f.unit = l.identity;
            };
            return .{ .library = l };
        }

        /// The Libraries a unit's `use` lines name, in the order first named: from
        /// those given, or the stdlib's.
        pub fn resolveImports(a: Allocator, t: *const ast.Tree, given: []const *Library) ![]*Library {
            var out: std.ArrayList(*Library) = .empty;
            for (t.declarations) |d| if (d.data == .use) {
                const name = t.text(d.data.use.library);
                const found = for (given) |l| {
                    if (std.mem.eql(u8, l.name, name)) break l;
                } else stdlibLibrary(name) orelse continue;
                for (out.items) |x| {
                    if (x == found) break;
                } else try out.append(a, found);
            };
            return out.items;
        }

        /// An imported Constant's value, for a definition named `<library>:<name>`.
        pub fn importedDefinition(imports: []const *Library, d: []const u8) !?*Value {
            const colon = std.mem.indexOfScalar(u8, d, ':') orelse return null;
            for (imports) |l| if (std.mem.eql(u8, l.name, d[0..colon])) {
                for (l.unit.definitions, l.definitions) |n, v| if (std.mem.eql(u8, n, d[colon + 1 ..])) return v.retain();
            };
            return null;
        }

        /// The process's allocator for the stdlib Libraries, which live as long as
        /// the process.
        const process_allocator = @import("../process_allocator.zig").allocator;
        var stdlib_compiled: [stdlib_sources.len]?*Library = @splat(null);

        /// A stdlib Library, compiled the first time a unit imports it.
        pub fn stdlibLibrary(name: []const u8) ?*Library {
            for (stdlib_sources, 0..) |src, i| {
                if (!std.mem.eql(u8, src.name, name)) continue;
                if (stdlib_compiled[i]) |l| return l;
                const compiled = compileLibrary(process_allocator, src.name, version.language, src.source, &.{}, null) catch return null;
                switch (compiled) {
                    .library => |l| {
                        l.stdlib = true;
                        lower.lowerStdlibIntrinsics(&l.unit);
                        stdlib_compiled[i] = l;
                        return l;
                    },
                    .refused => return null,
                }
            }
            return null;
        }

        pub fn oversizedPatterns(a: Allocator, unit: *const lower.Unit, limit: u64) ![]lower.Position {
            var out: std.ArrayList(lower.Position) = .empty;
            errdefer out.deinit(a);
            var scratch: std.heap.ArenaAllocator = .init(a);
            defer scratch.deinit();
            for (unit.code) |ins| {
                if (ins.op != .@"const") continue;
                const c = unit.values[@intCast(ins.operands[0].int)];
                if (c != .pattern) continue;
                _ = scratch.reset(.retain_capacity);
                const sa = scratch.allocator();
                const elements = matcher.read(sa, c.pattern, false) catch |err| switch (err) {
                    error.OutOfMemory => return error.OutOfMemory,
                    error.Overflow => {
                        try out.append(a, ins.position);
                        continue;
                    },
                    else => continue,
                };
                _ = matcher.compileBounded(sa, elements, false, limit) catch |err| switch (err) {
                    error.PatternTooLarge => {
                        try out.append(a, ins.position);
                        continue;
                    },
                    error.OutOfMemory => return error.OutOfMemory,
                    error.InvalidValue => continue,
                };
            }
            return out.toOwnedSlice(a);
        }

        pub fn releaseDeclarations(declarations: ?[]const capabilities.GrantDecls) void {
            for (declarations orelse return) |k| for (k.operations) |o| for (o.args) |x| x.release();
        }

        pub fn refLess(_: void, x: OperationRef, y: OperationRef) bool {
            return switch (std.mem.order(u8, x.capability[0..x.capability_len], y.capability[0..y.capability_len])) {
                .lt => true,
                .gt => false,
                .eq => std.mem.lessThan(u8, x.operation[0..x.operation_len], y.operation[0..y.operation_len]),
            };
        }

        /// Each distinct Grant name and Operation of `needs`, sorted in code-point
        /// order, which UTF-8's byte order is.
        pub fn operationRefs(a: Allocator, needs: []const check.Need) ![]const OperationRef {
            var refs: std.ArrayList(OperationRef) = .empty;
            for (needs) |n| {
                const ref: OperationRef = .{ .capability = n.grant.ptr, .capability_len = n.grant.len, .operation = n.operation.ptr, .operation_len = n.operation.len };
                for (refs.items) |r| {
                    if (!refLess({}, r, ref) and !refLess({}, ref, r)) break;
                } else try refs.append(a, ref);
            }
            sorting.stable(OperationRef, refs.items, {}, refLess);
            return refs.items;
        }

        pub fn keptGrants(a: Allocator, named: []const NamedGrant, unit: *const lower.Unit, imports: []const *Library, as_used: bool) ![]ScriptGrant {
            var out: std.ArrayList(ScriptGrant) = .empty;
            for (named) |n| {
                const kept = try a.dupe(bool, n.grant.operations);
                // A `wait` may count any Quantity, so the musical clock is kept
                // whole (chapter 9, The musical clock).
                if (as_used and !std.mem.eql(u8, n.name, musical_clock)) {
                    for (kept, n.grant.capability.operations) |*k, op| {
                        if (!k.*) continue;
                        k.* = for (unit.code) |ins| switch (ins.op) {
                            .ask, .tell, .ask_wait, .join_ask => if (std.mem.eql(u8, ins.operands[0].text, n.name) and std.mem.eql(u8, ins.operands[1].text, op.name)) break true,
                            else => {},
                        } else needed(imports, n.name, op.name);
                    }
                    // A kept opener keeps its abandonment Operation.
                    const ops = n.grant.capability.operations;
                    for (ops, 0..) |op, i| if (kept[i] and op.scope == .opens) {
                        kept[n.grant.capability.find(op.scope.opens.abandon).?] = true;
                    };
                    // A `send` is known to be remote only when it runs, so a `peer`
                    // Grant that can `reach` or `expose` keeps `post` and `call`,
                    // and one that can `expose` keeps `caller` (chapter 7).
                    const c = n.grant.capability;
                    if (std.mem.eql(u8, c.name, "peer")) {
                        const on = struct {
                            fn f(cap: *const capabilities.Capability, flags: []const bool, name: []const u8) bool {
                                const i = cap.find(name) orelse return false;
                                return flags[i];
                            }
                        }.f;
                        const exposing = on(c, kept, "expose");
                        const reaching = exposing or on(c, kept, "reach");
                        for ([_][]const u8{ "post", "call", "caller" }) |name| {
                            const wanted = if (std.mem.eql(u8, name, "caller")) exposing else reaching;
                            if (!wanted) continue;
                            if (c.find(name)) |i| kept[i] = kept[i] or n.grant.operations[i];
                        }
                    }
                    if (std.mem.indexOfScalar(bool, kept, true) == null) continue;
                }
                try out.append(a, .{ .name = try a.dupe(u8, n.name), .grant = n.grant, .kept = kept });
            }
            return out.items;
        }

        /// Whether a Library's `needs` call the Operation through the Grant name.
        pub fn needed(imports: []const *Library, grant: []const u8, operation: []const u8) bool {
            for (imports) |l| for (l.needs) |need| {
                if (std.mem.eql(u8, need.grant, grant) and std.mem.eql(u8, need.operation, operation)) return true;
            };
            return false;
        }

        /// Loads a Script: parses, checks and lowers it, and runs its
        /// initialiser. Writes the `load` record and any `diag` records.
        pub fn load(g: *Group, name: []const u8, source: []const u8, options: LoadOptions) !LoadResult {
            try g.checkCodeChange();
            if (options.grants) |named| for (named) |n| if (std.mem.eql(u8, n.name, musical_clock) and !musicalClock(n.grant)) return error.InvalidValue;
            const s = try g.gpa.create(Script);
            s.* = .{ .name = undefined, .identity = undefined, .arena = .init(g.gpa), .code = .init(g.gpa), .unit = undefined, .variables = &.{}, .definitions = &.{}, .limits = options.limits };
            // Until it joins the Group, a refusal leaves nothing of it behind.
            var lowered = false;
            var joined = false;
            errdefer if (!joined) {
                if (lowered) for (s.unit.values) |v| if (v == .value) v.value.release();
                releaseAll(s.variables, g.gpa);
                releaseAll(s.definitions, g.gpa);
                s.code.deinit();
                s.arena.deinit();
                g.gpa.destroy(s);
            };
            const a = s.arena.allocator();
            const ca = s.code.allocator();
            s.name = try a.dupe(u8, name);
            s.source = try ca.dupe(u8, source);
            var parsed = try parseCode(g, ca, s.source);
            defer parsed.deinit();
            s.imports = parsed.imports;
            s.identity = codeIdentity(name, source, .script, s.imports);
            g.flushChargeRefusals();
            g.write("> load {s} identity={x}\n", .{ name, s.identity });
            const pa = parsed.arena.allocator();
            var context = try codeContext(g, pa, options.context, options.objects, options.owner);
            context.forbid_suspension = options.forbid_suspension;
            s.forbid_suspension = options.forbid_suspension;
            if (options.grants) |named| {
                const viewed = try pa.alloc(check.Grant, named.len);
                for (named, viewed) |n, *v| v.* = .{ .name = try pa.dupe(u8, n.name), .operations = try capabilities.checkOperations(pa, n.grant) };
                context.grants = viewed;
            }
            var refused: usize = 0;
            const code = try lowerCode(g, ca, name, s.name, &parsed, context, s.limits.pattern_size, &refused) orelse {
                s.code.deinit();
                s.arena.deinit();
                g.gpa.destroy(s);
                return .{ .refused = refused };
            };
            s.unit = code.unit;
            lowered = true;
            try s.names.appendSlice(ca, code.names);
            if (options.grants) |named| s.grants = try keptGrants(a, named, &s.unit, s.imports, options.grants_as_used);
            for (s.grants) |sg| if (sg.grant.coordinator != null) {
                s.effects = true;
            };
            s.objects = try a.alloc(NamedObject, options.objects.len);
            for (options.objects, s.objects) |o, *x| x.* = .{ .name = try a.dupe(u8, o.name), .object = o.object };
            s.variables = try newValues(g, s.unit.variables.len, &.{}, &.{});
            s.definitions = try newValues(g, s.unit.definitions.len, s.unit.definitions, s.imports);
            g.generations += 1;
            s.generation = g.generations;
            const owner_of: ?[]u8 = if (options.owner != null) try g.gpa.dupe(u8, s.name) else null;
            g.scripts.append(g.gpa, s) catch |e| {
                if (owner_of) |x| g.gpa.free(x);
                return e;
            };
            joined = true;
            if (options.owner) |o| {
                s.owner = o;
                if (o.owner_of) |old| g.gpa.free(old);
                o.owner_of = owner_of;
            }
            // An initialiser that raises takes the Script out of the Group.
            if (!try initialise(g, s, null, name)) {
                _ = g.scripts.pop();
                if (s.owner) |o| if (o.owner_of) |x| {
                    g.gpa.free(x);
                    o.owner_of = null;
                };
                g.destroyScript(s);
                return .{ .refused = 1 };
            }
            return .{ .loaded = s };
        }

        pub fn parseCode(g: *Group, a: Allocator, source: []const u8) !Parsed {
            var arena: precise.PreciseArena = .init(g.gpa);
            errdefer arena.deinit();
            const scratch = arena.allocator();
            const lines: lexer.Lines = try .init(scratch, source);
            const result = try parser.parseWithScratch(scratch, g.gpa, source);
            const imports: []*Library = if (result == .tree) try resolveImports(a, &result.tree, g.libraries.items) else &.{};
            return .{ .arena = arena, .lines = lines, .result = result, .imports = imports };
        }

        /// What a Script's code is checked against, from `base`: its well-known
        /// objects and owner, and the Libraries the Group holds.
        pub fn codeContext(g: *Group, a: Allocator, base: check.Context, bound: []const NamedObject, owner: ?*objects.Object) !check.Context {
            var context = base;
            var held: std.ArrayList(check.Library) = .empty;
            for (g.libraries.items) |l| try held.append(a, .{ .name = l.name, .exports = l.exports });
            context.libraries = held.items;
            const views = try a.alloc(check.Object, bound.len);
            for (bound, views) |o, *v| v.* = .{ .name = try a.dupe(u8, o.name), .kind = o.object.kind.name };
            context.objects = views;
            if (owner) |o| context.owner = o.kind.name;
            const kinds = try a.create(KindsView);
            kinds.* = .{ .objects = bound, .owner = owner };
            context.writable = .{ .context = kinds, .call = KindsView.writable };
            return context;
        }

        /// Forgets the Whose Hints of `label`'s earlier refusal.
        pub fn dropWhoseHints(g: *Group, label: []const u8) void {
            var i: usize = 0;
            while (i < g.whose_hints.items.len) {
                const h = g.whose_hints.items[i];
                if (std.mem.eql(u8, h.unit, label)) {
                    h.free(g.gpa);
                    _ = g.whose_hints.orderedRemove(i);
                } else i += 1;
            }
            i = 0;
            while (i < g.site_messages.items.len) {
                const m = g.site_messages.items[i];
                if (std.mem.eql(u8, m.unit, label)) {
                    m.free(g.gpa);
                    _ = g.site_messages.orderedRemove(i);
                } else i += 1;
            }
        }

        pub fn addSiteMessage(g: *Group, label: []const u8, line: anytype, column: anytype, code: check.Code, message: []const u8) !void {
            const unit = try g.gpa.dupe(u8, label);
            errdefer g.gpa.free(unit);
            const owned = try g.gpa.dupe(u8, message);
            errdefer g.gpa.free(owned);
            try g.site_messages.append(g.gpa, .{ .unit = unit, .line = @intCast(line), .column = @intCast(column), .code = code.spelling(), .message = owned });
        }

        /// The message of the `nth` diagnostic with `code` at a position, when
        /// it names an imported Library's call site.
        pub fn siteMessage(g: *const Group, unit: []const u8, line: i64, column: i64, code: []const u8, nth: usize) ?[]const u8 {
            var seen: usize = 0;
            for (g.site_messages.items) |m| {
                if (m.line != line or m.column != column or !std.mem.eql(u8, m.code, code) or !std.mem.eql(u8, m.unit, unit)) continue;
                if (seen == nth) return m.message;
                seen += 1;
            }
            return null;
        }

        pub fn addWhoseHint(g: *Group, label: []const u8, line: anytype, column: anytype, name: []const u8) !void {
            const unit = try g.gpa.dupe(u8, label);
            errdefer g.gpa.free(unit);
            const owned = try g.gpa.dupe(u8, name);
            errdefer g.gpa.free(owned);
            try g.whose_hints.append(g.gpa, .{ .unit = unit, .line = @intCast(line), .column = @intCast(column), .name = owned });
        }

        /// The Whose Hint for an `unknown name` at a position, if any.
        pub fn whoseHint(g: *const Group, unit: []const u8, line: i64, column: i64) ?[]const u8 {
            for (g.whose_hints.items) |h| {
                if (h.line == line and h.column == column and std.mem.eql(u8, h.unit, unit)) return h.name;
            }
            return null;
        }

        fn diagnostic(g: *Group, label: []const u8, code: []const u8, start: anytype, end: anytype) !void {
            if (g.load_diagnostics) |items| try items.append(g.gpa, .{
                .code = code,
                .line = @intCast(start.line),
                .column = @intCast(start.column),
                .end_line = @intCast(end.line),
                .end_column = @intCast(end.column),
            });
            g.write("diag {s} code=\"{s}\" pos={d}:{d} end={d}:{d}\n", .{ label, code, start.line, start.column, end.line, end.column });
        }

        /// Checks and lowers parsed code in `a`, writing its `diag` records
        /// under `label`: null when refused, with how many in `refused`. A
        /// successful lowering releases the parse storage before keeping code.
        pub fn lowerCode(g: *Group, a: Allocator, label: []const u8, unit_name: []const u8, parsed: *Parsed, context: check.Context, pattern_size: u64, refused: *usize) !?Lowered {
            var arena: precise.PreciseArena = .init(g.gpa);
            defer arena.deinit();
            const scratch = arena.allocator();
            var checking: precise.PreciseArena = .init(g.gpa);
            defer checking.deinit();
            var lines = parsed.lines;
            dropWhoseHints(g, label);
            const tree = switch (parsed.result) {
                .failure => |d| {
                    const p = lines.position(d.offset);
                    const e = lines.position(d.end);
                    try diagnostic(g, label, d.code.spelling(), p, e);
                    refused.* = 1;
                    return null;
                },
                .tree => |t| t,
            };
            const t = try scratch.create(ast.Tree);
            t.* = tree;
            t.lines = &parsed.lines;
            const checked = try check.checkWithScratch(checking.allocator(), g.gpa, t, context);
            var diagnostics: std.ArrayList(check.Diagnostic) = .empty;
            try diagnostics.appendSlice(scratch, checked.diagnostics);
            try libraryNeeds(g, scratch, t, context.grants orelse &.{}, &diagnostics);
            sorting.stable(check.Diagnostic, diagnostics.items, &lines, check.Diagnostic.lessThan);
            if (diagnostics.items.len > 0) {
                for (diagnostics.items) |d| {
                    const p = d.position(&lines);
                    const e = d.endPosition(&lines);
                    try diagnostic(g, label, d.code.spelling(), p, e);
                    if (d.whose_name) |n| try addWhoseHint(g, label, p.line, p.column, t.text(n));
                    if (d.message) |m| try addSiteMessage(g, label, p.line, p.column, d.code, m);
                }
                refused.* = diagnostics.items.len;
                return null;
            }
            const unit = try lower.lower(scratch, t, &checked, .{ .name = unit_name, .context = context, .values = g.gpa, .scratch = g.gpa });
            // Its constant pool's values are the Group's until the caller holds
            // the unit.
            errdefer for (unit.values) |v| if (v == .value) v.value.release();
            // A Text Pattern literal over the Script's `patternSize` is a load
            // error, at its opening `<`.
            const oversized = try oversizedPatterns(scratch, &unit, pattern_size);
            if (oversized.len > 0) {
                for (oversized) |p| {
                    // At the literal's opening `<`.
                    const at = try rangeAtPosition(scratch, lines.source, p, .operand);
                    try diagnostic(g, label, "pattern too large", p, at.end);
                }
                for (unit.values) |v| if (v == .value) v.value.release();
                refused.* = oversized.len;
                return null;
            }
            // What it declares, linked from `@<unit>`, and what its `use` lines
            // import, linked from their Libraries.
            var names: std.ArrayList(check.Inherited) = .empty;
            defer names.deinit(g.gpa);
            const link = try std.fmt.allocPrint(scratch, "@{s}", .{unit_name});
            const exported = try check.exportsWithScratch(scratch, g.gpa, t, &checked);
            for (exported) |e| try names.append(g.gpa, .{ .name = e.name, .unit = link, .export_ = e });
            for (t.declarations) |d| if (d.data == .use) {
                const u = d.data.use;
                const library = t.text(u.library);
                for (u.items) |item| {
                    const ex = check.libraryExport(context, library, t.text(item.name)) orelse continue;
                    try names.append(g.gpa, .{ .name = t.text(item.local()), .unit = library, .export_ = ex });
                }
            };
            // Lowered code and names borrow only the source or the checker
            // and lowering storage now. Drop the tree before retaining code.
            parsed.deinit();
            const held = try @import("../lower/storage.zig").copy(a, Lowered{ .unit = unit, .names = names.items });
            return held;
        }

        /// Runs a unit's initialiser once, uncharged: false, with its
        /// `initialiser failed` diagnostic under `label`, when it raises.
        pub fn initialise(g: *Group, s: *Script, library: ?*Library, label: []const u8) !bool {
            const source = if (library) |l| l.source else s.source;
            const definitions = if (library) |l| l.definitions else s.definitions;
            for (definitions) |*v| {
                const bound = try g.bindLibraryValue(s, library, v.*);
                v.*.release();
                v.* = bound;
            }
            // It runs between Pumps, so no Fuel Slice or Fuel cap preempts it.
            const slice = g.slice;
            const cap = g.cap;
            g.slice = 0;
            g.cap = 0;
            var run: Run = .{ .id = "", .script = s, .delivery = .{ .id = 0, .message = "", .args = &.{}, .request = false } };
            defer {
                g.slice = slice;
                g.cap = cap;
                g.abandonUnwinding(&run);
                while (run.frames.items.len > 0) g.popFrame(&run);
                run.frames.deinit(g.gpa);
                if (run.end_handler) |h| h.release();
            }
            try g.pushFrameIn(&run, library, 0, &.{});
            switch (try executeRun(g, &run, false)) {
                .returned => |v| v.release(),
                .errored => |v| {
                    // `initialiser failed`, at the raising instruction.
                    v.release();
                    const at = try rangeAtPosition(g.gpa, source, run.raised_at, .operator);
                    try diagnostic(g, label, "initialiser failed", at.start, at.end);
                    return false;
                },
                else => {},
            }
            const unit = if (library) |l| &l.unit else &s.unit;
            var scratch: std.heap.ArenaAllocator = .init(g.gpa);
            defer scratch.deinit();
            if (try checkDefaultShapes(scratch.allocator(), g.gpa, unit, definitions)) |bad_at| {
                const at = try rangeAtPosition(g.gpa, source, bad_at, .operand);
                try diagnostic(g, label, "bad default", at.start, at.end);
                return false;
            }
            return true;
        }

        fn definitionByName(unit: *const lower.Unit, definitions: []*Value, name: []const u8) *Value {
            for (unit.definitions, 0..) |n, i| if (std.mem.eql(u8, n, name)) return definitions[i];
            unreachable;
        }

        /// Checks each function parameter default that also has a Parameter
        /// Shape (ADR 0192), returning the first failing default's position.
        fn checkDefaultShapes(a: Allocator, gpa: Allocator, unit: *const lower.Unit, definitions: []*Value) !?lower.Position {
            for (unit.bodies) |body| {
                for (body.default_checks) |dc| {
                    const val = definitionByName(unit, definitions, dc.definition);
                    if (dc.kind) |want| {
                        if (!machine.isKind(val, want)) return dc.at;
                    } else if (dc.shape_definition) |sdef| {
                        const shape_val = definitionByName(unit, definitions, sdef);
                        const outcome = try shape_check.run(a, gpa, val, shape_val, true, null, null);
                        defer outcome.release();
                        if (outcome.definition_error != null or outcome.diagnostics.len > 0) return dc.at;
                    }
                }
            }
            return null;
        }

        /// The Grants an extension or a Reload is checked against: the
        /// Script's unrevoked ones, each with only the Operations it keeps
        /// (chapter 9, Revoking).
        /// A restore sees the revoked ones too, as the code was checked first.
        pub fn keptView(a: Allocator, grants: []const ScriptGrant, revoked: bool) ![]check.Grant {
            var out: std.ArrayList(check.Grant) = .empty;
            for (grants) |sg| {
                if (sg.revoked and !sg.disabled and !revoked) continue;
                const v = try out.addOne(a);
                var ops: std.ArrayList(check.Operation) = .empty;
                const all = try capabilities.checkOperations(a, sg.grant);
                var at: usize = 0;
                for (sg.grant.operations, sg.kept) |offered, kept| {
                    if (!offered) continue;
                    if (kept) try ops.append(a, all[at]);
                    at += 1;
                }
                v.* = .{ .name = sg.name, .operations = ops.items };
            }
            return out.items;
        }

        /// Releases a Script's code: its unit's constants, its extensions and
        /// the arena that holds them.
        pub fn dropCode(g: *Group, s: *Script) void {
            var definitions = s.library_definitions.valueIterator();
            while (definitions.next()) |values| releaseAll(values.*, g.gpa);
            s.library_definitions.deinit(g.gpa);
            s.library_definitions = .empty;
            for (s.extensions.items) |x| x.destroy();
            s.extensions.deinit(g.gpa);
            for (s.unit.values) |v| if (v == .value) v.value.release();
            s.code.deinit();
        }

        /// Extend Script (chapter 10): compiles an Entry as a new code unit of
        /// the Script, whose names resolve to the Script's as well as its own,
        /// and runs its initialiser. A LoadError, a name the Script already has,
        /// or a Persistent State over its cap leaves the Script unchanged.
        pub fn extend(g: *Group, s: *Script, source: []const u8) !ExtendResult {
            try g.checkCodeChange();
            return addExtension(g, s, source, .input);
        }

        /// Adds an extension to `s`. As an input it writes its record and
        /// refuses a reused name or a Persistent State over the cap; restoring
        /// runs no initialiser and leaves its definitions to the save.
        pub fn addExtension(g: *Group, s: *Script, source: []const u8, how: Adding) !ExtendResult {
            const input = how == .input;
            const number: u32 = @intCast(s.extensions.items.len + 1);
            const l = try g.gpa.create(Library);
            l.* = .{ .gpa = g.gpa, .arena = .init(g.gpa), .name = "", .version = "", .source = "", .identity = undefined, .unit = undefined, .definitions = &.{}, .imports = &.{}, .exports = &.{}, .needs = &.{}, .extension = number };
            var kept = false;
            var lowered = false;
            defer if (!kept) {
                if (lowered) for (l.unit.values) |v| if (v == .value) v.value.release();
                releaseAll(l.definitions, g.gpa);
                var arena = l.arena;
                g.gpa.destroy(l);
                arena.deinit();
            };
            const a = l.arena.allocator();
            l.name = try std.fmt.allocPrint(a, "{s}+{d}", .{ s.name, number });
            l.source = try a.dupe(u8, source);
            var parsed = try parseCode(g, a, l.source);
            defer parsed.deinit();
            l.identity = codeIdentity(s.name, source, .extension, parsed.imports);
            const identity = extendedIdentity(s.identity, l.identity);
            if (input) g.flushChargeRefusals();
            if (input) if (g.trace) |out| {
                out.print("> extend {s} source=", .{s.name}) catch {};
                display.writeSource(out, source) catch {};
                out.print(" identity={x}\n", .{identity}) catch {};
            };
            // Only new names: one the Script has, a Handler's included, is
            // refused before checking.
            if (input and parsed.result == .tree) {
                const t = &parsed.result.tree;
                for (t.declarations) |d| {
                    const reused = switch (d.data) {
                        .script_variable => |v| s.hasName(t.text(v.name)),
                        .constant => |k| s.hasName(t.text(k.name)),
                        .shape => |k| s.hasName(t.text(k.name)),
                        .function => |f| s.hasName(t.text(f.name)),
                        // A Handler is reused only by its Selector: `on move x`
                        // and `on move x to y` are two names.
                        .handler => |h| if (h.fallback) s.handlerUnit("any message", .fallback) != null else s.handlerUnit(try handlerSelector(a, t, h), .handler) != null,
                        .use => |u| for (u.items) |item| {
                            if (s.hasName(t.text(item.local()))) break true;
                        } else false,
                    };
                    if (reused) {
                        g.write("refused code=\"name reused\"\n", .{});
                        return .name_reused;
                    }
                }
            }
            const pa = parsed.arena.allocator();
            var inherited: std.ArrayList(check.Inherited) = .empty;
            for (s.variableNames()) |n| try inherited.append(pa, .{ .name = n, .variable = true });
            try inherited.appendSlice(pa, s.names.items);
            var context = try codeContext(g, pa, .{ .forbid_suspension = s.forbid_suspension }, s.objects, s.owner);
            context.grants = try keptView(pa, s.grants, how == .restore or how == .rebuild_restored);
            context.inherited = inherited.items;
            var refused: usize = 0;
            const code = try lowerCode(g, a, l.name, l.name, &parsed, context, s.limits.pattern_size, &refused) orelse return .refused;
            l.unit = code.unit;
            lowered = true;
            // It links the Libraries the Script's units import, besides its own.
            var imports: std.ArrayList(*Library) = .empty;
            try imports.appendSlice(a, parsed.imports);
            for (s.imports) |x| {
                if (std.mem.indexOfScalar(*Library, imports.items, x) == null) try imports.append(a, x);
            }
            for (s.extensions.items) |x| for (x.imports) |y| {
                if (std.mem.indexOfScalar(*Library, imports.items, y) == null) try imports.append(a, y);
            };
            l.imports = imports.items;
            if (how == .restore) {
                try s.names.ensureUnusedCapacity(s.code.allocator(), code.names.len);
                try s.extensions.append(g.gpa, l);
                s.names.appendSliceAssumeCapacity(code.names);
                s.identity = identity;
                kept = true;
                return .extended;
            }
            l.definitions = try g.gpa.alloc(*Value, l.unit.definitions.len);
            var made: usize = 0;
            errdefer {
                for (l.definitions[0..made]) |v| v.release();
                g.gpa.free(l.definitions);
                l.definitions = &.{};
            }
            for (l.definitions, l.unit.definitions) |*v, name| {
                v.* = try s.inheritedDefinition(name, l.imports) orelse try nothing(g.gpa);
                made += 1;
            }
            // Its Script Variables join the Script's, Nothing until its
            // initialiser runs; a refusal takes them out again.
            const old = s.variables;
            const grown = try g.gpa.alloc(*Value, l.unit.variables.len);
            var filled: usize = 0;
            errdefer {
                for (grown[0..filled]) |v| v.release();
                g.gpa.free(grown);
            }
            for (grown, 0..) |*v, i| {
                v.* = if (i < old.len) old[i].retain() else try nothing(g.gpa);
                filled += 1;
            }
            s.variables = grown;
            const ok = blk: {
                errdefer s.variables = old;
                if (!try initialise(g, s, l, l.name)) break :blk ExtendResult.refused;
                if (input and g.persistentState(s) > s.limits.persistent_state) {
                    g.write("refused code=\"state too large\"\n", .{});
                    break :blk ExtendResult.state_too_large;
                }
                break :blk ExtendResult.extended;
            };
            if (ok != .extended) {
                s.variables = old;
                releaseAll(grown, g.gpa);
                return ok;
            }
            releaseAll(old, g.gpa);
            try s.names.ensureUnusedCapacity(s.code.allocator(), code.names.len);
            try s.extensions.append(g.gpa, l);
            s.names.appendSliceAssumeCapacity(code.names);
            s.identity = identity;
            kept = true;
            return .extended;
        }

        /// Goes on with a paused Reload or library replacement, from the
        /// crossing it paused at; it may pause again.
        pub fn resumeWork(g: *Group) !Resumed {
            const work = g.paused_work.?;
            g.paused_work = null;
            switch (work) {
                .causal => |sel| return .{ .causal = try g.finishCausal(sel) },
                .reload => |x| {
                    const result = finishReload(g, x.script, x.fresh, x.keep_mailbox, true) catch |e| {
                        dropFresh(g, x.fresh);
                        return e;
                    };
                    if (result != .paused) dropFresh(g, x.fresh);
                    return .{ .reload = result };
                },
                .replace => |x| return .{ .replace = try finishReplace(g, x.rebuilt, x.next, x.step, x.made, x.libraries, x.keep_mailbox) },
            }
        }

        /// Goes on with a paused Reload or library replacement to deliver its
        /// crossing answer, always clearing `answering_crossing` on exit.
        pub fn resumeWorkAnswering(g: *Group) !Resumed {
            g.answering_crossing = true;
            defer g.answering_crossing = false;
            return resumeWork(g);
        }

        /// Stop-and-reload (chapter 10, Reload): checks the new source and runs
        /// its initialiser, carries Script Variables over if asked, then stops
        /// the Script with reason `reload` and replaces its code and every
        /// extension at once. A refusal leaves the Script unchanged.
        pub fn reload(g: *Group, s: *Script, source: []const u8, carry: bool, keep_mailbox: bool) !ReloadResult {
            try g.checkWorker();
            try g.checkAdmission();
            if (g.fatal) {
                refuseWorkerWithCode(g, .{ .reload = .{ .script = s, .source = source, .carry = carry, .keep_mailbox = keep_mailbox } }, "effect state unknown");
                return error.EffectStateUnknown;
            }
            const fresh = try newCode(g, s);
            // A paused Reload keeps its built code until it resumes.
            var owned = true;
            defer if (owned) dropFresh(g, fresh);
            const ca = fresh.code.allocator();
            fresh.source = try ca.dupe(u8, source);
            var parsed = try parseCode(g, ca, fresh.source);
            defer parsed.deinit();
            fresh.imports = parsed.imports;
            fresh.identity = codeIdentity(s.name, source, .script, fresh.imports);
            g.flushChargeRefusals();
            if (g.trace) |out| {
                out.print("> reload {s} carry={s}", .{ s.name, if (carry) "yes" else "no" }) catch {};
                if (keep_mailbox) out.writeAll(" mailbox=keep") catch {};
                out.writeAll(" source=") catch {};
                display.writeSource(out, source) catch {};
                out.print(" identity={x}\n", .{fresh.identity}) catch {};
            }
            if (!try buildCode(g, s, fresh, &parsed, &.{}, false)) return .refused;
            if (carry) try carryOver(g, s, fresh);
            if (carriedState(g, s, fresh, keep_mailbox) > s.limits.persistent_state) {
                g.write("refused code=\"state too large\"\n", .{});
                return .state_too_large;
            }
            // Checked, its termination may pause: the built code waits with it.
            const result = try finishReload(g, s, fresh, keep_mailbox, false);
            if (result == .paused) owned = false;
            return result;
        }

        /// A checked Reload's termination and replacement. Paused at a
        /// lifecycle crossing, it keeps `fresh` in `paused_work`; otherwise
        /// `fresh` is the caller's to drop.
        pub fn finishReload(g: *Group, s: *Script, fresh: *Script, keep_mailbox: bool, resuming: bool) !ReloadResult {
            g.reworking = true;
            defer g.reworking = false;
            // Stop is sticky, but each accepted Reload releases all kept Grants,
            // even when no Runs remain to stop. On resume the release is done.
            if (!resuming and s.stopped != null) try g.releaseScriptGrants(s, .reload);
            const replaced = replaceCode(g, s, fresh, keep_mailbox, "reload") catch |e| {
                if (e != error.Deferred) return e;
                g.paused_work = .{ .reload = .{ .script = s, .fresh = fresh, .keep_mailbox = keep_mailbox } };
                return .paused;
            };
            return if (replaced) .reloaded else .stopped;
        }

        /// A detached Script for building new code for `s`: its name, Grants,
        /// objects and limits, and a new generation.
        pub fn newCode(g: *Group, s: *Script) !*Script {
            const fresh = try g.gpa.create(Script);
            g.generations += 1;
            fresh.* = .{ .name = s.name, .identity = undefined, .arena = undefined, .code = .init(g.gpa), .unit = undefined, .variables = &.{}, .definitions = &.{}, .grants = s.grants, .owner = s.owner, .objects = s.objects, .limits = s.limits, .effects = s.effects, .forbid_suspension = s.forbid_suspension, .generation = g.generations };
            fresh.unit.values = &.{};
            return fresh;
        }

        /// Releases a detached Script and whatever code it still holds.
        pub fn dropFresh(g: *Group, fresh: *Script) void {
            releaseAll(fresh.variables, g.gpa);
            releaseAll(fresh.definitions, g.gpa);
            dropCode(g, fresh);
            g.gpa.destroy(fresh);
        }

        /// Checks and lowers a detached Script's source, against the Script's
        /// kept Grants, objects and owner, runs its initialiser, and adds each
        /// of `extensions` in order: false, its diagnostics written, if any
        /// refuses.
        /// A variables-only restore checks against its revoked Grants too, which
        /// still bind their names.
        pub fn buildCode(g: *Group, s: *Script, fresh: *Script, parsed: *Parsed, extensions: []const []const u8, revoked: bool) !bool {
            const ca = fresh.code.allocator();
            const pa = parsed.arena.allocator();
            var context = try codeContext(g, pa, .{ .forbid_suspension = s.forbid_suspension }, s.objects, s.owner);
            context.grants = try keptView(pa, s.grants, revoked);
            var refused: usize = 0;
            const code = try lowerCode(g, ca, s.name, s.name, parsed, context, s.limits.pattern_size, &refused) orelse return false;
            fresh.unit = code.unit;
            try fresh.names.appendSlice(ca, code.names);
            fresh.variables = try newValues(g, fresh.unit.variables.len, &.{}, &.{});
            fresh.definitions = try newValues(g, fresh.unit.definitions.len, fresh.unit.definitions, fresh.imports);
            if (!try initialise(g, fresh, null, s.name)) return false;
            for (extensions) |x| if (try addExtension(g, fresh, x, if (revoked) .rebuild_restored else .rebuild) != .extended) return false;
            return true;
        }

        /// Compiles a restored Script's source and extensions as they were
        /// first compiled, against all its Grants, without running an
        /// initialiser or writing the Trace: false if any no longer compiles.
        pub fn compileSaved(g: *Group, s: *Script, extensions: []const []const u8) !bool {
            const trace = g.trace;
            g.trace = null;
            defer g.trace = trace;
            const ca = s.code.allocator();
            var parsed = try parseCode(g, ca, s.source);
            defer parsed.deinit();
            s.imports = parsed.imports;
            s.identity = codeIdentity(s.name, s.source, .script, s.imports);
            const pa = parsed.arena.allocator();
            var context = try codeContext(g, pa, .{ .forbid_suspension = s.forbid_suspension }, s.objects, s.owner);
            context.grants = try keptView(pa, s.grants, true);
            var refused: usize = 0;
            const code = try lowerCode(g, ca, s.name, s.name, &parsed, context, s.limits.pattern_size, &refused) orelse return false;
            s.unit = code.unit;
            try s.names.appendSlice(ca, code.names);
            for (extensions) |x| if (try addExtension(g, s, x, .restore) != .extended) return false;
            return true;
        }

        /// Carries each Script Variable both codes declare over by name, from
        /// the Script's prospective post-rollback view: a Run stopped in the
        /// middle of its Segment gives back its Segment's base.
        pub fn carryOver(g: *Group, s: *Script, fresh: *Script) !void {
            const view = try g.gpa.dupe(*Value, s.variables);
            defer g.gpa.free(view);
            var runs: std.ArrayList(*Run) = .empty;
            defer runs.deinit(g.gpa);
            try runs.appendSlice(g.gpa, s.live.items);
            sorting.stable(*Run, runs.items, {}, struct {
                fn less(_: void, x: *Run, y: *Run) bool {
                    return runNumber(x.id) < runNumber(y.id);
                }
            }.less);
            for (runs.items) |r| if (run_lifecycle.continuing(r)) if (r.segment_base) |base| {
                @memcpy(view[0..base.len], base);
            };
            for (fresh.variableNames(), fresh.variables) |name, *v| {
                for (s.variableNames(), view) |old, x| if (std.mem.eql(u8, old, name)) {
                    v.*.release();
                    v.* = x.retain();
                    break;
                };
            }
        }

        /// The Persistent State the Script would keep with the new code's
        /// Script Variables, and its mailbox if it keeps it.
        pub fn carriedState(g: *Group, s: *Script, fresh: *Script, keep_mailbox: bool) u64 {
            _ = g;
            var total: u64 = 0;
            for (fresh.variables) |v| total += costs.size(v);
            if (keep_mailbox) total += mailboxState(s);
            return total;
        }

        /// The Persistent State a Script's mailbox holds: each queued message
        /// at its logical size.
        pub fn mailboxState(s: *const Script) u64 {
            var total: u64 = 0;
            for (s.work.items) |w| switch (w) {
                .message => |d| {
                    var contents: u64 = 0;
                    for (d.args) |v| contents += costs.size(v);
                    if (d.function) |f| contents += costs.size(f);
                    total += 32 + contents;
                },
                .run => {},
            };
            return total;
        }

        /// Stops the Script with reason `reload` and puts the new code and
        /// Script Variables in place of the old, all at once: false if the stop
        /// stopped the Group, which prevents replacing it.
        pub fn replaceCode(g: *Group, s: *Script, fresh: *Script, keep_mailbox: bool, discard: []const u8) !bool {
            // A stopped Script has nothing left to stop; Reload isn't sticky, so
            // it takes new messages after.
            if (s.stopped == null) try g.stopScript(s, "reload", null, .{ .keep_mailbox = keep_mailbox, .release = .reload, .discard = discard });
            if (g.release_pause) return error.Deferred;
            // A stop that left an effect's state unknown stopped the Group, and
            // prevents replacing it. Made again after a pause, this finishes
            // stopping any Script whose stop paused.
            if (g.fatal) {
                for (g.scripts.items) |x| try g.stopScript(x, "effect state unknown", null, .{});
                return false;
            }
            if (s.stopped) |reason| {
                g.gpa.free(reason);
                s.stopped = null;
            }
            installCode(g, s, fresh);
            return true;
        }

        /// Move checked code into the original Script. Ordinary Reload has
        /// finished stopping it. Batch Reload has proved there is no Run to
        /// stop and keeps the mailbox. Neither path can fail during the move.
        pub fn installCode(g: *Group, s: *Script, fresh: *Script) void {
            // The revoked Grants the new code was checked without go.
            var kept: usize = 0;
            for (s.grants) |sg| if (!sg.revoked or sg.disabled) {
                s.grants[kept] = sg;
                kept += 1;
            };
            s.grants = s.grants[0..kept];
            releaseAll(s.variables, g.gpa);
            releaseAll(s.definitions, g.gpa);
            dropCode(g, s);
            s.code = fresh.code;
            s.source = fresh.source;
            s.unit = fresh.unit;
            s.imports = fresh.imports;
            s.extensions = fresh.extensions;
            s.names = fresh.names;
            s.variables = fresh.variables;
            s.definitions = fresh.definitions;
            s.library_definitions = fresh.library_definitions;
            s.identity = fresh.identity;
            s.generation = fresh.generation;
            // The detached Script holds nothing now.
            fresh.code = .init(g.gpa);
            fresh.unit.values = &.{};
            fresh.extensions = .empty;
            fresh.variables = &.{};
            fresh.definitions = &.{};
            fresh.library_definitions = .empty;
        }

        /// Replaces a Library the Group holds (chapter 7): recompiles every
        /// Library that imports it, directly or through another, from the source
        /// the Group holds, then stop-and-reloads every Script that imports any
        /// of them, its extensions too, in load order, as one Host Input. If any
        /// fails, nothing changes. `compiler` makes the recompiled Libraries,
        /// which outlive the Group. With `keep_mailbox`, every reloaded Script
        /// keeps its mailbox, as a Reload's does, and it counts toward the cap.
        pub fn replaceLibrary(g: *Group, l: *Library, carry: bool, keep_mailbox: bool, compiler: Allocator) !ReplaceResult {
            try g.checkCodeChange();
            g.flushChargeRefusals();
            if (g.trace) |out| {
                out.print("> replace-library {s} carry={s}", .{ l.name, if (carry) "yes" else "no" }) catch {};
                if (keep_mailbox) out.writeAll(" mailbox=keep") catch {};
                out.writeAll(" source=") catch {};
                display.writeSource(out, l.source) catch {};
                out.print(" identity={x}\n", .{l.identity}) catch {};
            }
            const at = for (g.libraries.items, 0..) |x, i| {
                if (std.mem.eql(u8, x.name, l.name)) break i;
            } else return .unknown_library;
            // The Group's Libraries with the replacements in place.
            const given = try g.gpa.dupe(*Library, g.libraries.items);
            var owns_given = true;
            defer if (owns_given) g.gpa.free(given);
            const old = try g.gpa.dupe(*Library, g.libraries.items);
            defer g.gpa.free(old);
            given[at] = l;
            var made: std.ArrayList(*Library) = .empty;
            errdefer {
                for (made.items) |x| x.destroy();
                made.deinit(g.gpa);
            }
            // Libraries are held only after what they import, so one pass in
            // order recompiles each dependant after its imports.
            var failed = false;
            for (old, 0..) |x, i| {
                if (i == at) continue;
                if (!changed(x.imports, old, given)) continue;
                const compiled = try compileLibrary(compiler, x.name, x.version, x.source, given, x.declarations);
                switch (compiled) {
                    .library => |y| {
                        try made.append(g.gpa, y);
                        given[i] = y;
                    },
                    .refused => |diags| {
                        defer compiler.free(diags);
                        for (diags) |d| g.write("diag {s} code=\"{s}\" pos={d}:{d} end={d}:{d}\n", .{ x.name, d.code, d.line, d.column, d.end_line, d.end_column });
                        failed = true;
                    },
                }
            }
            if (failed) {
                for (made.items) |x| x.destroy();
                made.deinit(g.gpa);
                return .refused;
            }
            // Each importing Script is rebuilt against them, its extensions too.
            var rebuilt: std.ArrayList(Rebuilt) = .empty;
            defer {
                for (rebuilt.items) |x| dropFresh(g, x.fresh);
                rebuilt.deinit(g.gpa);
            }
            const outcome: ?ReplaceResult = blk: {
                @memcpy(g.libraries.items, given);
                defer @memcpy(g.libraries.items, old);
                for (g.scripts.items) |s| {
                    const uses = changed(s.imports, old, given) or for (s.extensions.items) |x| {
                        if (changed(x.imports, old, given)) break true;
                    } else false;
                    if (!uses) continue;
                    const fresh = try newCode(g, s);
                    rebuilt.append(g.gpa, .{ .script = s, .fresh = fresh }) catch |e| {
                        dropFresh(g, fresh);
                        return e;
                    };
                    const ca = fresh.code.allocator();
                    fresh.source = try ca.dupe(u8, s.source);
                    var parsed = try parseCode(g, ca, fresh.source);
                    defer parsed.deinit();
                    fresh.imports = parsed.imports;
                    const sources = try ca.alloc([]const u8, s.extensions.items.len);
                    for (s.extensions.items, sources) |x, *src| src.* = try ca.dupe(u8, x.source);
                    if (!try buildCode(g, s, fresh, &parsed, sources, false)) break :blk .refused;
                    fresh.identity = codeIdentity(s.name, s.source, .script, fresh.imports);
                    for (fresh.extensions.items) |x| fresh.identity = extendedIdentity(fresh.identity, x.identity);
                    if (carry) try carryOver(g, s, fresh);
                    if (carriedState(g, s, fresh, keep_mailbox) > s.limits.persistent_state) {
                        g.write("refused code=\"state too large\"\n", .{});
                        break :blk .state_too_large;
                    }
                }
                break :blk null;
            };
            if (outcome) |o| {
                for (made.items) |x| x.destroy();
                made.deinit(g.gpa);
                return o;
            }
            // Checked, the replacements' terminations may pause: the built code
            // and the recompiled Libraries wait with them.
            const owned_made = try made.toOwnedSlice(g.gpa);
            const pending = rebuilt.toOwnedSlice(g.gpa) catch |e| {
                for (owned_made) |x| x.destroy();
                g.gpa.free(owned_made);
                return e;
            };
            owns_given = false;
            return finishReplace(g, pending, 0, .start, owned_made, given, keep_mailbox);
        }

        /// A checked library replacement's terminations and replacements, from
        /// the Script at `from`. Paused at a lifecycle crossing, it keeps its
        /// state in `paused_work`; otherwise it frees `rebuilt` and gives
        /// `made` to the caller.
        pub fn finishReplace(g: *Group, rebuilt: []Rebuilt, from: usize, step: ReplaceStep, made: []*Library, libraries: []*Library, keep_mailbox: bool) !ReplaceResult {
            g.reworking = true;
            defer g.reworking = false;
            var paused = false;
            var published = false;
            defer if (!paused) {
                dropRebuilt(g, rebuilt);
                g.gpa.free(libraries);
                if (!published) {
                    for (made) |l| l.destroy();
                    g.gpa.free(made);
                }
            };
            var i = from;
            // Every affected Script rolls back before any is released or
            // stopped: success, and so the `reload` reason, is known only once
            // all have (chapter 9). Every discarded Call is cancelled first.
            if (step == .start) for (rebuilt) |x| for (x.script.live.items) |r| g.waits.abandonRun(r, .stopped);
            if (step != .stop) {
                while (i < rebuilt.len) : (i += 1) {
                    var runs: std.ArrayList(*Run) = .empty;
                    defer runs.deinit(g.gpa);
                    try runs.appendSlice(g.gpa, rebuilt[i].script.live.items);
                    sorting.stable(*Run, runs.items, {}, struct {
                        fn less(_: void, x: *Run, y: *Run) bool {
                            return runNumber(x.id) < runNumber(y.id);
                        }
                    }.less);
                    for (runs.items) |r| g.cleanupLifecycle(r, .stopped) catch {
                        g.paused_work = .{ .replace = .{ .rebuilt = rebuilt, .next = i, .step = .rollback, .made = made, .libraries = libraries, .keep_mailbox = keep_mailbox } };
                        paused = true;
                        return .paused;
                    };
                }
                i = 0;
            }
            while (i < rebuilt.len) : (i += 1) {
                const x = rebuilt[i];
                // Terminate every old Script before publishing any new code.
                // A fatal stop may itself pause while cleaning up other Scripts.
                g.stopScript(x.script, "reload", null, .{ .keep_mailbox = keep_mailbox, .release = .reload, .discard = "library replacement" }) catch |e| {
                    if (e == error.Deferred) {
                        g.paused_work = .{ .replace = .{ .rebuilt = rebuilt, .next = i, .step = .stop, .made = made, .libraries = libraries, .keep_mailbox = keep_mailbox } };
                        paused = true;
                        return .paused;
                    }
                    return e;
                };
                // A Grant release hook waits for the Host before the next
                // Script stops, and before any code is published.
                if (g.release_pause) {
                    g.paused_work = .{ .replace = .{ .rebuilt = rebuilt, .next = i + 1, .step = .stop, .made = made, .libraries = libraries, .keep_mailbox = keep_mailbox } };
                    paused = true;
                    return .paused;
                }
                if (g.fatal) break;
            }
            if (g.fatal) {
                for (g.scripts.items) |s| g.stopScript(s, "effect state unknown", null, .{}) catch |e| {
                    if (e == error.Deferred) {
                        g.paused_work = .{ .replace = .{ .rebuilt = rebuilt, .next = i, .step = .stop, .made = made, .libraries = libraries, .keep_mailbox = keep_mailbox } };
                        paused = true;
                        return .paused;
                    }
                    return e;
                };
                return .stopped;
            }
            @memcpy(g.libraries.items, libraries);
            for (rebuilt) |x| {
                const replaced = try replaceCode(g, x.script, x.fresh, false, "library replacement");
                std.debug.assert(replaced);
            }
            published = true;
            return .{ .replaced = made };
        }

        pub fn dropRebuilt(g: *Group, rebuilt: []Rebuilt) void {
            for (rebuilt) |x| dropFresh(g, x.fresh);
            g.gpa.free(rebuilt);
        }

        /// `n` Script values: Nothing, or for a definition named
        /// `<library>:<name>`, that imported Constant's value. All or none.
        pub fn newValues(g: *Group, n: usize, names: []const []const u8, imports: []const *Library) ![]*Value {
            const out = try g.gpa.alloc(*Value, n);
            var made: usize = 0;
            errdefer {
                for (out[0..made]) |v| v.release();
                g.gpa.free(out);
            }
            for (out, 0..) |*v, i| {
                v.* = (if (i < names.len) try importedDefinition(imports, names[i]) else null) orelse try nothing(g.gpa);
                made += 1;
            }
            return out;
        }

        /// Checks the `needs` of every Library a Script imports, directly or
        /// through another, against its Grants, reporting at each `use` line:
        /// one `missing grant` per distinct Operation, and each other problem
        /// per call.
        pub fn libraryNeeds(g: *Group, a: Allocator, t: *const ast.Tree, grants: []const check.Grant, out: *std.ArrayList(check.Diagnostic)) !void {
            for (t.declarations) |d| if (d.data == .use) {
                const u = d.data.use;
                const name = t.text(u.library);
                const l = for (g.libraries.items) |x| {
                    if (std.mem.eql(u8, x.name, name)) break x;
                } else stdlibLibrary(name) orelse continue;
                const offset = t.tokens[u.keyword].start;
                var missing: std.ArrayList(check.Need) = .empty;
                const end = lexer.rangeEnd(t.tokens[u.keyword]);
                for (l.needs) |n| {
                    // Every diagnostic the call would get in the Script (#2395).
                    var problems = check.needProblems(n, grants);
                    if (problems.codes.contains(.missing_grant)) {
                        // One per distinct missing Operation.
                        const seen = for (missing.items) |m| {
                            if (std.mem.eql(u8, m.grant, n.grant) and std.mem.eql(u8, m.operation, n.operation)) break true;
                        } else false;
                        if (seen) problems.codes.remove(.missing_grant) else try missing.append(a, n);
                    }
                    const codes = try a.alloc(check.Code, problems.count());
                    for (problems.each(codes)) |code| {
                        const message = try std.fmt.allocPrint(a, "{s}: {s}.{s} at {s}:{d}:{d}", .{ code.spelling(), n.grant, n.operation, n.unit, n.site_line, n.site_column });
                        try out.append(a, .{ .code = code, .offset = offset, .end = end, .message = message });
                    }
                }
            };
        }

        pub fn refuseWorker(g: *Group, input: WorkerInput) void {
            refuseWorkerWithCode(g, input, "reentrant call");
        }

        /// Early API validation still records the attempted Host Input.
        pub fn refuseWorkerWithCode(g: *Group, input: WorkerInput, code: []const u8) void {
            const out = g.trace orelse return;
            var arena: std.heap.ArenaAllocator = .init(g.gpa);
            defer arena.deinit();
            const a = arena.allocator();
            switch (input) {
                .pump => |p| {
                    const shown = model.dates.string(a, model.dates.fields(p.now), true) catch return;
                    out.print("> pump clock={s}", .{shown}) catch {};
                    if (p.slice > 0) out.print(" fuel-slice={d}", .{p.slice}) catch {};
                    if (p.cap > 0) out.print(" fuel-cap={d}", .{p.cap}) catch {};
                },
                .inspect => out.writeAll("> vars") catch {},
                .counters => |name| out.print("> counters {s}", .{name}) catch {},
                .load => |l| {
                    var parsed = parseCode(g, a, l.source) catch return;
                    defer parsed.deinit();
                    out.print("> load {s} identity={x}", .{ l.name, codeIdentity(l.name, l.source, .script, parsed.imports) }) catch {};
                },
                .reload => |r| {
                    var parsed = parseCode(g, a, r.source) catch return;
                    defer parsed.deinit();
                    out.print("> reload {s} carry={s}", .{ r.script.name, if (r.carry) "yes" else "no" }) catch {};
                    if (r.keep_mailbox) out.writeAll(" mailbox=keep") catch {};
                    out.writeAll(" source=") catch {};
                    display.writeSource(out, r.source) catch {};
                    out.print(" identity={x}", .{codeIdentity(r.script.name, r.source, .script, parsed.imports)}) catch {};
                },
                .extend => |e| {
                    var parsed = parseCode(g, a, e.source) catch return;
                    defer parsed.deinit();
                    out.print("> extend {s} source=", .{e.script.name}) catch {};
                    display.writeSource(out, e.source) catch {};
                    out.print(" identity={x}", .{extendedIdentity(e.script.identity, codeIdentity(e.script.name, e.source, .extension, parsed.imports))}) catch {};
                },
                .add_library => |l| out.print("> add-library {s} identity={x}", .{ l.name, l.identity }) catch {},
                .replace_library => |r| {
                    out.print("> replace-library {s} carry={s}", .{ r.library.name, if (r.carry) "yes" else "no" }) catch {};
                    if (r.keep_mailbox) out.writeAll(" mailbox=keep") catch {};
                    out.writeAll(" source=") catch {};
                    display.writeSource(out, r.library.source) catch {};
                    out.print(" identity={x}", .{r.library.identity}) catch {};
                },
            }
            out.print("\nrefused code=\"{s}\"\n", .{code}) catch {};
        }

        /// Registers a compiled Library with the Group, writing the
        /// `add-library` input and any refusal: a stdlib name is `reserved
        /// name`, a name the Group holds `name reused`, and an import the Group
        /// doesn't hold with the same identity `library mismatch`.
        pub fn addLibrary(g: *Group, l: *Library) !void {
            try g.checkWorker();
            try g.checkAdmission();
            g.flushChargeRefusals();
            g.write("> add-library {s} identity={x}\n", .{ l.name, l.identity });
            const refusal: ?[]const u8 = blk: {
                for (stdlib_sources) |src| if (std.mem.eql(u8, src.name, l.name)) break :blk "reserved name";
                for (g.libraries.items) |x| if (std.mem.eql(u8, x.name, l.name)) break :blk "name reused";
                for (l.imports) |im| {
                    if (im.stdlib) continue;
                    const held = for (g.libraries.items) |x| {
                        if (x == im or std.mem.eql(u8, &x.identity, &im.identity)) break true;
                    } else false;
                    if (!held) break :blk "library mismatch";
                }
                break :blk null;
            };
            if (refusal) |code| {
                g.write("refused code=\"{s}\"\n", .{code});
                if (std.mem.eql(u8, code, "reserved name")) return error.ReservedName;
                if (std.mem.eql(u8, code, "name reused")) return error.NameReused;
                return error.LibraryMismatch;
            }
            try g.libraries.append(g.gpa, l);
        }

        /// The Object Kinds the checker sees through a Script's objects.
        const KindsView = struct {
            objects: []const NamedObject,
            owner: ?*objects.Object,

            fn writable(context: *const anyopaque, kind: []const u8, key: []const u8) ?bool {
                const v: *const KindsView = @ptrCast(@alignCast(context));
                if (v.owner) |o| if (std.mem.eql(u8, o.kind.name, kind)) return o.kind.writable(key);
                for (v.objects) |o| if (std.mem.eql(u8, o.object.kind.name, kind)) return o.object.kind.writable(key);
                return null;
            }
        };
    };
}
