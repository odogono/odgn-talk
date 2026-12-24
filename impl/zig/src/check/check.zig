//! The checker: chapter 2's load-time diagnostics over a parsed unit, and the
//! name resolution and locals the lowering reads. Each rule is stated in the
//! chapter that owns it; `diagnostics.toml` gives its code and position.
//! Every diagnostic is reported, ordered by position and then by the order of
//! the codes in the catalogue.
const std = @import("std");
const sorting = @import("../sort.zig");
const Allocator = std.mem.Allocator;
const ast = @import("../syntax/ast.zig");
const lexer = @import("../syntax/lexer.zig");
const catalogue = @import("../generated/diagnostics.zig").diagnostics;
const stdlib = @import("../generated/stdlib.zig").stdlib;
const grammar = @import("../generated/grammar.zig").grammar;
const units_table = @import("../generated/units.zig");
const unicode = @import("../unicode/unicode.zig");
const Tok = ast.Tok;
const Expr = ast.Expr;
const Pattern = ast.Pattern;
const Stmt = ast.Stmt;

/// The load-time diagnostics, in `diagnostics.toml`'s order.
pub const Code = enum {
    unknown_name,
    not_a_value,
    name_clash,
    duplicate_name,
    duplicate_offer,
    not_in_recovery,
    leaves_recovery_catch,
    duplicate_key,
    unknown_kind,
    bad_shape,
    no_conversion,
    bad_number,
    pattern_too_large,
    wrong_argument_count,
    wrong_argument,
    wrong_labels,
    wrong_ask_word,
    unknown_operation,
    wrong_mode,
    missing_and_wait,
    needless_and_wait,
    cant_suspend_here,
    unknown_import,
    import_cycle,
    missing_grant,
    not_in_a_library,
    not_in_a_script,
    not_in_a_lambda,
    not_in_a_guard,
    not_in_a_whose,
    not_in_a_join,
    empty_join,
    not_in_a_timeout,
    empty_timeout,
    leaves_finally,
    outside_a_loop,
    veto_outside_a_decision,
    after_a_suspension,
    wrong_message,
    negated_shape,
    bad_suffixes,
    cant_write,
    not_a_property,
    not_constant,
    default_order,
    bad_default,
    initialiser_failed,
    nothing_to_fold,
    no_item_chunk,
    capture_in_repetition,
    rest_not_last,
    bits_not_whole_bytes,
    bad_position,

    pub fn spelling(self: Code) []const u8 {
        return catalogue.diagnostic[@backingInt(self)].code;
    }
};

comptime {
    @setEvalBranchQuota(100_000);
    if (catalogue.diagnostic.len != std.enums.values(Code).len) @compileError("diagnostics.toml and Code differ");
    for (catalogue.diagnostic, std.enums.values(Code)) |d, c| {
        var name: [d.code.len]u8 = undefined;
        var n: usize = 0;
        for (d.code) |ch| switch (ch) {
            '\'' => {},
            ' ' => {
                name[n] = '_';
                n += 1;
            },
            else => {
                name[n] = ch;
                n += 1;
            },
        };
        if (!std.mem.eql(u8, name[0..n], @tagName(c))) @compileError("diagnostics.toml order differs at " ++ d.code);
    }
}

/// A range in a unit's source, by line and column, its end exclusive.
pub const Span = struct { start: lexer.Lines.Position, end: lexer.Lines.Position };

pub const Diagnostic = struct {
    code: Code,
    offset: usize = 0,
    /// The exclusive end of its range, the token it is reported at
    /// (chapter 2, Syntax errors): `offset` itself where it is empty.
    end: usize = 0,
    /// An `unknown name` inside a Whose Clause condition: only its first
    /// token is a Whose Key, so this was probably meant as `it's <name>`
    /// (ADR 0074). The Name's token.
    whose_name: ?ast.Tok = null,
    /// An inherited veto keeps its position and range in the defining code
    /// unit.
    inherited: ?Span = null,
    /// A `use` line's diagnostic for an imported Library's call names that
    /// call's site: its message, whose wording is outside parity (chapter 7).
    message: ?[]const u8 = null,

    /// At token `t` of `tree`, with its range.
    pub fn at(code: Code, tree: *const ast.Tree, t: Tok) Diagnostic {
        const token = tree.tokens[t];
        return .{ .code = code, .offset = token.start, .end = lexer.rangeEnd(token) };
    }

    pub fn position(d: Diagnostic, lines: *lexer.Lines) lexer.Lines.Position {
        return if (d.inherited) |x| x.start else lines.position(d.offset);
    }

    /// The exclusive end of its range.
    pub fn endPosition(d: Diagnostic, lines: *lexer.Lines) lexer.Lines.Position {
        return if (d.inherited) |x| x.end else lines.position(d.end);
    }

    pub fn lessThan(lines: *lexer.Lines, x: Diagnostic, y: Diagnostic) bool {
        const a = x.position(lines);
        const b = y.position(lines);
        if (a.line != b.line) return a.line < b.line;
        if (a.column != b.column) return a.column < b.column;
        return @backingInt(x.code) < @backingInt(y.code);
    }
};

/// What the Host and the Group tell the loader.
pub const Context = struct {
    /// Checking a Library rather than a Script.
    library: bool = false,
    /// The well-known objects the Host binds.
    objects: []const Object = &.{},
    /// The Script's Grants. Null when the checker isn't told them, as in a
    /// syntax-only check: then Capability calls aren't checked.
    grants: ?[]const Grant = null,
    /// The Libraries the Group holds, besides the stdlib's.
    libraries: []const Library = &.{},
    /// The Object Kind of the object the Script owns, which `me` is.
    owner: ?[]const u8 = null,
    /// Whether `key` of an Object Kind can be set; null when it isn't known.
    writable: ?Writable = null,
    /// For a Script's extension: the names the Script already has, which
    /// resolve as its own Script Variables or as imports (chapter 8, Code
    /// units).
    inherited: []const Inherited = &.{},
    /// Whether to give each body's `roots`, which only a Session Host
    /// needs.
    collect_roots: bool = false,
    /// A Script loaded with `forbidSuspension`: every possible Suspension
    /// Point is refused, as in a `finally` block (ADR 0178).
    forbid_suspension: bool = false,
};

/// A name an extension inherits: a Script Variable, or a Constant, function
/// or Handler linked from the code unit `unit` that declares it, `@<unit>`,
/// or from the Library a `use` line imported it from.
pub const Inherited = struct {
    /// The name the Script uses.
    name: []const u8,
    variable: bool = false,
    unit: []const u8 = "",
    /// What the unit exports it as: its own name there, kind and arity.
    export_: Export = .{ .name = "", .kind = .function },
};

pub const Writable = struct {
    context: *const anyopaque,
    call: *const fn (context: *const anyopaque, kind: []const u8, key: []const u8) ?bool,
};

pub const Object = struct { name: []const u8, kind: []const u8 };

pub const Mode = enum { immediate, suspending, fire_and_forget };

pub const Operation = struct {
    name: []const u8,
    mode: Mode,
    required: usize,
    total: usize,
    /// Whether the argument at an index takes a literal; null when the
    /// Shapes aren't known.
    accepts: ?Accepts = null,
    /// Also callable as a Host Command, by its name alone (ADR 0094).
    command: bool = false,
    /// Its Argument Labels, one for each argument after the first, or none
    /// (ADR 0115).
    labels: []const []const u8 = &.{},
    /// Whether its Ask Word is `for` rather than `to` (ADR 0185).
    ask_for: bool = false,

    /// The declared position of each argument of a call writing these
    /// labels, into `out` (one more than `labels`). A labelled call writes
    /// the declared labels in order and may leave out an Optional argument
    /// with its label: each label takes the first declared position after
    /// the previous argument's with that word (ADR 0115, ADR 0160). Null
    /// when they match, or else the index of the first label that doesn't:
    /// one with no such position, or one that skips a required argument.
    pub fn labelPositions(o: Operation, labels: []const []const u8, out: []usize) ?usize {
        out[0] = 0;
        for (labels, 0..) |l, i| {
            const previous = out[i];
            const at = for (o.labels[@min(previous, o.labels.len)..], previous..) |d, j| {
                if (std.mem.eql(u8, d, l)) break j;
            } else return i;
            // Skipped positions previous + 1 .. at are left out; each must
            // be Optional.
            if (at > previous and previous + 1 < o.required) return i;
            out[i + 1] = at + 1;
        }
        return null;
    }

    /// Like `labelPositions`, with no positions kept.
    pub fn wrongLabel(o: Operation, labels: []const []const u8) ?usize {
        var buf: [16]usize = undefined;
        if (labels.len + 1 > buf.len) return 0;
        return o.labelPositions(labels, buf[0 .. labels.len + 1]);
    }

    /// The argument count a call writing `args` arguments and these labels
    /// passes: those its labels leave out count (ADR 0160). Labels that
    /// don't match count as written.
    pub fn passedCount(o: Operation, args: usize, labels: []const []const u8) usize {
        if (labels.len == 0 or labels.len + 1 != args) return args;
        var buf: [16]usize = undefined;
        if (args > buf.len) return args;
        if (o.labelPositions(labels, buf[0..args]) != null) return args;
        return buf[args - 1] + 1;
    }

    /// Each argument's declared position, in `buf`, for a labelled call
    /// whose labels match; null when each is at its own index.
    pub fn positionsOf(o: Operation, args: usize, labels: []const []const u8, buf: *[16]usize) ?[]const usize {
        if (labels.len == 0 or labels.len + 1 != args or args > buf.len) return null;
        if (o.labelPositions(labels, buf[0..args]) != null) return null;
        return buf[0..args];
    }

    /// Whether it is a Host Command whose spellings include `selector`: its
    /// name, for a call with no labels, and its name and each set of its
    /// labels a call may write, leaving out only Optional arguments, as a
    /// Selector, `move:to:` (ADR 0115, ADR 0160).
    pub fn spells(o: Operation, name: []const u8, labels: []const []const u8) bool {
        if (!o.command or !std.mem.eql(u8, o.name, name)) return false;
        if (labels.len == 0) return true;
        if (o.wrongLabel(labels) != null) return false;
        const n = o.passedCount(labels.len + 1, labels);
        return n >= o.required and n <= o.total;
    }
};

/// A literal argument, as the loader sees it: its kind, scalar literal value,
/// a Quantity's Unit, or a map's keys (ADR 0191).
pub const Literal = union(enum) {
    number: struct { neg: bool, raw: []const u8 },
    text: []const u8,
    boolean: bool,
    nothing,
    quantity: struct { neg: bool, raw: []const u8, unit: []const u8 },
    list,
    map: []const []const u8,
    /// A map literal with a spread: a map whose keys are only known at run
    /// time, so only its kind is checked (ADR 0189).
    open_map,
};

pub const Accepts = struct {
    context: *const anyopaque,
    call: *const fn (context: *const anyopaque, index: usize, literal: Literal) bool,
};

pub const Grant = struct { name: []const u8, operations: []const Operation };

pub const Export = struct {
    name: []const u8,
    kind: enum { function, constant, handler },
    /// A Constant declared with `shape`, which `is a` may name (ADR 0168).
    shape: bool = false,
    /// For a function: its parameters without defaults, and all of them.
    required: usize = 0,
    total: usize = 0,
    may_suspend: bool = false,
    /// A local call cannot enter a Handler containing these vetoes. Retain
    /// their ranges after its syntax tree is released, for later Extend.
    vetoes: []const Span = &.{},
};

pub const Library = struct { name: []const u8, exports: []const Export };

/// What a Name refers to (chapter 4, Resolving a name).
pub const Ref = union(enum) {
    /// A local of the body, its parameters included.
    local,
    /// A local of an enclosing body, captured by a Lambda.
    captured,
    variable: u32,
    /// The unit's own Constant, by declaration.
    constant: u32,
    /// A name imported by a `use` line, by declaration.
    imported: u32,
    /// The unit's own function, by declaration.
    function: u32,
    /// A Handler of the unit, by its first clause's declaration.
    handler: u32,
    object: u32,
    builtin_constant: u32,
    builtin_function: u32,
    /// A Script, as a `send`'s receiver or a `wait for`'s `from`.
    script,
};

pub const BodyKind = enum { init, function, handler, fallback, lambda };

pub const Body = struct {
    kind: BodyKind,
    /// The declaration, or for a Lambda its expression.
    declaration: ?u32,
    lambda: ?*const Expr,
    /// The body's locals other than its parameters, in the order their first
    /// binding sites appear.
    locals: []const []const u8,
    /// Each local's first binding site, parallel to `locals`.
    binding: []const Tok = &.{},
    /// A Lambda's captures, in the order its code first names them.
    captures: []const []const u8,
    may_suspend: bool,
};

/// A Capability call a unit makes, for a Library's `needs` (chapter 7,
/// Grants and `needs`): the Grant name as written, the Operation, its form
/// and its arguments.
pub const Need = struct {
    grant: []const u8,
    operation: []const u8,
    ask: bool,
    line: bool,
    waits: bool,
    args: usize,
    literals: []const ?Literal,
    /// The Argument Labels the call writes, or none (ADR 0115).
    labels: []const []const u8 = &.{},
    /// The Ask Word an `ask` writes; none for a `tell`, a `tell` block's
    /// line or a Host Command (ADR 0185).
    ask_word: AskWord = .none,
    /// Whether it writes a Result Target.
    into: bool = false,
    /// Where it is: the source offset of its `ask`, `tell`, line or
    /// command name, and once its Library holds it, that Library's name and
    /// the offset's line and column, which a `use` line's diagnostic names
    /// (chapter 7).
    offset: usize = 0,
    unit: []const u8 = "",
    site_line: u32 = 0,
    site_column: u32 = 0,
};

pub const AskWord = enum { none, to, @"for" };

/// Whether an `ask` of a declared Operation writes the other Ask Word than
/// the one it declares (ADR 0185). A fire-and-forget Operation has none, so
/// asking one is only `wrong mode`.
pub fn wrongAskWord(word: AskWord, o: Operation) bool {
    if (word == .none or o.mode == .fire_and_forget) return false;
    return (word == .@"for") != o.ask_for;
}

/// What a Script's Grants make of one of a Library's calls: its codes, and
/// how many of its literal arguments break their Shapes, each of which is
/// a `wrong argument` of its own.
pub const Problems = struct {
    codes: std.EnumSet(Code) = .empty,
    wrong_arguments: usize = 0,

    /// Each diagnostic once, in the catalogue's order.
    pub fn each(p: Problems, out: []Code) []Code {
        var len: usize = 0;
        var it = p.codes.iterator();
        while (it.next()) |code| {
            const times = if (code == .wrong_argument) p.wrong_arguments else 1;
            for (0..times) |_| {
                out[len] = code;
                len += 1;
            }
        }
        return out[0..len];
    }

    pub fn count(p: Problems) usize {
        return p.codes.count() - @intFromBool(p.codes.contains(.wrong_argument)) + p.wrong_arguments;
    }
};

/// What a Script's Grants make of one of its Libraries' calls, as the
/// checker would of the Script's own: every diagnostic, and none when it is
/// fine. Each rule is its own, so a call that breaks its mode is still
/// checked for its arguments (#2395).
pub fn needProblems(n: Need, grants: []const Grant) Problems {
    var problems: Problems = .{};
    const out = &problems.codes;
    const g = for (grants) |g| {
        if (std.mem.eql(u8, g.name, n.grant)) break g;
    } else return .{ .codes = .initOne(.missing_grant) };
    const o = for (g.operations) |o| {
        if (std.mem.eql(u8, o.name, n.operation)) break o;
    } else return .{ .codes = .initOne(.missing_grant) };
    if (wrongAskWord(n.ask_word, o)) out.insert(.wrong_ask_word);
    const passed = o.passedCount(n.args, n.labels);
    if (passed < o.required or passed > o.total) {
        out.insert(.wrong_argument_count);
    } else {
        // The count first, then the labels and Shapes (ADR 0115).
        if (o.wrongLabel(n.labels) != null) out.insert(.wrong_labels);
        var buf: [16]usize = undefined;
        const positions = o.positionsOf(n.args, n.labels, &buf);
        if (o.accepts) |accepts| for (n.literals, 0..) |lit, i| {
            const l = lit orelse continue;
            if (!accepts.call(accepts.context, if (positions) |ps| ps[i] else i, l)) {
                out.insert(.wrong_argument);
                problems.wrong_arguments += 1;
            }
        };
    }
    const ok = if (n.line)
        n.waits == (o.mode == .suspending)
    else if (n.ask)
        (o.mode == .immediate and !n.waits) or (o.mode == .suspending and n.waits)
    else
        o.mode == .fire_and_forget;
    if (!ok or (n.into and o.mode == .fire_and_forget)) out.insert(.wrong_mode);
    return problems;
}

/// A Command Call the checker resolved to a Host Command (ADR 0094): the
/// Grant and Operation it calls, and whether it is called as `tell` (a
/// fire-and-forget one without `and wait`) rather than `ask`.
pub const HostCommand = struct { grant: []const u8, operation: []const u8, told: bool };

pub const Result = struct {
    diagnostics: []const Diagnostic,
    /// Every Capability call, in source order.
    needs: []const Need = &.{},
    /// The Command Calls that are Host Commands, by their name token.
    commands: std.AutoHashMapUnmanaged(Tok, HostCommand) = .empty,
    /// The declared position of each argument of a Capability call or Host
    /// Command whose labels leave out an Optional argument before a later
    /// one, by its Operation or name token (ADR 0160). Every position not
    /// listed is passed as Nothing.
    positions: std.AutoHashMapUnmanaged(Tok, []const usize) = .empty,
    /// Every Name operand, call name and Container root, by token.
    refs: std.AutoHashMapUnmanaged(Tok, Ref),
    bodies: []const Body,
    /// Whether each Handler selector may suspend.
    suspends: std.StringHashMapUnmanaged(bool),
    /// With `collect_roots`: by body, the locals it binds as a Container's
    /// root or by a `replace` Capture, not by a pattern, in the order first
    /// bound, which a Session Entry makes Script Variables (chapter 12).
    roots: std.AutoHashMapUnmanaged(u32, std.ArrayList([]const u8)) = .empty,
};

/// Checks a parsed unit. Everything is allocated in `arena`.
pub fn check(arena: Allocator, tree: *const ast.Tree, context: Context) Allocator.Error!Result {
    return checkWithScratch(arena, arena, tree, context);
}

/// As `check`, with each body's working storage taken from `scratch` and
/// returned as the body finishes (#1411).
pub fn checkWithScratch(arena: Allocator, scratch: Allocator, tree: *const ast.Tree, context: Context) Allocator.Error!Result {
    var c: Checker = .{ .a = arena, .scratch = scratch, .tree = tree, .context = context };
    defer {
        while (c.open.items.len > 0) c.free(c.open.items[c.open.items.len - 1]);
        c.open.deinit(scratch);
        c.freeTables();
    }
    try c.run();
    var lines = try tree.lineIndex(arena);
    sorting.stable(Diagnostic, c.diagnostics.items, &lines, Diagnostic.lessThan);
    // One per construct: the same code at the same position once.
    var out: std.ArrayList(Diagnostic) = .empty;
    for (c.diagnostics.items) |d| {
        if (out.items.len > 0) {
            const prev = out.items[out.items.len - 1];
            const p = prev.position(&lines);
            const q = d.position(&lines);
            if (prev.code == d.code and p.line == q.line and p.column == q.column) continue;
        }
        try out.append(arena, d);
    }
    return .{ .diagnostics = out.items, .needs = c.needs.items, .commands = c.commands, .positions = c.positions, .refs = c.refs, .bodies = c.bodies.items, .suspends = c.suspends, .roots = c.roots };
}

/// What a checked Library exports: every top-level definition that isn't
/// `private`, with each function's arity and whether each Handler may
/// suspend.
pub fn exports(arena: Allocator, tree: *const ast.Tree, result: *const Result) Allocator.Error![]const Export {
    return exportsWithScratch(arena, arena, tree, result);
}

/// Returns exports in `arena`, reclaiming the lookup tables and growing
/// export buffer through `scratch`.
pub fn exportsWithScratch(arena: Allocator, scratch: Allocator, tree: *const ast.Tree, result: *const Result) Allocator.Error![]const Export {
    var out: std.ArrayList(Export) = .empty;
    defer out.deinit(scratch);
    // Selectors can share their first word. Aggregate once, rather than
    // walking every selector and earlier export for every Handler Clause.
    var suspends: std.StringHashMapUnmanaged(bool) = .empty;
    defer suspends.deinit(scratch);
    var it = result.suspends.iterator();
    while (it.next()) |e| {
        const sel = e.key_ptr.*;
        const word = sel[0 .. std.mem.indexOfScalar(u8, sel, ':') orelse sel.len];
        const entry = try suspends.getOrPut(scratch, word);
        if (!entry.found_existing) entry.value_ptr.* = false;
        entry.value_ptr.* = entry.value_ptr.* or e.value_ptr.*;
    }
    var handlers: std.StringHashMapUnmanaged(void) = .empty;
    defer handlers.deinit(scratch);
    var vetoes: std.StringHashMapUnmanaged(std.ArrayList(Span)) = .empty;
    defer {
        var lists = vetoes.valueIterator();
        while (lists.next()) |list| list.deinit(scratch);
        vetoes.deinit(scratch);
    }
    var lines = try tree.lineIndex(scratch);
    defer if (tree.lines == null) lines.deinit(scratch);
    for (tree.declarations) |d| if (d.data == .handler) {
        const h = d.data.handler;
        const entry = try vetoes.getOrPut(scratch, tree.text(h.name));
        if (!entry.found_existing) entry.value_ptr.* = .empty;
        var tokens: std.ArrayList(Tok) = .empty;
        defer tokens.deinit(scratch);
        try vetoTokens(scratch, h.body, &tokens);
        for (tokens.items) |t| {
            const start = lines.position(tree.tokens[t].start);
            try entry.value_ptr.append(scratch, .{ .start = start, .end = lines.position(lexer.rangeEnd(tree.tokens[t])) });
        }
    };
    for (tree.declarations) |d| {
        if (d.private != null) continue;
        switch (d.data) {
            .function => |f| {
                var required: usize = 0;
                for (f.params) |p| {
                    if (p.default == null) required += 1;
                }
                try out.append(scratch, .{ .name = tree.text(f.name), .kind = .function, .required = required, .total = f.params.len });
            },
            .constant => |k| try out.append(scratch, .{ .name = tree.text(k.name), .kind = .constant }),
            .shape => |k| try out.append(scratch, .{ .name = tree.text(k.name), .kind = .constant, .shape = true }),
            .handler => |h| {
                if (h.fallback) continue;
                const name = tree.text(h.name);
                const entry = try handlers.getOrPut(scratch, name);
                if (!entry.found_existing) try out.append(scratch, .{
                    .name = name,
                    .kind = .handler,
                    .may_suspend = suspends.get(name) orelse false,
                    .vetoes = try arena.dupe(Span, vetoes.get(name).?.items),
                });
            },
            else => {},
        }
    }
    return arena.dupe(Export, out.items);
}

// ---------------------------------------------------------------- word lists

const badPosition = @import("../value.zig").badPosition;

const kind_names = [_][]const u8{ "nothing", "boolean", "number", "quantity", "text", "bytes", "list", "map", "range", "path", "instant", "pattern", "function", "object" };
const convertible = [_][]const u8{ "text", "number", "bytes", "instant", "path", "list" };

/// A kind name, `any` or `value`: a scalar Shape (ADR 0168).
pub fn isScalarShape(name: []const u8) bool {
    return among(name, &kind_names) or std.mem.eql(u8, name, "any") or std.mem.eql(u8, name, "value");
}

pub fn isUnitKind(name: []const u8) bool {
    for (units_table.units.kind) |k| if (std.mem.eql(u8, k.name, name)) return true;
    return false;
}

/// A Shape Map key's text: a word, or a quoted text's contents.
pub fn shapeKey(tree: *const ast.Tree, t: Tok) []const u8 {
    const s = tree.text(t);
    if (tree.tokens[t].kind == .text and s.len >= 2 and s[0] == '"' and !std.mem.startsWith(u8, s, "\"\"\"")) return s[1 .. s.len - 1];
    if (tree.tokens[t].kind == .text) return tree.shared.fenced.get(tree.tokens[t].start).?.pieces[0];
    return s;
}

fn among(word: []const u8, list: []const []const u8) bool {
    for (list) |w| if (std.mem.eql(u8, w, word)) return true;
    return false;
}

fn builtin(name: []const u8) ?struct { index: u32, constant: bool } {
    for (stdlib.builtin, 0..) |b, i| {
        if (std.mem.eql(u8, b.name, name)) return .{ .index = @intCast(i), .constant = std.mem.eql(u8, b.group, "constants") };
    }
    return null;
}

/// A stdlib or Group Library's exports, with each stdlib function's arity
/// read from its `call` in stdlib.toml.
pub fn libraryExport(context: Context, library: []const u8, name: []const u8) ?Export {
    for (context.libraries) |l| {
        if (!std.mem.eql(u8, l.name, library)) continue;
        for (l.exports) |e| if (std.mem.eql(u8, e.name, name)) return e;
        return null;
    }
    for (stdlib.@"export") |e| {
        if (!std.mem.eql(u8, e.library, library) or !std.mem.eql(u8, e.name, name)) continue;
        const open = std.mem.indexOfScalar(u8, e.call, '(') orelse return .{ .name = name, .kind = .constant };
        const params = e.call[open + 1 .. std.mem.lastIndexOfScalar(u8, e.call, ')').?];
        var required: usize = 0;
        var total: usize = 0;
        if (std.mem.trim(u8, params, " ").len > 0) {
            var it = std.mem.splitScalar(u8, params, ',');
            while (it.next()) |param| {
                total += 1;
                if (std.mem.indexOfScalar(u8, param, '=') == null) required += 1;
            }
        }
        return .{ .name = name, .kind = .function, .required = required, .total = total };
    }
    return null;
}

pub fn hasLibrary(context: Context, library: []const u8) bool {
    for (context.libraries) |l| if (std.mem.eql(u8, l.name, library)) return true;
    return among(library, stdlib.libraries);
}

// ---------------------------------------------------------------- the checker

const Function = struct { decl: u32, required: usize, total: usize };

const Handler = struct {
    /// The first clause's declaration.
    decl: u32,
    clauses: std.ArrayList(u32) = .empty,
    may_suspend: bool = false,
    /// Reached by a local Command Call or a function-style call.
    called: bool = false,
};

const Import = struct { decl: u32, name: Tok, export_: ?Export };

/// What a body records for the suspension analysis.
const Site = struct {
    kind: enum {
        /// `wait`, `wait for`, `send … and wait`, `ask … and wait`, a Join's
        /// end, `f(x) and wait`.
        intrinsic,
        /// A Command Call to a Handler of the unit: a Suspension Point when
        /// that Handler may suspend.
        command,
        /// A function-style call: never one, but an error when its callee
        /// may suspend.
        function_style,
        /// A function-style call to an imported Handler that may suspend:
        /// refused where it stands, but its caller's own callers reach one
        /// through it.
        imported_function_style,
    },
    token: Tok,
    /// For calls: the callee's selector.
    target: []const u8 = "",
    waits: bool = false,
    /// Inside a `finally` block or a Recovery Catch, or anywhere in a Script
    /// loaded with `forbidSuspension`.
    forbidden: bool = false,
};

const Scope = struct {
    kind: BodyKind,
    parent: ?*Scope,
    /// Locals by name: parameters and binding sites.
    locals: std.StringHashMapUnmanaged(void) = .empty,
    order: std.ArrayList([]const u8) = .empty,
    order_tokens: std.ArrayList(Tok) = .empty,
    /// The names a binding site in this body binds through a pattern, as
    /// opposed to a Container root: a Lambda's own locals.
    captures: std.ArrayList([]const u8) = .empty,
    sites: std.ArrayList(Site) = .empty,
    /// Where the statement being checked sits, for the calls in its
    /// expressions.
    where: Where = .{},
    /// The handler's selector, for a Handler body.
    selector: []const u8 = "",
    handler: ?*const ast.Handler = null,
    body: u32 = 0,
};

/// What the suspension analysis keeps of a finished body's Scope.
const Done = struct {
    kind: BodyKind,
    selector: []const u8,
    handler: ?*const ast.Handler,
    body: u32,
    sites: []const Site,
};

/// Where a statement sits, for the context rules.
const Where = struct {
    loops: u32 = 0,
    /// The loop count where an enclosing `finally` block, Recovery Catch or
    /// Join starts, if any.
    finally: ?u32 = null,
    recovery: ?u32 = null,
    choose: bool = false,
    join: ?u32 = null,
    join_try: bool = false,
    timeout: bool = false,
    collecting: []const []const u8 = &.{},
};

/// What an expression sits in, for the expression rules.
const In = enum { normal, guard, whose, initialiser, binary_size };

const Checker = struct {
    /// Collecting a `replace`'s Captures, which bind as roots do.
    in_replace: bool = false,
    /// How many Whose Clause conditions enclose the expression in hand.
    whose_depth: u32 = 0,
    roots: std.AutoHashMapUnmanaged(u32, std.ArrayList([]const u8)) = .empty,
    a: Allocator,
    /// Each body's Scope and its working tables, freed when the body
    /// finishes; the arena when it isn't given.
    scratch: Allocator,
    /// The Scopes not finished yet, freed if the check is refused.
    open: std.ArrayList(*Scope) = .empty,
    tree: *const ast.Tree,
    context: Context,
    diagnostics: std.ArrayList(Diagnostic) = .empty,
    needs: std.ArrayList(Need) = .empty,
    commands: std.AutoHashMapUnmanaged(Tok, HostCommand) = .empty,
    positions: std.AutoHashMapUnmanaged(Tok, []const usize) = .empty,
    refs: std.AutoHashMapUnmanaged(Tok, Ref) = .empty,
    bodies: std.ArrayList(Body) = .empty,
    suspends: std.StringHashMapUnmanaged(bool) = .empty,

    variables: std.StringHashMapUnmanaged(u32) = .empty,
    constants: std.StringHashMapUnmanaged(u32) = .empty,
    functions: std.StringHashMapUnmanaged(Function) = .empty,
    handlers: std.StringArrayHashMapUnmanaged(Handler) = .empty,
    /// Handler names, the first word of each selector.
    handler_names: std.StringHashMapUnmanaged(u32) = .empty,
    imports: std.StringHashMapUnmanaged(Import) = .empty,
    /// Inherited message names remain separate from inherited value names.
    inherited_handlers: std.StringHashMapUnmanaged(Import) = .empty,
    /// In an initialiser: the Constants declared so far.
    constants_above: u32 = 0,
    /// The first offending token of the initialiser being checked.
    not_constant: ?Tok = null,
    /// Finished bodies, for the suspension analysis. Their Scopes are
    /// freed as each body finishes (#1411).
    scopes: std.ArrayList(Done) = .empty,
    /// Join Members counted while a Join's body is checked.
    members: usize = 0,
    /// Each function's body, by name.
    function_scopes: std.StringHashMapUnmanaged(u32) = .empty,

    fn report(c: *Checker, code: Code, t: Tok) Allocator.Error!void {
        try c.diagnostics.append(c.a, .at(code, c.tree, t));
    }

    fn text(c: *Checker, t: Tok) []const u8 {
        return c.tree.text(t);
    }

    fn start(c: *Checker, t: Tok) usize {
        return c.tree.tokens[t].start;
    }

    fn selector(c: *Checker, name: Tok, labels: []const Tok) Allocator.Error![]const u8 {
        if (labels.len == 0) return c.text(name);
        var out: std.ArrayList(u8) = .empty;
        try out.appendSlice(c.a, c.text(name));
        try out.append(c.a, ':');
        for (labels) |l| {
            try out.appendSlice(c.a, c.text(l));
            try out.append(c.a, ':');
        }
        return out.items;
    }

    /// A text literal token's value, before NFC.
    fn literalText(c: *Checker, t: Tok) []const u8 {
        const tok = c.tree.tokens[t];
        const s = c.tree.text(t);
        if (s[0] == '"' and !std.mem.startsWith(u8, s, "\"\"\"")) return s[1 .. s.len - 1];
        return c.tree.shared.fenced.get(tok.start).?.pieces[0];
    }

    // ------------------------------------------------------------ unit level

    fn run(c: *Checker) Allocator.Error!void {
        const decls = c.tree.declarations;
        // The arena keeps every outgrown buffer, so size the tables that
        // grow with the declarations once (#1411).
        var handler_count: u32 = 0;
        for (decls) |d| if (d.data == .handler) {
            handler_count += 1;
        };
        try c.handlers.ensureTotalCapacity(c.scratch, handler_count);
        try c.handler_names.ensureTotalCapacity(c.scratch, handler_count);
        try c.suspends.ensureTotalCapacity(c.a, handler_count);
        try c.bodies.ensureTotalCapacity(c.a, decls.len);
        try c.scopes.ensureTotalCapacity(c.scratch, decls.len);
        // An extension's inherited names come first: its Script Variables
        // number on from the Script's.
        for (c.context.inherited) |x| {
            if (x.variable) {
                try c.variables.put(c.scratch, x.name, @intCast(c.variables.count()));
            } else {
                const names = if (x.export_.kind == .handler) &c.inherited_handlers else &c.imports;
                try names.put(c.scratch, x.name, .{ .decl = std.math.maxInt(u32), .name = 0, .export_ = x.export_ });
            }
        }
        // The unit's names, and their clashes.
        for (decls, 0..) |*d, i| {
            const index: u32 = @intCast(i);
            if (d.private) |p| if (!c.context.library) try c.report(.not_in_a_script, p);
            switch (d.data) {
                .script_variable => |v| {
                    if (c.context.library) try c.report(.not_in_a_library, v.keyword);
                    if (c.constants.contains(c.text(v.name))) try c.report(.name_clash, v.name);
                    try c.variables.put(c.scratch, c.text(v.name), @intCast(c.variables.count()));
                },
                .constant => |k| try c.declareConstant(k.name, index),
                .shape => |k| try c.declareConstant(k.name, index),
                .function => |f| {
                    var required: usize = 0;
                    var seen_default = false;
                    for (f.params) |p| {
                        if (p.default != null) seen_default = true else {
                            required += 1;
                            if (seen_default) try c.report(.default_order, p.name);
                        }
                    }
                    if (c.constants.contains(c.text(f.name))) try c.report(.name_clash, f.name);
                    try c.functions.put(c.scratch, c.text(f.name), .{ .decl = index, .required = required, .total = f.params.len });
                },
                .handler => |h| {
                    if (h.fallback and c.context.library) try c.report(.not_in_a_library, h.on);
                    const sel = if (h.fallback) "any message" else try c.selector(h.name, h.labels);
                    const entry = try c.handlers.getOrPut(c.scratch, sel);
                    if (!entry.found_existing) entry.value_ptr.* = .{ .decl = index };
                    try entry.value_ptr.clauses.append(c.scratch, index);
                    if (!h.fallback) {
                        const n = try c.handler_names.getOrPut(c.scratch, c.text(h.name));
                        if (!n.found_existing) n.value_ptr.* = index;
                    }
                },
                .use => |u| {
                    const library = c.text(u.library);
                    const known = hasLibrary(c.context, library);
                    if (!known) try c.report(.unknown_import, u.library);
                    for (u.items) |item| {
                        const n = item.name;
                        const name = c.text(n);
                        // An unknown Library, or a name it doesn't export,
                        // binds nothing, so its uses are unknown names.
                        if (!known) continue;
                        const ex = libraryExport(c.context, library, name);
                        if (ex == null) {
                            try c.report(.unknown_import, n);
                            continue;
                        }
                        const local = item.local();
                        const entry = try c.imports.getOrPut(c.scratch, c.text(local));
                        if (entry.found_existing) {
                            try c.report(.name_clash, local);
                        } else entry.value_ptr.* = .{ .decl = index, .name = local, .export_ = ex };
                        // As an Import named like a Handler is, whether or
                        // not it is called.
                        if (c.offered(c.text(local), &.{}) > 0) try c.report(.name_clash, local);
                    }
                },
            }
        }
        try c.unitClashes();
        try c.shapes();
        // The initialiser: each Script Variable's and Constant's value and
        // each parameter default, in source order.
        const init = try c.newScope(.init, null);
        init.body = try c.addBody(.init, null, null);
        for (decls, 0..) |*d, i| {
            switch (d.data) {
                .script_variable => |v| if (v.value) |e| try c.initialiser(init, e, @intCast(i)),
                .constant => |k| try c.initialiser(init, k.value, @intCast(i)),
                else => {},
            }
        }
        for (decls, 0..) |*d, i| {
            if (d.data == .function) for (d.data.function.params) |p| if (p.default) |e| try c.initialiser(init, e, @intCast(i));
        }
        _ = try c.finishBody(init);
        // Each function and Handler Clause.
        for (decls, 0..) |*d, i| {
            switch (d.data) {
                .function => |*f| try c.function(f, @intCast(i)),
                .handler => |*h| try c.handlerClause(h, @intCast(i)),
                else => {},
            }
        }
        try c.suspension();
    }

    /// A Constant's or Shape's name: a clash with a Constant, function or
    /// Script Variable declared above it, at this one.
    fn declareConstant(c: *Checker, t: Tok, index: u32) Allocator.Error!void {
        const name = c.text(t);
        if (c.constants.contains(name) or c.functions.contains(name) or c.variables.contains(name)) try c.report(.name_clash, t);
        try c.constants.put(c.scratch, name, index);
    }

    fn unitClashes(c: *Checker) Allocator.Error!void {
        for (c.tree.declarations) |d| switch (d.data) {
            // A Script Variable named like a function or an Import: at the
            // later of the two.
            .script_variable => |v| {
                const name = c.text(v.name);
                if (c.functions.get(name)) |f| try c.report(.name_clash, later(v.name, c.tree.declarations[f.decl].data.function.name));
                if (c.imports.get(name)) |im| try c.report(.name_clash, later(v.name, im.name));
            },
            else => {},
        };
        // An imported name named like a local Handler, function, Constant,
        // Script Variable or well-known object: at its name in the `use` line.
        var it = c.imports.iterator();
        while (it.next()) |e| {
            const name = e.key_ptr.*;
            const handler_clash = c.handler_names.contains(name);
            if (c.functions.contains(name) or c.constants.contains(name) or c.variables.contains(name) or handler_clash or c.objectIndex(name) != null) {
                try c.report(.name_clash, e.value_ptr.name);
            }
        }
    }

    fn later(x: Tok, y: Tok) Tok {
        return @max(x, y);
    }

    fn objectIndex(c: *Checker, name: []const u8) ?u32 {
        for (c.context.objects, 0..) |o, i| if (std.mem.eql(u8, o.name, name)) return @intCast(i);
        return null;
    }

    fn newScope(c: *Checker, kind: BodyKind, parent: ?*Scope) Allocator.Error!*Scope {
        try c.open.ensureUnusedCapacity(c.scratch, 1);
        const s = try c.scratch.create(Scope);
        s.* = .{ .kind = kind, .parent = parent };
        c.open.appendAssumeCapacity(s);
        return s;
    }

    fn addBody(c: *Checker, kind: BodyKind, decl: ?u32, made_by: ?*const Expr) Allocator.Error!u32 {
        try c.bodies.append(c.a, .{ .kind = kind, .declaration = decl, .lambda = made_by, .locals = &.{}, .captures = &.{}, .may_suspend = false });
        return @intCast(c.bodies.items.len - 1);
    }

    /// Keeps what the lowering and the suspension analysis read of a body,
    /// at its exact size, and frees its Scope.
    fn finishBody(c: *Checker, s: *Scope) Allocator.Error!u32 {
        const b = &c.bodies.items[s.body];
        b.locals = try c.a.dupe([]const u8, s.order.items);
        b.binding = try c.a.dupe(Tok, s.order_tokens.items);
        b.captures = try c.a.dupe([]const u8, s.captures.items);
        try c.scopes.ensureUnusedCapacity(c.scratch, 1);
        c.scopes.appendAssumeCapacity(.{ .kind = s.kind, .selector = s.selector, .handler = s.handler, .body = s.body, .sites = try c.scratch.dupe(Site, s.sites.items) });
        c.free(s);
        return @intCast(c.scopes.items.len - 1);
    }

    /// Frees the tables only the check reads, so the lowering holds no
    /// more than the Result (#1461).
    fn freeTables(c: *Checker) void {
        for (c.handlers.values()) |*h| h.clauses.deinit(c.scratch);
        for (c.scopes.items) |d| c.scratch.free(d.sites);
        c.scopes.deinit(c.scratch);
        c.variables.deinit(c.scratch);
        c.constants.deinit(c.scratch);
        c.functions.deinit(c.scratch);
        c.handlers.deinit(c.scratch);
        c.handler_names.deinit(c.scratch);
        c.imports.deinit(c.scratch);
        c.inherited_handlers.deinit(c.scratch);
        c.function_scopes.deinit(c.scratch);
    }

    fn free(c: *Checker, s: *Scope) void {
        s.locals.deinit(c.scratch);
        s.order.deinit(c.scratch);
        s.order_tokens.deinit(c.scratch);
        s.captures.deinit(c.scratch);
        s.sites.deinit(c.scratch);
        if (std.mem.lastIndexOfScalar(*Scope, c.open.items, s)) |i| _ = c.open.orderedRemove(i);
        c.scratch.destroy(s);
    }

    fn initialiser(c: *Checker, s: *Scope, e: *const Expr, decl: u32) Allocator.Error!void {
        c.constants_above = decl;
        c.not_constant = null;
        try c.expr(s, e, .initialiser);
        if (c.not_constant) |t| try c.report(.not_constant, t);
    }

    fn function(c: *Checker, f: *const ast.Function, decl: u32) Allocator.Error!void {
        const s = try c.newScope(.function, null);
        s.body = try c.addBody(.function, decl, null);
        for (f.params) |p| try c.param(s, p.name);
        // A Parameter Shape names a kind or a Shape, as on Handler clauses
        // (ADR 0192), and `is not a` is refused.
        for (f.params) |p| if (p.shape) |k| {
            if (k.not) |n| try c.report(.negated_shape, n);
            try c.kindTest(k.kind);
        };
        try c.collectBlock(s, f.body);
        try c.block(s, f.body, .{});
        const done = try c.finishBody(s);
        try c.function_scopes.put(c.scratch, c.text(f.name), done);
    }

    fn handlerClause(c: *Checker, h: *const ast.Handler, decl: u32) Allocator.Error!void {
        const s = try c.newScope(if (h.fallback) .fallback else .handler, null);
        s.body = try c.addBody(s.kind, decl, null);
        s.handler = h;
        s.selector = if (h.fallback) "any message" else try c.selector(h.name, h.labels);
        try c.suffixes(h);
        for (h.params) |p| try c.collectPattern(s, p, true);
        // `, during msg` binds the message that failed.
        if (h.during) |d| {
            try c.bind(s, d, true);
            try c.refs.put(c.a, d, .local);
        }
        if (h.guard) |g| try c.collectExpr(s, g.condition);
        try c.collectBlock(s, h.body);
        if (h.finally) |f| try c.collectBlock(s, f.body);
        for (h.params) |p| try c.pattern(s, p);
        // A Clause Shape names a kind or a Shape, as after the expression
        // `is a`, and `is not a` is refused (ADR 0171).
        for (h.shapes) |shape| if (shape) |k| {
            if (k.not) |n| try c.report(.negated_shape, n);
            try c.kindTest(k.kind);
        };
        if (h.guard) |g| try c.expr(s, g.condition, .guard);
        try c.block(s, h.body, .{});
        if (h.finally) |f| try c.block(s, f.body, .{ .finally = 0 });
        _ = try c.finishBody(s);
    }

    fn suffixes(c: *Checker, h: *const ast.Handler) Allocator.Error!void {
        var policy: ?[]const u8 = null;
        var seen: std.ArrayList([]const u8) = .empty;
        var decides = false;
        var queued = false;
        for (h.suffixes) |t| {
            const w = c.text(t);
            var bad = among(w, seen.items);
            if (among(w, &.{ "queued", "dropping", "replacing" })) {
                if (policy != null and !bad) bad = true;
                policy = w;
            }
            if (std.mem.eql(u8, w, "queued")) {
                if (decides) bad = true;
                queued = true;
            }
            if (std.mem.eql(u8, w, "deciding")) {
                if (queued or h.fallback) bad = true;
                decides = true;
            }
            if (std.mem.eql(u8, w, "during") and (h.fallback or !std.mem.eql(u8, c.text(h.name), "error") or h.labels.len > 0)) bad = true;
            try seen.append(c.a, w);
            if (bad) {
                try c.report(.bad_suffixes, t);
                return;
            }
        }
    }

    fn deciding(c: *Checker, h: *const ast.Handler) bool {
        for (h.suffixes) |t| if (std.mem.eql(u8, c.text(t), "deciding")) return true;
        return false;
    }

    // ------------------------------------------------------------ locals

    fn param(c: *Checker, s: *Scope, t: Tok) Allocator.Error!void {
        try c.bind(s, t, true);
    }

    /// Records a binding site. Patterns' names clash with Script Variables,
    /// Constants and well-known objects; every variable clashes with a
    /// function or an Import.
    fn bind(c: *Checker, s: *Scope, t: Tok, pattern_name: bool) Allocator.Error!void {
        const name = c.text(t);
        if (pattern_name) {
            if (c.variables.contains(name) or c.constants.contains(name) or c.objectIndex(name) != null) {
                try c.report(.name_clash, c.laterThanDeclaration(t, name));
            }
        }
        if (c.functions.get(name)) |f| try c.report(.name_clash, later(t, c.tree.declarations[f.decl].data.function.name));
        if (c.imports.get(name)) |im| try c.report(.name_clash, later(t, im.name));
        const entry = try s.locals.getOrPut(c.scratch, name);
        if (!entry.found_existing) {
            try s.order.append(c.scratch, name);
            try s.order_tokens.append(c.scratch, t);
            if (c.context.collect_roots and (!pattern_name or c.in_replace)) {
                const e = try c.roots.getOrPut(c.a, s.body);
                if (!e.found_existing) e.value_ptr.* = .empty;
                try e.value_ptr.append(c.a, name);
            }
        }
    }

    fn laterThanDeclaration(c: *Checker, t: Tok, name: []const u8) Tok {
        for (c.tree.declarations) |d| switch (d.data) {
            .script_variable => |v| if (std.mem.eql(u8, c.text(v.name), name)) return later(t, v.name),
            .constant => |k| if (std.mem.eql(u8, c.text(k.name), name)) return later(t, k.name),
            .shape => |k| if (std.mem.eql(u8, c.text(k.name), name)) return later(t, k.name),
            else => {},
        };
        return t;
    }

    /// Whether a Container root binds a new local here: it isn't a Script
    /// Variable, a Constant, or a local of an enclosing body.
    fn rootBinds(c: *Checker, s: *Scope, name: []const u8) bool {
        if (s.locals.contains(name)) return false;
        var p = s.parent;
        while (p) |scope| : (p = scope.parent) if (scope.locals.contains(name)) return false;
        return !c.variables.contains(name) and !c.constants.contains(name);
    }

    /// Collects a body's binding sites, in source order, without entering
    /// Lambdas.
    fn collectBlock(c: *Checker, s: *Scope, b: ast.Block) Allocator.Error!void {
        for (b) |st| try c.collectStmt(s, st);
    }

    fn collectRoot(c: *Checker, s: *Scope, target: *const Expr) Allocator.Error!void {
        var e = target;
        while (true) e = switch (e.data) {
            .chunk => |ch| ch.of,
            .key => |k| k.base,
            .at => |at| at.base,
            .group => |g| g,
            .name => |t| {
                if (c.rootBinds(s, c.text(t))) try c.bind(s, t, false);
                return;
            },
            else => return,
        };
    }

    fn collectResult(c: *Checker, s: *Scope, target: ?Tok) Allocator.Error!void {
        if (target) |t| if (c.rootBinds(s, c.text(t))) try c.bind(s, t, false);
    }

    fn collectStmt(c: *Checker, s: *Scope, st: *const Stmt) Allocator.Error!void {
        switch (st.data) {
            .put => |p| {
                try c.collectExpr(s, p.value);
                try c.collectRoot(s, p.target);
            },
            .let => |l| {
                try c.collectExpr(s, l.value);
                try c.collectPattern(s, l.pattern, true);
            },
            .set => |set| try c.collectExpr(s, set.value),
            .arithmetic => |ar| {
                try c.collectExpr(s, ar.value);
                try c.collectRoot(s, ar.target);
            },
            .send => |snd| {
                if (snd.computed) |e| try c.collectExpr(s, e);
                for (snd.args) |arg| try c.collectExpr(s, arg.value);
                try c.collectExpr(s, snd.target);
                try c.collectResult(s, snd.into);
            },
            .ask => |op| {
                try c.collectExprs(s, op.args);
                // A Result Target binds like `put it into name` (ADR 0112).
                if (op.into) |t| if (c.rootBinds(s, c.text(t))) try c.bind(s, t, false);
            },
            .tell => |op| try c.collectExprs(s, op.args),
            .tell_block => |tb| for (tb.lines) |line| {
                try c.collectExprs(s, line.args);
                try c.collectResult(s, line.into);
            },
            .@"return", .veto => |v| if (v) |e| try c.collectExpr(s, e),
            .throw, .wait => |e| try c.collectExpr(s, e),
            .choose => |ch| try c.collectExprs(s, ch.args),
            .call => |cs| {
                try c.collectExpr(s, cs.call);
                try c.collectResult(s, cs.into);
            },
            .command => |cmd| {
                try c.collectExprs(s, cmd.args);
                try c.collectResult(s, cmd.into);
            },
            .delete => |e| try c.collectRoot(s, e),
            .replace => |r| {
                try c.collectCaptures(s, r.pattern);
                try c.collectRoot(s, r.target);
            },
            .wait_for => |w| for (w.event.patterns) |p| try c.collectPattern(s, p, true),
            .wait_block => |w| for (w.branches) |br| {
                switch (br.data) {
                    .when => |wh| for (wh.event.patterns) |p| try c.collectPattern(s, p, true),
                    .after => {},
                }
                try c.collectBlock(s, br.body);
            },
            .join => |j| try c.collectBlock(s, j.body),
            .@"if" => |f| {
                for (f.arms) |arm| {
                    try c.collectExpr(s, arm.condition);
                    try c.collectBlock(s, arm.body);
                }
                if (f.@"else") |b| try c.collectBlock(s, b);
            },
            .repeat => |r| {
                switch (r.head) {
                    .for_each => |fe| {
                        try c.collectExpr(s, fe.source);
                        if (fe.step) |step| try c.collectExpr(s, step);
                        try c.collectPattern(s, fe.pattern, true);
                    },
                    .@"while", .until, .times => |e| try c.collectExpr(s, e),
                    .forever => {},
                }
                if (r.counting) |cnt| {
                    try c.bind(s, cnt.name, true);
                }
                if (r.collecting) |col| {
                    try c.bind(s, col.into, true);
                    try c.collectExpr(s, col.value);
                }
                try c.collectBlock(s, r.body);
            },
            .match => |m| {
                try c.collectExpr(s, m.subject);
                for (m.branches) |br| {
                    try c.collectPattern(s, br.pattern, true);
                    try c.collectBlock(s, br.body);
                }
                if (m.@"else") |b| try c.collectBlock(s, b);
            },
            .@"try" => |t| {
                try c.collectBlock(s, t.body);
                for (t.offers) |o| {
                    for (o.params) |p| try c.bind(s, p, true);
                    try c.collectBlock(s, o.body);
                }
                for (t.catches) |k| {
                    try c.collectPattern(s, k.pattern, true);
                    try c.collectBlock(s, k.body);
                }
                if (t.finally) |f| try c.collectBlock(s, f.body);
            },
            .timeout => |t| {
                try c.collectExpr(s, t.duration);
                try c.collectBlock(s, t.body);
            },
            else => {},
        }
    }

    /// The binding sites inside an expression: the Captures a `replace`
    /// expression writes. Lambdas bind in their own bodies.
    fn collectExpr(c: *Checker, s: *Scope, e: *const Expr) Allocator.Error!void {
        switch (e.data) {
            .replace => |r| {
                try c.collectExpr(s, r.pattern);
                try c.collectExpr(s, r.target);
                try c.collectCaptures(s, r.pattern);
                try c.collectExpr(s, r.value);
            },
            .lambda, .number, .quantity, .text, .word, .target, .name, .whose_key, .pin, .text_pattern => {},
            .template => |t| for (t.holes) |h| try c.collectExpr(s, h),
            .path => |pl| for (pl.segments) |g| switch (g) {
                .hole, .splice => |h| try c.collectExpr(s, h),
                else => {},
            },
            .at => |at| {
                try c.collectExpr(s, at.base);
                try c.collectExpr(s, at.path);
            },
            .group, .not, .negate => |x| try c.collectExpr(s, x),
            .if_expr => |ie| {
                try c.collectExpr(s, ie.cond);
                try c.collectExpr(s, ie.then_expr);
                try c.collectExpr(s, ie.else_expr);
            },
            .binary => |b| {
                try c.collectExpr(s, b.left);
                try c.collectExpr(s, b.right);
            },
            .is_kind => |k| try c.collectExpr(s, k.value),
            .is_empty => |k| try c.collectExpr(s, k.value),
            .can_be => |k| try c.collectExpr(s, k.value),
            .conversion => |k| try c.collectExpr(s, k.value),
            inline .key, .optional_key => |k| {
                if (k.computed) |x| try c.collectExpr(s, x);
                try c.collectExpr(s, k.base);
            },
            .property => |p| {
                try c.collectExpr(s, p.base);
                if (p.delimiter) |d| try c.collectExpr(s, d);
            },
            .chunk => |ch| {
                if (ch.index) |i| try c.collectExpr(s, i);
                try c.collectExpr(s, ch.of);
                if (ch.delimiter) |d| try c.collectExpr(s, d);
            },
            .element => |el| {
                if (el.index) |i| try c.collectExpr(s, i);
                try c.collectExpr(s, el.of);
            },
            .element_count => |of| try c.collectExpr(s, of),
            .whose => |w| {
                if (w.ordinal) |o| try c.collectExpr(s, o) else try c.collectExpr(s, w.source);
                if (w.ordinal == null) if (w.delimiter) |d| try c.collectExpr(s, d);
                try c.collectExpr(s, w.condition);
            },
            .list => |items| for (items) |i| try c.collectExpr(s, i.value),
            .map => |entries| for (entries) |m| try c.collectExpr(s, m.value),
            .build => |fields| for (fields) |f| try c.collectExpr(s, f.value),
            .match_search => |m| {
                try c.collectExpr(s, m.pattern);
                try c.collectExpr(s, m.source);
            },
            .call => |call| for (call.args) |x| try c.collectExpr(s, x),
            .call_value => |cv| {
                try c.collectExpr(s, cv.callee);
                for (cv.args) |x| try c.collectExpr(s, x);
            },
        }
    }

    fn collectExprs(c: *Checker, s: *Scope, es: []const *Expr) Allocator.Error!void {
        for (es) |e| try c.collectExpr(s, e);
    }

    /// The Captures a `replace` writes, when its pattern is a literal.
    fn collectCaptures(c: *Checker, s: *Scope, e: *const Expr) Allocator.Error!void {
        if (e.data != .text_pattern) return;
        c.in_replace = true;
        defer c.in_replace = false;
        for (e.data.text_pattern.elements) |el| try c.collectElement(s, el);
    }

    fn collectPattern(c: *Checker, s: *Scope, p: *const Pattern, _: bool) Allocator.Error!void {
        switch (p.data) {
            .name => |t| try c.bind(s, t, true),
            .list => |items| for (items) |item| switch (item) {
                .pattern => |q| try c.collectPattern(s, q, true),
                .rest => |r| if (r.name) |n| try c.bind(s, n, true),
            },
            .map => |entries| for (entries) |e| {
                if (e.pattern) |q| try c.collectPattern(s, q, true) else try c.bind(s, e.key, true);
            },
            .text => |tp| for (tp.elements) |el| try c.collectElement(s, el),
            .path => |pp| if (pp.pattern) |q| try c.collectPattern(s, q, true),
            .binary => |fields| for (fields) |f| switch (f.data) {
                .rest => |r| if (r.name) |n| try c.bind(s, n, true),
                .field => |fl| if (!std.mem.eql(u8, c.text(fl.name), "_")) try c.bind(s, fl.name, true),
                .literal => {},
            },
            else => {},
        }
        if (p.bind_as) |n| try c.bind(s, n, true);
    }

    fn collectElement(c: *Checker, s: *Scope, el: *const ast.PatternElement) Allocator.Error!void {
        switch (el.data) {
            .capture => |cap| {
                try c.bind(s, cap.name, true);
                try c.collectElement(s, cap.alternation);
            },
            .count => |n| try c.collectElement(s, n.atom),
            .group => |g| for (g.elements) |e| try c.collectElement(s, e),
            .repetition => |r| try c.collectElement(s, r.atom),
            .alternation => |items| for (items) |e| try c.collectElement(s, e),
            .modified => |m| try c.collectElement(s, m.atom),
            else => {},
        }
    }

    // ------------------------------------------------------------ resolution

    fn resolve(c: *Checker, s: *Scope, t: Tok) Allocator.Error!?Ref {
        const name = c.text(t);
        if (s.locals.contains(name)) return .local;
        var p = s.parent;
        while (p) |scope| : (p = scope.parent) {
            if (scope.locals.contains(name)) {
                try c.capture(s, name);
                return .captured;
            }
        }
        if (c.variables.get(name)) |v| return .{ .variable = v };
        if (c.constants.get(name)) |k| return .{ .constant = k };
        if (c.importByName(name)) |im| return .{ .imported = im.decl };
        if (c.functions.get(name)) |f| return .{ .function = f.decl };
        if (c.handler_names.get(name)) |h| return .{ .handler = h };
        if (c.objectIndex(name)) |o| return .{ .object = o };
        if (builtin(name)) |b| return if (b.constant) .{ .builtin_constant = b.index } else .{ .builtin_function = b.index };
        return null;
    }

    /// Records a capture in this Lambda and every Lambda between it and the
    /// body that owns the local.
    fn capture(c: *Checker, s: *Scope, name: []const u8) Allocator.Error!void {
        var scope: ?*Scope = s;
        while (scope) |sc| : (scope = sc.parent) {
            if (sc.locals.contains(name)) return;
            if (!among(name, sc.captures.items)) try sc.captures.append(c.scratch, name);
        }
    }

    // ------------------------------------------------------------ statements

    fn block(c: *Checker, s: *Scope, b: ast.Block, w: Where) Allocator.Error!void {
        const outer = s.where;
        s.where = w;
        defer s.where = outer;
        for (b) |st| try c.stmt(s, st, w);
    }

    fn site(c: *Checker, s: *Scope, kind: @FieldType(Site, "kind"), t: Tok, target: []const u8, waits: bool, w: Where) Allocator.Error!void {
        try s.sites.append(c.scratch, .{ .kind = kind, .token = t, .target = target, .waits = waits, .forbidden = c.forbids(w) });
    }

    /// Whether no Suspension Point may be here: in a `finally` block or a
    /// Recovery Catch, or anywhere in a Script loaded with
    /// `forbidSuspension`. A call there to a Handler that may suspend is
    /// `can't suspend here`, not `missing and wait`, since adding `and wait`
    /// wouldn't help.
    fn forbids(c: *const Checker, w: Where) bool {
        return c.context.forbid_suspension or w.finally != null or w.recovery != null;
    }

    /// `wait`, `wait for`, a Join, and every other written wait: refused in a
    /// Join's body, where the Join's end is the only Suspension Point.
    fn intrinsic(c: *Checker, s: *Scope, t: Tok, w: Where) Allocator.Error!void {
        try c.site(s, .intrinsic, t, "", true, w);
    }

    fn stmt(c: *Checker, s: *Scope, st: *const Stmt, w: Where) Allocator.Error!void {
        const first = st.first;
        switch (st.data) {
            .put => |p| {
                try c.expr(s, p.value, .normal);
                try c.container(s, p.target, w);
            },
            .let => |l| {
                try c.expr(s, l.value, .normal);
                try c.pattern(s, l.pattern);
                try c.collectingBinds(s, l.pattern, w);
            },
            .set => |set| {
                try c.setTarget(s, first, set.target);
                try c.expr(s, set.value, .normal);
            },
            .arithmetic => |ar| {
                try c.expr(s, ar.value, .normal);
                try c.container(s, ar.target, w);
            },
            .delete => |e| {
                try c.container(s, e, w);
                // `delete c at /` would delete the whole (ADR 0184).
                if (e.data == .at and e.data.at.path.data == .path and e.data.at.path.data.path.segments.len == 0) try c.report(.cant_write, e.data.at.path.pos);
            },
            .send => |snd| {
                if (c.context.library) try c.report(.not_in_a_library, first);
                if (snd.computed) |e| try c.expr(s, e, .normal);
                for (snd.args) |arg| try c.expr(s, arg.value, .normal);
                try c.receiver(s, snd.target);
                if (snd.into) |t| {
                    try c.writeName(s, t, w);
                    if (snd.wait == null) try c.report(.missing_and_wait, first);
                }
                if (snd.wait != null) try c.member(s, first, w);
            },
            .ask => |op| {
                if (op.target) |t| try c.grantTarget(s, t);
                for (op.args) |arg| try c.expr(s, arg, .normal);
                try c.capability(first, op, true, false);
                if (op.wait != null) try c.member(s, first, w);
                if (op.into) |t| {
                    try c.writeName(s, t, w);
                }
            },
            .tell => |op| {
                if (op.target) |t| try c.grantTarget(s, t);
                for (op.args) |arg| try c.expr(s, arg, .normal);
                try c.capability(first, op, false, false);
            },
            .tell_block => |tb| {
                try c.grantTarget(s, tb.target);
                for (tb.lines) |line| {
                    for (line.args) |arg| try c.expr(s, arg, .normal);
                    var op = line;
                    op.target = tb.target;
                    try c.capability(line.operation, op, false, true);
                    if (line.wait != null and c.lineSuspends(op)) try c.member(s, line.operation, w);
                    if (line.into) |t| try c.writeName(s, t, w);
                }
            },
            .@"return", .veto => |value| {
                if (value) |e| try c.expr(s, e, .normal);
                try c.leaving(first, w);
                if (st.data == .veto) {
                    if (c.context.library) try c.report(.not_in_a_library, first);
                    try c.vetoAllowed(s, first);
                }
            },
            .pass => |p| {
                if (c.context.library) try c.report(.not_in_a_library, first);
                if (s.kind == .lambda) try c.report(.not_in_a_lambda, first);
                try c.leaving(first, w);
                try c.passName(s, p);
            },
            .exit_repeat, .next_repeat => {
                if (w.loops == 0) {
                    try c.report(.outside_a_loop, first);
                } else {
                    if (w.finally) |base| if (base >= w.loops) try c.report(.leaves_finally, first);
                    if (w.recovery) |base| if (base >= w.loops) try c.report(.leaves_recovery_catch, first);
                    if (w.join) |base| if (base >= w.loops) try c.report(.not_in_a_join, first);
                }
            },
            .throw => |e| try c.expr(s, e, .normal),
            .replace => |r| {
                try c.expr(s, r.pattern, .normal);
                try c.container(s, r.target, w);
                try c.expr(s, r.value, .normal);
            },
            .choose => |ch| {
                if (!w.choose) try c.report(.not_in_recovery, first);
                for (ch.args) |arg| try c.expr(s, arg, .normal);
            },
            .call => |cs| {
                if (cs.call.data == .call_value) {
                    try c.callValueExpr(s, cs.call, .normal);
                } else {
                    try c.callExpr(s, cs.call, .normal, cs.wait != null);
                }
                if (cs.into) |t| try c.writeName(s, t, w);
                if (cs.wait != null) {
                    const susp_pos = if (cs.call.data == .call_value) cs.call.pos else first;
                    try c.intrinsic(s, susp_pos, w);
                    if (w.join != null) try c.report(.not_in_a_join, first);
                    if (w.timeout) try c.report(.not_in_a_timeout, first);
                }
            },
            .command => |cmd| try c.command(s, first, cmd, w),
            .wait => |e| {
                try c.expr(s, e, .normal);
                try c.intrinsic(s, first, w);
                if (w.join != null) try c.report(.not_in_a_join, first);
            },
            .wait_for => |wf| {
                try c.event(s, wf.event);
                if (wf.timeout) |e| try c.expr(s, e, .normal);
                if (wf.guard) |g| try c.expr(s, g.condition, .guard);
                try c.intrinsic(s, first, w);
                if (w.join != null) try c.report(.not_in_a_join, first);
            },
            .wait_block => |wb| {
                if (w.join != null) try c.report(.not_in_a_join, first);
                try c.intrinsic(s, first, w);
                for (wb.branches) |br| {
                    switch (br.data) {
                        .when => |wh| {
                            try c.event(s, wh.event);
                            if (wh.guard) |g| try c.expr(s, g.condition, .guard);
                        },
                        .after => |e| try c.expr(s, e, .normal),
                    }
                    try c.block(s, br.body, w);
                }
            },
            .join => |j| {
                if (w.join != null) try c.report(.not_in_a_join, first);
                try c.intrinsic(s, first, w);
                var inner = w;
                inner.join = w.loops;
                inner.join_try = false;
                const before = c.members;
                c.members = 0;
                try c.block(s, j.body, inner);
                if (c.members == 0) try c.report(.empty_join, first);
                c.members = before + c.members;
            },
            .@"if" => |f| {
                for (f.arms) |arm| {
                    try c.expr(s, arm.condition, .normal);
                    try c.block(s, arm.body, w);
                }
                if (f.@"else") |b| try c.block(s, b, w);
            },
            .repeat => |r| {
                switch (r.head) {
                    .for_each => |fe| {
                        try c.expr(s, fe.source, .normal);
                        if (fe.step) |step| try c.expr(s, step, .normal);
                        try c.pattern(s, fe.pattern);
                        try c.collectingBinds(s, fe.pattern, w);
                    },
                    .@"while", .until, .times => |e| try c.expr(s, e, .normal),
                    .forever => {},
                }
                var inner = w;
                inner.loops += 1;
                var names: std.ArrayList([]const u8) = .empty;
                if (r.counting != null or r.collecting != null) {
                    try names.appendSlice(c.a, w.collecting);
                }
                if (r.counting) |cnt| {
                    if (among(c.text(cnt.name), w.collecting)) try c.report(.cant_write, cnt.name);
                    if (r.head == .for_each and c.patternBinds(r.head.for_each.pattern, c.text(cnt.name))) try c.report(.name_clash, cnt.name);
                    try names.append(c.a, c.text(cnt.name));
                    try c.refs.put(c.a, cnt.name, .local);
                }
                if (r.collecting) |col| {
                    // The target is written by the loop alone.
                    if (among(c.text(col.into), w.collecting)) try c.report(.cant_write, col.into);
                    if (r.head == .for_each and c.patternBinds(r.head.for_each.pattern, c.text(col.into))) try c.report(.name_clash, col.into);
                    if (r.counting) |cnt| {
                        if (std.mem.eql(u8, c.text(cnt.name), c.text(col.into))) try c.report(.name_clash, col.into);
                    }
                    try names.append(c.a, c.text(col.into));
                    try c.refs.put(c.a, col.into, .local);
                }
                if (r.counting != null or r.collecting != null) {
                    inner.collecting = names.items;
                }
                try c.block(s, r.body, inner);
                if (r.collecting) |col| {
                    try c.expr(s, col.value, .normal);
                }
            },
            .match => |m| {
                try c.expr(s, m.subject, .normal);
                for (m.branches) |br| {
                    try c.pattern(s, br.pattern);
                    try c.collectingBinds(s, br.pattern, w);
                    if (br.guard) |g| try c.expr(s, g.condition, .guard);
                    try c.block(s, br.body, w);
                }
                if (m.@"else") |b| try c.block(s, b, w);
            },
            .@"try" => |t| {
                var inner = w;
                if (w.join != null) inner.join_try = true;
                try c.block(s, t.body, inner);
                var offers: std.ArrayList([]const u8) = .empty;
                for (t.offers) |o| {
                    if (among(c.text(o.name), offers.items)) try c.report(.duplicate_offer, o.name);
                    try offers.append(c.a, c.text(o.name));
                    var params: std.ArrayList([]const u8) = .empty;
                    for (o.params) |p| {
                        if (among(c.text(p), params.items)) try c.report(.duplicate_name, p);
                        try params.append(c.a, c.text(p));
                        try c.refs.put(c.a, p, .local);
                    }
                    try c.block(s, o.body, inner);
                }
                for (t.catches) |k| {
                    try c.pattern(s, k.pattern);
                    try c.collectingBinds(s, k.pattern, w);
                    if (k.guard) |g| try c.expr(s, g.condition, .guard);
                    var body_where = inner;
                    if (k.recovery != null) {
                        body_where.recovery = w.loops;
                        body_where.choose = true;
                    }
                    try c.block(s, k.body, body_where);
                }
                if (t.finally) |f| {
                    var fw = w;
                    fw.finally = w.loops;
                    try c.block(s, f.body, fw);
                }
            },
            .timeout => |t| {
                try c.expr(s, t.duration, .normal);
                var inner = w;
                inner.timeout = true;
                const sites = s.sites.items.len;
                try c.block(s, t.body, inner);
                var any = false;
                for (s.sites.items[sites..]) |x| {
                    if (x.kind == .intrinsic or (x.kind == .command and x.waits)) any = true;
                }
                if (!any or w.join != null) try c.report(.empty_timeout, first);
            },
        }
    }

    /// An `ask … and wait` or `send … and wait`: a Join Member inside a
    /// Join's body, and a Suspension Point outside one.
    fn member(c: *Checker, s: *Scope, t: Tok, w: Where) Allocator.Error!void {
        if (w.join != null) {
            c.members += 1;
            if (w.join_try) try c.report(.not_in_a_join, t);
        } else try c.intrinsic(s, t, w);
    }

    /// `return`, `veto` and `pass` leave the body, so not from a `finally`
    /// block, a Recovery Catch or a Join.
    fn leaving(c: *Checker, t: Tok, w: Where) Allocator.Error!void {
        if (w.finally != null) try c.report(.leaves_finally, t);
        if (w.recovery != null) try c.report(.leaves_recovery_catch, t);
        if (w.join != null) try c.report(.not_in_a_join, t);
    }

    fn vetoAllowed(c: *Checker, s: *Scope, t: Tok) Allocator.Error!void {
        const ok = s.kind == .handler and s.handler != null and c.deciding(s.handler.?);
        if (!ok) try c.report(.veto_outside_a_decision, t);
    }

    fn passName(c: *Checker, s: *Scope, p: ast.Pass) Allocator.Error!void {
        if (s.kind == .lambda) return;
        if (p.any) {
            if (s.kind != .fallback) try c.report(.wrong_message, p.name);
            return;
        }
        if (s.kind != .handler) return c.report(.wrong_message, p.name);
        const sel = try c.selector(p.name, p.labels);
        if (!std.mem.eql(u8, sel, s.selector)) try c.report(.wrong_message, p.name);
    }

    fn command(c: *Checker, s: *Scope, first: Tok, cmd: ast.Command, w: Where) Allocator.Error!void {
        for (cmd.args) |arg| try c.expr(s, arg, .normal);
        if (cmd.into) |t| try c.writeName(s, t, w);
        const sel = try c.selector(cmd.name, cmd.labels);
        const waits = cmd.wait != null;
        if (waits) {
            if (w.join != null) try c.report(.not_in_a_join, first);
            if (w.timeout) try c.report(.not_in_a_timeout, first);
        }
        if (c.handlers.getPtr(sel)) |h| {
            h.called = true;
            try c.site(s, .command, cmd.name, sel, waits, w);
            return;
        }
        if (c.importedHandler(c.text(cmd.name))) |ex| {
            try c.inheritedVetoes(ex);
            // Without `and wait` it never suspends, but is still refused where
            // no Suspension Point may be.
            if (ex.may_suspend and !waits) try c.report(if (c.forbids(w)) .cant_suspend_here else .missing_and_wait, cmd.name);
            if (!ex.may_suspend and waits) try c.report(.needless_and_wait, cmd.name);
            if (ex.may_suspend and waits) try c.intrinsic(s, first, w);
            return;
        }
        if (std.mem.eql(u8, sel, "say")) {
            // `say x` is `tell console to write x`.
            try c.needs.append(c.a, .{ .grant = "console", .operation = "write", .ask = false, .line = false, .waits = waits, .args = cmd.args.len, .literals = &.{}, .into = cmd.into != null, .offset = c.tree.tokens[cmd.name].start });
            if (c.context.grants != null) {
                const console = c.grant("console");
                const write = if (console) |g| for (g.operations) |o| {
                    if (std.mem.eql(u8, o.name, "write")) break true;
                } else false else false;
                if (!write) try c.report(.unknown_operation, cmd.name);
            }
            if (cmd.args.len != 1) try c.report(.wrong_argument_count, cmd.name);
            if (cmd.into != null) try c.report(.wrong_mode, cmd.name);
            if (waits) try c.report(.needless_and_wait, cmd.name);
            return;
        }
        // A Host Command, by its name or one of its labelled Selectors.
        try c.hostCommand(cmd);
        if (cmd.into != null and !waits and !c.commands.contains(cmd.name)) try c.report(.missing_and_wait, first);
        // Sent up the Message Path, or a suspending Host Command: `and wait`
        // is a Suspension Point.
        if (waits) try c.intrinsic(s, first, w);
    }

    /// How many of the Script's Grants offer the Selector of `name` and
    /// `labels` as a Host Command; with no labels, any Host Command named
    /// `name`.
    fn offered(c: *Checker, name: []const u8, labels: []const []const u8) usize {
        const grants = c.context.grants orelse return 0;
        var n: usize = 0;
        for (grants) |g| for (g.operations) |o| {
            if (o.spells(name, labels)) n += 1;
        };
        return n;
    }

    /// Each argument's declared position for a labelled call that leaves
    /// out an Optional argument before a later one, kept for lowering by
    /// `at` (ADR 0160); null when each is at its own index.
    fn keepPositions(c: *Checker, at: Tok, o: Operation, args: usize, labels: []const []const u8) Allocator.Error!?[]const usize {
        var buf: [16]usize = undefined;
        const ps = o.positionsOf(args, labels, &buf) orelse return null;
        for (ps, 0..) |p, i| if (p != i) {
            const kept = try c.a.dupe(usize, ps);
            try c.positions.put(c.a, at, kept);
            return kept;
        };
        return null;
    }

    /// The texts of label tokens.
    fn texts(c: *Checker, labels: []const Tok) Allocator.Error![]const []const u8 {
        if (labels.len == 0) return &.{};
        const out = try c.a.alloc([]const u8, labels.len);
        for (labels, out) |l, *x| x.* = c.text(l);
        return out;
    }

    /// Resolves a Command Call that names no Handler to the one Operation
    /// its Grants declare `command` that spells its Selector (ADR 0094, ADR
    /// 0113), and checks it as the `tell` or `ask` it stands for, as a
    /// `tell` block's line is. Two Grants offering it are a `name clash` at
    /// the call. A Selector no Host Command spells stays a message.
    fn hostCommand(c: *Checker, cmd: ast.Command) Allocator.Error!void {
        const name = c.text(cmd.name);
        const labels = try c.texts(cmd.labels);
        const n = c.offered(name, labels);
        if (n == 0) return;
        if (n > 1) return c.report(.name_clash, cmd.name);
        const g, const o = for (c.context.grants.?) |g| {
            const o = for (g.operations) |o| {
                if (o.spells(name, labels)) break o;
            } else continue;
            break .{ g, o };
        } else unreachable;
        const waits = cmd.wait != null;
        const told = o.mode == .fire_and_forget and !waits;
        try c.commands.put(c.a, cmd.name, .{ .grant = g.name, .operation = o.name, .told = told });
        const literals = try c.a.alloc(?Literal, cmd.args.len);
        for (cmd.args, literals) |arg, *l| l.* = try c.literal(arg);
        try c.needs.append(c.a, .{ .grant = g.name, .operation = o.name, .ask = !told, .line = false, .waits = waits, .args = cmd.args.len, .literals = literals, .labels = labels, .into = cmd.into != null, .offset = c.tree.tokens[cmd.name].start });
        const positions = try c.keepPositions(cmd.name, o, cmd.args.len, labels);
        const passed = o.passedCount(cmd.args.len, labels);
        if (passed < o.required or passed > o.total) {
            try c.report(.wrong_argument_count, cmd.name);
        } else if (o.accepts) |accepts| for (cmd.args, literals, 0..) |arg, lit, i| {
            const l = lit orelse continue;
            if (!accepts.call(accepts.context, if (positions) |ps| ps[i] else i, l)) try c.report(.wrong_argument, arg.pos);
        };
        if (waits != (o.mode == .suspending) or (cmd.into != null and o.mode == .fire_and_forget)) try c.report(.wrong_mode, cmd.name);
    }

    fn importByName(c: *Checker, name: []const u8) ?Import {
        return c.imports.get(name) orelse c.inherited_handlers.get(name);
    }

    fn importedHandler(c: *Checker, sel: []const u8) ?Export {
        const im = c.inherited_handlers.get(sel) orelse c.imports.get(sel) orelse return null;
        const ex = im.export_ orelse return null;
        return if (ex.kind == .handler) ex else null;
    }

    fn inheritedVetoes(c: *Checker, ex: Export) Allocator.Error!void {
        for (ex.vetoes) |p| try c.diagnostics.append(c.a, .{ .code = .veto_outside_a_decision, .inherited = p });
    }

    fn receiver(c: *Checker, s: *Scope, e: *const Expr) Allocator.Error!void {
        // A Name that resolves to nothing names a Script.
        if (e.data == .name) {
            if (try c.resolve(s, e.data.name)) |r| {
                try c.refs.put(c.a, e.data.name, r);
                try c.nameValue(e.data.name, r);
            } else try c.refs.put(c.a, e.data.name, .script);
            return;
        }
        try c.expr(s, e, .normal);
    }

    fn grantTarget(c: *Checker, s: *Scope, e: *const Expr) Allocator.Error!void {
        _ = s;
        // The name after `ask` or `tell` is a Grant, not a value, and nothing
        // else names one.
        if (e.data != .name) try c.report(.unknown_operation, e.pos);
    }

    fn grant(c: *Checker, name: []const u8) ?Grant {
        const grants = c.context.grants orelse return null;
        for (grants) |g| if (std.mem.eql(u8, g.name, name)) return g;
        return null;
    }

    fn lineSuspends(c: *Checker, op: ast.Operation) bool {
        if (op.target != null and op.target.?.data != .name) return true;
        const target = op.target orelse return true;
        if (target.data != .name) return true;
        const g = c.grant(c.text(target.data.name)) orelse return true;
        for (g.operations) |o| if (std.mem.eql(u8, o.name, c.text(op.operation))) return o.mode == .suspending;
        return true;
    }

    /// Checks a Capability call against the Grant, when the Grants are known.
    fn capability(c: *Checker, keyword: Tok, op: ast.Operation, ask: bool, line: bool) Allocator.Error!void {
        const target = op.target orelse return;
        if (target.data != .name) return;
        const literals = try c.a.alloc(?Literal, op.args.len);
        for (op.args, literals) |arg, *l| l.* = try c.literal(arg);
        const labels = try c.texts(op.labels);
        const word: AskWord = if (op.ask_word) |w| (if (std.mem.eql(u8, c.text(w), "for")) .@"for" else .to) else .none;
        var need: Need = .{ .grant = c.text(target.data.name), .operation = c.text(op.operation), .ask = ask, .line = line, .waits = op.wait != null, .args = op.args.len, .literals = literals, .labels = labels, .ask_word = word, .into = op.into != null, .offset = c.tree.tokens[keyword].start };
        // A `tell` block's line is lowered by its declared mode, so a
        // Library's need is the form it was compiled to.
        if (line) if (c.grant(need.grant)) |g| for (g.operations) |o| if (std.mem.eql(u8, o.name, need.operation)) {
            need.line = false;
            need.ask = o.mode != .fire_and_forget;
            need.waits = o.mode == .suspending;
        };
        try c.needs.append(c.a, need);
        if (c.context.grants == null) return;
        const g = c.grant(c.text(target.data.name)) orelse return c.report(.unknown_operation, target.data.name);
        const o = for (g.operations) |o| {
            if (std.mem.eql(u8, o.name, c.text(op.operation))) break o;
        } else return c.report(.unknown_operation, op.operation);
        // The Ask Word is a rule of its own (ADR 0185).
        if (wrongAskWord(word, o)) try c.report(.wrong_ask_word, op.ask_word.?);
        // Arguments the labels leave out count as passed (ADR 0160).
        const positions = try c.keepPositions(op.operation, o, op.args.len, labels);
        const passed = o.passedCount(op.args.len, labels);
        if (passed < o.required or passed > o.total) {
            try c.report(.wrong_argument_count, op.operation);
        } else {
            // The count first, then the labels (ADR 0115).
            if (o.wrongLabel(labels)) |i| try c.report(.wrong_labels, op.labels[i]);
            if (o.accepts) |accepts| for (op.args, 0..) |arg, i| {
                const lit = try c.literal(arg) orelse continue;
                if (!accepts.call(accepts.context, if (positions) |ps| ps[i] else i, lit)) try c.report(.wrong_argument, arg.pos);
            };
        }
        const waits = op.wait != null;
        const ok = if (line)
            waits == (o.mode == .suspending)
        else if (ask)
            (o.mode == .immediate and !waits) or (o.mode == .suspending and waits)
        else
            o.mode == .fire_and_forget;
        if (!ok or (op.into != null and o.mode == .fire_and_forget)) try c.report(.wrong_mode, if (line) op.operation else keyword);
    }

    /// A literal argument's kind and scalar value, or null for anything else:
    /// the loader infers nothing beyond literals.
    fn literal(c: *Checker, e: *const Expr) Allocator.Error!?Literal {
        return switch (e.data) {
            .number => |t| .{ .number = .{ .neg = false, .raw = c.text(t) } },
            .text => |t| .{ .text = try unicode.nfc(c.a, c.literalText(t)) },
            .quantity => |q| .{ .quantity = .{ .neg = false, .raw = c.text(q.number), .unit = c.text(q.unit) } },
            .negate => |inner| blk: {
                const sub = try c.literal(inner) orelse break :blk null;
                break :blk switch (sub) {
                    .number => |n| .{ .number = .{ .neg = !n.neg, .raw = n.raw } },
                    .quantity => |q| .{ .quantity = .{ .neg = !q.neg, .raw = q.raw, .unit = q.unit } },
                    else => null,
                };
            },
            .word => |w| switch (w) {
                .true => .{ .boolean = true },
                .false => .{ .boolean = false },
                .nothing => .nothing,
                else => null,
            },
            .group => |inner| c.literal(inner),
            .list => .list,
            .map => |entries| blk: {
                // A literal with a spread is not closed: its keys are only
                // known at run time, so only its kind is checked (ADR 0189).
                const keys = try c.a.alloc([]const u8, entries.len);
                for (entries, keys) |entry, *k| {
                    const key = entry.key orelse break :blk .open_map;
                    const tok = c.tree.tokens[key];
                    k.* = try unicode.nfc(c.a, if (tok.kind == .text) c.literalText(key) else c.text(key));
                }
                break :blk .{ .map = keys };
            },
            else => null,
        };
    }

    fn event(c: *Checker, s: *Scope, ev: ast.Event) Allocator.Error!void {
        for (ev.patterns) |p| try c.pattern(s, p);
        if (ev.from) |e| {
            try c.receiver(s, e);
            // A Library may not name the importer's Scripts (ADR 0113).
            if (c.context.library and e.data == .name) {
                if (c.refs.get(e.data.name)) |r| if (r == .script) try c.report(.not_in_a_library, e.data.name);
            }
        }
    }

    /// A pattern in a collecting `repeat`'s body may not bind its target.
    fn collectingBinds(c: *Checker, s: *Scope, p: *const Pattern, w: Where) Allocator.Error!void {
        _ = s;
        for (w.collecting) |name| {
            if (c.patternBindsAt(p, name)) |t| try c.report(.cant_write, t);
        }
    }

    fn patternBinds(c: *Checker, p: *const Pattern, name: []const u8) bool {
        return c.patternBindsAt(p, name) != null;
    }

    fn patternBindsAt(c: *Checker, p: *const Pattern, name: []const u8) ?Tok {
        var names: std.ArrayList(Tok) = .empty;
        c.patternNames(p, &names) catch return null;
        for (names.items) |t| if (std.mem.eql(u8, c.text(t), name)) return t;
        return null;
    }

    fn patternNames(c: *Checker, p: *const Pattern, out: *std.ArrayList(Tok)) Allocator.Error!void {
        switch (p.data) {
            .name => |t| try out.append(c.a, t),
            .list => |items| for (items) |item| switch (item) {
                .pattern => |q| try c.patternNames(q, out),
                .rest => |r| if (r.name) |n| try out.append(c.a, n),
            },
            .map => |entries| for (entries) |e| {
                if (e.pattern) |q| try c.patternNames(q, out) else try out.append(c.a, e.key);
            },
            .text => |tp| for (tp.elements) |el| try c.elementNames(el, out),
            .binary => |fields| for (fields) |f| switch (f.data) {
                .rest => |r| if (r.name) |n| try out.append(c.a, n),
                .field => |fl| if (!std.mem.eql(u8, c.text(fl.name), "_")) try out.append(c.a, fl.name),
                .literal => {},
            },
            .path => |pp| if (pp.pattern) |q| try c.patternNames(q, out),
            else => {},
        }
        if (p.bind_as) |n| try out.append(c.a, n);
    }

    fn elementNames(c: *Checker, el: *const ast.PatternElement, out: *std.ArrayList(Tok)) Allocator.Error!void {
        switch (el.data) {
            .capture => |cap| {
                try out.append(c.a, cap.name);
                try c.elementNames(cap.alternation, out);
            },
            .count => |n| try c.elementNames(n.atom, out),
            .group => |g| for (g.elements) |e| try c.elementNames(e, out),
            .repetition => |r| try c.elementNames(r.atom, out),
            .alternation => |items| for (items) |e| try c.elementNames(e, out),
            .modified => |m| try c.elementNames(m.atom, out),
            else => {},
        }
    }

    /// A Container: rooted in a local or a Script Variable, never a
    /// Constant, a captured local or a collecting target.
    fn container(c: *Checker, s: *Scope, target: *const Expr, w: Where) Allocator.Error!void {
        var e = target;
        while (true) {
            switch (e.data) {
                .chunk => |ch| {
                    if (ch.index) |i| try c.expr(s, i, .normal);
                    if (ch.delimiter) |d| try c.expr(s, d, .normal);
                    try c.chunkChain(e);
                    e = ch.of;
                },
                .key => |k| {
                    if (k.computed) |k2| try c.expr(s, k2, .normal);
                    e = k.base;
                },
                .group => |g| e = g,
                .name => |t| return c.writeName(s, t, w),
                // Path levels follow the root in source order.
                .at => |at| {
                    try c.container(s, at.base, w);
                    return c.expr(s, at.path, .normal);
                },
                else => return c.expr(s, e, .normal),
            }
        }
    }

    /// A Container's root name, or an `ask`'s Result Target, written.
    fn writeName(c: *Checker, s: *Scope, t: Tok, w: Where) Allocator.Error!void {
        const r = try c.resolve(s, t) orelse Ref.local;
        try c.refs.put(c.a, t, r);
        switch (r) {
            .constant, .imported, .captured => try c.report(.cant_write, t),
            else => {},
        }
        if (among(c.text(t), w.collecting)) try c.report(.cant_write, t);
    }

    /// `set` writes a key of a Host Object: never a bare variable, and never
    /// a property the Host says is read-only.
    fn setTarget(c: *Checker, s: *Scope, keyword: Tok, target: *const Expr) Allocator.Error!void {
        var e = target;
        while (e.data == .group) e = e.data.group;
        switch (e.data) {
            .name, .element => {
                try c.report(.not_a_property, keyword);
                try c.expr(s, target, .normal);
                return;
            },
            .key => |k| {
                try c.expr(s, target, .normal);
                const kind = c.knownKind(s, k.base) orelse return;
                const key = c.literalKey(k.key, k.computed) orelse return;
                const writable = c.context.writable orelse return;
                if (writable.call(writable.context, kind, key) != true) try c.report(.cant_write, keyword);
            },
            else => try c.expr(s, target, .normal),
        }
    }

    /// A key spelt in the source: a word, a text, or a bracketed text.
    fn literalKey(c: *Checker, key: ?Tok, computed: ?*const Expr) ?[]const u8 {
        if (key) |t| {
            const tok = c.tree.tokens[t];
            return if (tok.kind == .text) c.literalText(t) else c.text(t);
        }
        var e = computed orelse return null;
        while (e.data == .group) e = e.data.group;
        return if (e.data == .text) c.literalText(e.data.text) else null;
    }

    /// The Object Kind of a well-known object, written by name.
    fn knownKind(c: *Checker, s: *Scope, base: *const Expr) ?[]const u8 {
        var e = base;
        while (e.data == .group) e = e.data.group;
        if (e.data == .word and e.data.word == .me) return c.context.owner;
        if (e.data != .name) return null;
        const name = c.text(e.data.name);
        if (s.locals.contains(name)) return null;
        const i = c.objectIndex(name) orelse return null;
        return c.context.objects[i].kind;
    }

    /// A Host Object known at load: `me`, `the target` or a well-known name.
    fn knownObject(c: *Checker, s: *Scope, base: *const Expr) bool {
        var e = base;
        while (e.data == .group) e = e.data.group;
        return switch (e.data) {
            .word => |w| w == .me,
            .target => true,
            .name => c.knownKind(s, e) != null,
            else => false,
        };
    }

    // ------------------------------------------------------------ patterns

    fn pattern(c: *Checker, s: *Scope, p: *const Pattern) Allocator.Error!void {
        var names: std.ArrayList(Tok) = .empty;
        try c.patternNames(p, &names);
        for (names.items, 0..) |t, i| {
            try c.refs.put(c.a, t, .local);
            for (names.items[0..i]) |u| {
                if (std.mem.eql(u8, c.text(t), c.text(u))) {
                    try c.report(.duplicate_name, t);
                    break;
                }
            }
        }
        try c.patternRules(s, p);
    }

    fn patternRules(c: *Checker, s: *Scope, p: *const Pattern) Allocator.Error!void {
        switch (p.data) {
            .pin => |t| {
                if (try c.resolve(s, t)) |r| try c.refs.put(c.a, t, r) else try c.report(.unknown_name, t);
            },
            .literal => |l| {
                const tok = c.tree.tokens[l.value];
                if (tok.kind == .number) try c.number(l.value);
            },
            .list => |items| for (items, 0..) |item, i| switch (item) {
                .pattern => |q| try c.patternRules(s, q),
                .rest => |r| if (i + 1 != items.len) try c.report(.rest_not_last, r.ellipsis),
            },
            .map => |entries| for (entries) |e| if (e.pattern) |q| try c.patternRules(s, q),
            // Holes are evaluated, as a pin is, and never bind.
            .path => |pp| {
                try c.expr(s, pp.path, .normal);
                if (pp.pattern) |q| try c.patternRules(s, q);
            },
            .text => |tp| try c.textPattern(s, tp),
            .binary => |fields| try c.binaryPattern(s, fields),
            else => {},
        }
    }

    fn binaryPattern(c: *Checker, s: *Scope, fields: []const ast.BinaryField) Allocator.Error!void {
        var bound: std.ArrayList([]const u8) = .empty;
        var run_first: ?Tok = null;
        var run_bits: u64 = 0;
        for (fields, 0..) |f, i| {
            var bits: ?u64 = null;
            switch (f.data) {
                .rest => if (i + 1 != fields.len) try c.report(.rest_not_last, f.first),
                .literal => |t| if (c.tree.tokens[t].kind == .number) try c.number(t),
                .field => |fl| {
                    switch (fl.type) {
                        .sized => |sz| {
                            try c.size(s, sz.size, bound.items);
                            if (std.mem.startsWith(u8, c.text(sz.unit), "bit")) bits = c.sizeBits(sz.size);
                        },
                        .integer => {},
                    }
                    if (!std.mem.eql(u8, c.text(fl.name), "_")) try bound.append(c.a, c.text(fl.name));
                },
            }
            try c.bitRun(&run_first, &run_bits, bits, f.first);
        }
        try c.bitRun(&run_first, &run_bits, null, 0);
    }

    /// Bit fields in a row must add up to whole bytes.
    fn bitRun(c: *Checker, first: *?Tok, total: *u64, bits: ?u64, t: Tok) Allocator.Error!void {
        if (bits) |b| {
            if (first.* == null) first.* = t;
            total.* +|= b;
            return;
        }
        if (first.*) |f| if (total.* % 8 != 0) try c.report(.bits_not_whole_bytes, f);
        first.* = null;
        total.* = 0;
    }

    fn sizeBits(c: *Checker, sz: ast.Size) u64 {
        return switch (sz) {
            .number => |t| std.fmt.parseInt(u64, c.text(t), 0) catch std.math.maxInt(u64),
            else => 0,
        };
    }

    fn size(c: *Checker, s: *Scope, sz: ast.Size, bound: []const []const u8) Allocator.Error!void {
        switch (sz) {
            .number => |t| try c.number(t),
            .name => |t| {
                if (!among(c.text(t), bound)) try c.report(.unknown_name, t);
                try c.refs.put(c.a, t, .local);
            },
            .pin => |t| if (try c.resolve(s, t)) |r| try c.refs.put(c.a, t, r) else try c.report(.unknown_name, t),
            .expr => |e| try c.sizeExpr(s, e, bound),
        }
    }

    /// A bracketed size: arithmetic over literals, names bound earlier in the
    /// pattern, and pins.
    fn sizeExpr(c: *Checker, s: *Scope, e: *const Expr, bound: []const []const u8) Allocator.Error!void {
        switch (e.data) {
            .name => |t| {
                if (!among(c.text(t), bound)) try c.report(.unknown_name, t);
                try c.refs.put(c.a, t, .local);
            },
            .pin => |t| if (try c.resolve(s, t)) |r| try c.refs.put(c.a, t, r) else try c.report(.unknown_name, t),
            .group => |g| try c.sizeExpr(s, g, bound),
            .binary => |b| {
                try c.sizeExpr(s, b.left, bound);
                try c.sizeExpr(s, b.right, bound);
            },
            .negate => |n| try c.sizeExpr(s, n, bound),
            else => try c.expr(s, e, .binary_size),
        }
    }

    // ------------------------------------------------------------ Text Patterns

    fn textPattern(c: *Checker, s: *Scope, tp: *const ast.TextPattern) Allocator.Error!void {
        var captures: std.ArrayList([]const u8) = .empty;
        for (tp.elements) |el| try c.element(s, el, false, &captures);
    }

    fn element(c: *Checker, s: *Scope, el: *const ast.PatternElement, repeated: bool, captures: *std.ArrayList([]const u8)) Allocator.Error!void {
        switch (el.data) {
            .text, .anchor, .class, .keyword => {},
            .count => |n| {
                try c.number(n.number);
                try c.element(s, n.atom, true, captures);
            },
            .group => |g| for (g.elements) |e| try c.element(s, e, repeated, captures),
            .splice => |e| try c.expr(s, e, .normal),
            .capture => |cap| {
                if (repeated) try c.report(.capture_in_repetition, cap.name);
                if (among(c.text(cap.name), captures.items)) try c.report(.duplicate_name, cap.name);
                try captures.append(c.a, c.text(cap.name));
                try c.element(s, cap.alternation, repeated, captures);
            },
            .repetition => |r| try c.element(s, r.atom, true, captures),
            .typed => |ty| if (!std.mem.eql(u8, c.text(ty.kind.name), "number") or ty.kind.civil_date) try c.report(.unknown_kind, ty.kind.name),
            .alternation => |items| for (items) |e| try c.element(s, e, repeated, captures),
            .modified => |m| {
                try c.element(s, m.atom, repeated, captures);
                switch (m.modifier) {
                    .as => |as| {
                        const k = c.text(as.kind.name);
                        if (as.kind.civil_date or !std.mem.eql(u8, k, "number")) {
                            if (as.kind.civil_date or among(k, &kind_names)) try c.report(.no_conversion, as.keyword) else try c.report(.unknown_kind, as.kind.name);
                        } else if (!c.digitsOnly(m.atom) and !isNumberElement(m.atom)) try c.report(.no_conversion, as.keyword);
                    },
                    else => {},
                }
            },
        }
    }

    fn isNumberElement(el: *const ast.PatternElement) bool {
        return el.data == .typed;
    }

    /// An element that matches nothing but one or more ASCII digits.
    fn digitsOnly(c: *Checker, el: *const ast.PatternElement) bool {
        return switch (el.data) {
            .text => |t| blk: {
                const v = c.literalText(t);
                if (v.len == 0) break :blk false;
                for (v) |ch| if (!std.ascii.isDigit(ch)) break :blk false;
                break :blk true;
            },
            .keyword => |t| std.mem.eql(u8, c.text(t), "digit") or std.mem.eql(u8, c.text(t), "digits"),
            .count => |n| !std.mem.eql(u8, std.mem.trimStart(u8, c.text(n.number), "0"), "") and c.digitsOnly(n.atom),
            .repetition => |r| r.kind == .one_or_more and c.digitsOnly(r.atom),
            .group => |g| blk: {
                if (g.elements.len == 0) break :blk false;
                for (g.elements) |e| if (!c.digitsOnly(e)) break :blk false;
                break :blk true;
            },
            .alternation => |items| blk: {
                for (items) |e| if (!c.digitsOnly(e)) break :blk false;
                break :blk true;
            },
            .modified => |m| switch (m.modifier) {
                .as => false,
                else => c.digitsOnly(m.atom),
            },
            else => false,
        };
    }

    // ------------------------------------------------------------ expressions

    /// A number literal over the limits of chapter 3.
    fn number(c: *Checker, t: Tok) Allocator.Error!void {
        const s = c.text(t);
        if (std.mem.startsWith(u8, s, "0x")) {
            const v = std.fmt.parseInt(u128, s[2..], 16) catch return c.report(.bad_number, t);
            if (v >= std.math.pow(u128, 10, 34)) try c.report(.bad_number, t);
            return;
        }
        const dot = std.mem.indexOfScalar(u8, s, '.');
        const whole = std.mem.trimStart(u8, s[0 .. dot orelse s.len], "0");
        const fraction = if (dot) |d| s[d + 1 ..] else "";
        const digits = if (whole.len > 0) whole.len + fraction.len else std.mem.trimStart(u8, fraction, "0").len;
        if (whole.len > 34 or digits > 34 or fraction.len > 6176) try c.report(.bad_number, t);
    }

    fn kindTest(c: *Checker, k: ast.Kind) Allocator.Error!void {
        if (k.civil_date) return;
        const name = c.text(k.name);
        if (among(name, &kind_names) or std.mem.eql(u8, name, "integer")) return;
        if (c.isShape(name)) return;
        try c.report(.unknown_kind, k.name);
    }

    // ------------------------------------------------------------ named Shapes

    /// A named Shape in scope: declared here with `shape`, or imported or
    /// inherited as one (ADR 0168).
    fn isShape(c: *Checker, name: []const u8) bool {
        if (c.localShape(name) != null) return true;
        if (c.imports.get(name)) |im| if (im.export_) |ex| return ex.shape;
        return false;
    }

    fn localShape(c: *Checker, name: []const u8) ?u32 {
        for (c.tree.declarations, 0..) |d, i| if (d.data == .shape and std.mem.eql(u8, c.text(d.data.shape.name), name)) return @intCast(i);
        return null;
    }

    /// The load rules of each Shape declaration (chapter 7, Shape
    /// declarations): `bad shape` at each offending token.
    fn shapes(c: *Checker) Allocator.Error!void {
        const decls = c.tree.declarations;
        var any = false;
        for (decls) |d| if (d.data == .shape) {
            any = true;
            const name = c.text(d.data.shape.name);
            if (isScalarShape(name) or lexer.isUnitName(name) or isUnitKind(name)) try c.report(.bad_shape, d.data.shape.name);
        };
        if (!any) return;
        // Each declaration's references to local Shapes, as (Name, decl).
        var edges: std.ArrayList(std.ArrayList(Edge)) = .empty;
        defer {
            for (edges.items) |*e| e.deinit(c.scratch);
            edges.deinit(c.scratch);
        }
        try edges.appendNTimes(c.scratch, .empty, decls.len);
        for (decls, 0..) |d, i| if (d.data == .shape) try c.shapeTerm(d.data.shape.body, &edges.items[i]);
        // Each group of Shapes that reach one another is one cycle, if a
        // reference stays inside it: one report, at its first Name in
        // source order. A group is handled at its first declaration.
        var members = try std.DynamicBitSetUnmanaged.initEmpty(c.scratch, decls.len);
        defer members.deinit(c.scratch);
        for (decls, 0..) |d, i| {
            if (d.data != .shape) continue;
            members.unsetAll();
            var root = true;
            for (decls, 0..) |_, j| {
                if (j != i and !(try c.shapeReaches(edges.items, i, j) and try c.shapeReaches(edges.items, j, i))) continue;
                if (j < i) root = false;
                members.set(j);
            }
            if (!root) continue;
            var first: ?Tok = null;
            var it = members.iterator(.{});
            while (it.next()) |j| for (edges.items[j].items) |e| {
                if (members.isSet(e.to) and (first == null or e.at < first.?)) first = e.at;
            };
            if (first) |t| try c.report(.bad_shape, t);
        }
    }

    const Edge = struct { at: Tok, to: usize };

    fn shapeReaches(c: *Checker, edges: []const std.ArrayList(Edge), from: usize, to: usize) Allocator.Error!bool {
        var seen = try std.DynamicBitSetUnmanaged.initEmpty(c.scratch, edges.len);
        defer seen.deinit(c.scratch);
        var work: std.ArrayList(usize) = .empty;
        defer work.deinit(c.scratch);
        try work.append(c.scratch, from);
        while (work.pop()) |n| {
            if (n == to) return true;
            if (seen.isSet(n)) continue;
            seen.set(n);
            for (edges[n].items) |e| try work.append(c.scratch, e.to);
        }
        return false;
    }

    fn shapeTerm(c: *Checker, e: *const ast.ShapeExpr, edges: *std.ArrayList(Edge)) Allocator.Error!void {
        switch (e.data) {
            .name => |k| {
                if (k.civil_date) return;
                const name = c.text(k.name);
                if (isScalarShape(name) or lexer.isUnitName(name)) return;
                if (c.localShape(name)) |d| return edges.append(c.scratch, .{ .at = k.name, .to = d });
                if (!c.isShape(name)) try c.report(.bad_shape, k.name);
            },
            .unit, .object => {},
            .literal => |l| {
                if (c.tree.tokens[l.value].kind == .number) try c.number(l.value);
            },
            .unit_kind => |t| if (!isUnitKind(c.text(t))) try c.report(.bad_shape, t),
            .list, .optional => |x| try c.shapeTerm(x, edges),
            .one_of => |xs| for (xs) |x| try c.shapeTerm(x, edges),
            .map => |m| for (m.fields, 0..) |f, i| {
                for (m.fields[0..i]) |g| if (std.mem.eql(u8, shapeKey(c.tree, g.key), shapeKey(c.tree, f.key))) {
                    try c.report(.bad_shape, f.key);
                    break;
                };
                try c.shapeTerm(f.shape, edges);
            },
        }
    }

    /// `as` or `can be`: a kind with a conversion, or a Unit.
    fn conversionKind(c: *Checker, keyword: Tok, k: ast.Kind) Allocator.Error!void {
        if (k.civil_date) return;
        const name = c.text(k.name);
        if (among(name, &convertible) or lexer.isUnitName(name)) return;
        if (among(name, &kind_names)) return c.report(.no_conversion, keyword);
        try c.report(.unknown_kind, k.name);
    }

    fn nameValue(c: *Checker, t: Tok, r: Ref) Allocator.Error!void {
        switch (r) {
            .handler, .builtin_function => try c.report(.not_a_value, t),
            .imported => |d| {
                _ = d;
                if (c.importByName(c.text(t))) |im| if (im.export_) |ex| if (ex.kind == .handler) try c.report(.not_a_value, t);
            },
            else => {},
        }
    }

    /// In an initialiser, a Name may be only a Constant declared above it,
    /// an imported Constant, or a Built-in.
    fn constantName(c: *Checker, t: Tok, r: Ref) void {
        const ok = switch (r) {
            .constant => |d| d < c.constants_above,
            .imported => true,
            .builtin_constant, .builtin_function => true,
            else => false,
        };
        if (!ok) c.notConstant(t);
    }

    fn notConstant(c: *Checker, t: Tok) void {
        if (c.not_constant == null or t < c.not_constant.?) c.not_constant = t;
    }

    fn expr(c: *Checker, s: *Scope, e: *const Expr, in: In) Allocator.Error!void {
        switch (e.data) {
            .number => |t| try c.number(t),
            .quantity => |q| try c.number(q.number),
            .text, .target => {},
            .template => |tm| for (tm.holes) |h| try c.expr(s, h, in),
            .path => |pl| {
                for (pl.segments) |g| switch (g) {
                    .position => |digits| if (badPosition(digits)) {
                        try c.report(.bad_position, e.pos);
                        break;
                    },
                    else => {},
                };
                for (pl.segments) |g| switch (g) {
                    .hole, .splice => |h| try c.expr(s, h, in),
                    else => {},
                };
            },
            .at => |at| {
                try c.expr(s, at.base, in);
                try c.expr(s, at.path, in);
            },
            .word => |w| {
                // Initialisers and defaults run outside a body, so `it`
                // has no local binding. Lambda bodies use `.normal`.
                if (in == .initialiser and w == .it) try c.report(.unknown_name, e.pos);
                if (in == .initialiser and (w == .it or w == .me)) c.notConstant(e.pos);
                if (w == .me and c.context.library) try c.report(.not_in_a_library, e.pos);
            },
            .name => |t| {
                if (try c.resolve(s, t)) |r| {
                    try c.refs.put(c.a, t, r);
                    try c.nameValue(t, r);
                    if (in == .initialiser) c.constantName(t, r);
                } else {
                    var d: Diagnostic = .at(.unknown_name, c.tree, t);
                    d.whose_name = if (c.whose_depth > 0) t else null;
                    try c.diagnostics.append(c.a, d);
                    if (in == .initialiser) c.notConstant(t);
                }
            },
            .whose_key => {},
            .group => |g| try c.expr(s, g, in),
            .binary => |b| {
                try c.expr(s, b.left, in);
                try c.expr(s, b.right, in);
            },
            .is_kind => |k| {
                try c.expr(s, k.value, in);
                try c.kindTest(k.kind);
                // `is a S` reads the named Shape S, a Constant, so in an
                // initialiser S must be declared above (ADR 0203).
                if (in == .initialiser and !k.kind.civil_date) if (c.localShape(c.text(k.kind.name))) |d| {
                    if (d >= c.constants_above) c.notConstant(k.kind.name);
                };
                if (k.ignoring) |ig| try c.report(.nothing_to_fold, ig);
            },
            .is_empty => |k| {
                try c.expr(s, k.value, in);
                if (k.ignoring) |ig| try c.report(.nothing_to_fold, ig);
            },
            .can_be => |k| {
                try c.expr(s, k.value, in);
                try c.conversionKind(e.pos, k.kind);
                if (k.ignoring) |ig| try c.report(.nothing_to_fold, ig);
            },
            .not, .negate => |x| try c.expr(s, x, in),
            .conversion => |cv| {
                try c.expr(s, cv.value, in);
                if (cv.kind) |k| try c.conversionKind(e.pos, k);
            },
            // An optional read of a known Object is its plain read (#2093).
            inline .key, .optional_key => |k| {
                if (k.computed) |x| try c.expr(s, x, in);
                try c.expr(s, k.base, in);
                if (in == .guard and c.knownObject(s, k.base)) {
                    const key = c.literalKey(k.key, k.computed);
                    if (key == null or !std.mem.eql(u8, key.?, "id")) try c.report(.not_in_a_guard, e.pos);
                }
            },
            .property => |p| {
                // `the elements of o` reads the Host too (#1627).
                if (!p.code_points and std.mem.eql(u8, c.text(p.name), "elements")) {
                    if (in == .guard) try c.report(.not_in_a_guard, e.pos);
                    if (in == .initialiser) c.notConstant(e.pos);
                }
                try c.expr(s, p.base, in);
                if (p.delimiter) |d| {
                    try c.expr(s, d, in);
                    if (!std.mem.eql(u8, c.text(p.name), "items")) try c.report(.no_item_chunk, p.delimited.?);
                }
            },
            .chunk => |ch| {
                if (ch.index) |i| try c.expr(s, i, in);
                try c.expr(s, ch.of, in);
                if (ch.delimiter) |d| {
                    try c.expr(s, d, in);
                    try c.chunkChain(e);
                }
            },
            // Always a Host read (#1143): never in a Guard or an initialiser.
            .element => |el| {
                if (in == .guard) try c.report(.not_in_a_guard, e.pos);
                if (in == .initialiser) c.notConstant(e.pos);
                if (el.index) |i| try c.expr(s, i, in);
                try c.expr(s, el.of, in);
            },
            .element_count => |of| {
                if (in == .guard) try c.report(.not_in_a_guard, e.pos);
                if (in == .initialiser) c.notConstant(e.pos);
                try c.expr(s, of, in);
            },
            .whose => |wh| {
                if (wh.elements and wh.ordinal == null) {
                    // At `every`, the token before its word.
                    if (in == .guard) try c.report(.not_in_a_guard, wh.word - 1);
                    if (in == .initialiser) c.notConstant(wh.word - 1);
                }
                if (wh.ordinal) |o| try c.expr(s, o, in) else {
                    try c.expr(s, wh.source, in);
                    if (wh.delimiter) |d| {
                        try c.expr(s, d, in);
                        if (wh.kind != .item and !c.chainHasItem(wh.source)) try c.report(.no_item_chunk, wh.delimited.?);
                    }
                }
                c.whose_depth += 1;
                defer c.whose_depth -= 1;
                try c.expr(s, wh.condition, if (in == .normal) .whose else in);
            },
            .list => |items| for (items) |item| try c.expr(s, item.value, in),
            .map => |entries| {
                var keys: std.ArrayList([]const u8) = .empty;
                // Written and shorthand keys count; a spread's keys are only
                // known at run time (ADR 0189).
                for (entries) |entry| {
                    if (entry.key) |t| {
                        const tok = c.tree.tokens[t];
                        const raw = if (tok.kind == .text) c.literalText(t) else c.text(t);
                        const key = try unicode.nfc(c.a, raw);
                        if (among(key, keys.items)) try c.report(.duplicate_key, t);
                        try keys.append(c.a, key);
                    }
                    try c.expr(s, entry.value, in);
                }
            },
            .text_pattern => |tp| try c.textPattern(s, tp),
            .build => |fields| {
                var first: ?Tok = null;
                var bits: u64 = 0;
                for (fields) |f| {
                    try c.expr(s, f.value, in);
                    var field_bits: ?u64 = null;
                    if (f.type) |ty| switch (ty) {
                        .sized => |sz| {
                            try c.buildSize(s, sz.size, in);
                            if (std.mem.startsWith(u8, c.text(sz.unit), "bit")) field_bits = c.sizeBits(sz.size);
                        },
                        .integer => {},
                    };
                    try c.bitRun(&first, &bits, field_bits, f.first);
                }
                try c.bitRun(&first, &bits, null, 0);
            },
            .match_search => |m| {
                try c.expr(s, m.pattern, in);
                try c.expr(s, m.source, in);
            },
            .replace => |r| {
                try c.expr(s, r.pattern, in);
                try c.expr(s, r.target, in);
                try c.expr(s, r.value, in);
            },
            .call => try c.callExpr(s, e, in, false),
            .call_value => try c.callValueExpr(s, e, in),
            .lambda => |l| try c.lambda(s, e, l, in),
            .if_expr => |ie| {
                try c.expr(s, ie.cond, in);
                try c.expr(s, ie.then_expr, in);
                try c.expr(s, ie.else_expr, in);
            },
            .pin => |t| if (try c.resolve(s, t)) |r| try c.refs.put(c.a, t, r) else try c.report(.unknown_name, t),
        }
        if (e.data == .target) {
            if (s.kind == .lambda) try c.report(.not_in_a_lambda, e.pos);
            if (c.context.library) try c.report(.not_in_a_library, e.pos);
            if (in == .initialiser) c.notConstant(e.pos);
        }
    }

    fn buildSize(c: *Checker, s: *Scope, sz: ast.Size, in: In) Allocator.Error!void {
        switch (sz) {
            .number => |t| try c.number(t),
            .name, .pin => |t| if (try c.resolve(s, t)) |r| try c.refs.put(c.a, t, r) else try c.report(.unknown_name, t),
            .expr => |e| try c.expr(s, e, in),
        }
    }

    /// `delimited by` needs an `item` chunk somewhere in its chain.
    fn chunkChain(c: *Checker, e: *const Expr) Allocator.Error!void {
        const ch = e.data.chunk;
        const delimited = ch.delimited orelse return;
        if (!c.chainHasItem(e)) try c.report(.no_item_chunk, delimited);
    }

    fn chainHasItem(c: *Checker, e: *const Expr) bool {
        var x = e;
        while (true) switch (x.data) {
            .chunk => |ch| {
                if (ch.kind == .item) return true;
                x = ch.of;
            },
            .property => |p| return std.mem.eql(u8, c.text(p.name), "items"),
            else => return false,
        };
    }

    fn callValueExpr(c: *Checker, s: *Scope, e: *const Expr, in: In) Allocator.Error!void {
        const cv = e.data.call_value;
        try c.expr(s, cv.callee, in);
        for (cv.args) |arg| try c.expr(s, arg, in);
        switch (in) {
            .guard, .binary_size => try c.report(.not_in_a_guard, e.pos),
            .whose => try c.report(.not_in_a_whose, e.pos),
            .initialiser => c.notConstant(e.pos),
            .normal => {},
        }
    }

    fn callExpr(c: *Checker, s: *Scope, e: *const Expr, in: In, waits: bool) Allocator.Error!void {
        const call = e.data.call;
        for (call.args) |arg| try c.expr(s, arg, in);
        const r = try c.resolve(s, call.name) orelse {
            try c.report(.unknown_name, call.name);
            if (in == .initialiser) c.notConstant(call.name);
            return;
        };
        try c.refs.put(c.a, call.name, r);
        const name = c.text(call.name);
        switch (r) {
            .builtin_function => |index| {
                const b = stdlib.builtin[index];
                const required: usize = @intCast(b.required.?);
                const total: usize = @intCast(b.total.?);
                const over = !(b.variadic orelse false) and call.args.len > total;
                if (call.args.len < required or over) try c.report(.wrong_argument_count, call.name);
            },
            .function => {
                const f = c.functions.get(name).?;
                if (call.args.len < f.required or call.args.len > f.total) try c.report(.wrong_argument_count, call.name);
                try c.site(s, .function_style, call.name, name, waits, s.where);
            },
            .handler => {
                if (c.handlers.getPtr(name)) |h| h.called = true;
                try c.site(s, .function_style, call.name, name, waits, s.where);
            },
            .imported => {
                const ex = c.importByName(name).?.export_;
                if (ex) |x| {
                    try c.inheritedVetoes(x);
                    if (x.kind == .function and (call.args.len < x.required or call.args.len > x.total)) try c.report(.wrong_argument_count, call.name);
                    if (x.may_suspend) {
                        try c.report(.cant_suspend_here, call.name);
                        try c.site(s, .imported_function_style, call.name, name, waits, s.where);
                    }
                }
            },
            else => {},
        }
        switch (in) {
            .guard => if (r != .builtin_function) try c.report(.not_in_a_guard, call.name),
            .whose => if (r != .builtin_function) try c.report(.not_in_a_whose, call.name),
            // `random` draws from the Group, so it has an effect.
            .initialiser => if (r != .builtin_function or std.mem.eql(u8, name, "random")) c.notConstant(call.name),
            .normal, .binary_size => {},
        }
    }

    fn lambda(c: *Checker, s: *Scope, e: *const Expr, l: ast.Lambda, in: In) Allocator.Error!void {
        switch (in) {
            .guard => try c.report(.not_in_a_guard, l.given),
            .whose => try c.report(.not_in_a_whose, l.given),
            // A Lambda's body isn't evaluated where it is made.
            .initialiser, .normal, .binary_size => {},
        }
        const inner = try c.newScope(.lambda, s);
        inner.body = try c.addBody(.lambda, null, e);
        for (l.params) |p| try c.collectPattern(inner, p, true);
        switch (l.body) {
            .block => |b| try c.collectBlock(inner, b),
            .expr => {},
        }
        for (l.params) |p| try c.pattern(inner, p);
        switch (l.body) {
            .block => |b| try c.block(inner, b, .{}),
            .expr => |x| try c.expr(inner, x, .normal),
        }
        const body = inner.body;
        _ = try c.finishBody(inner);
        // A Lambda's captures are loaded where it is made.
        for (c.bodies.items[body].captures) |name| {
            if (!s.locals.contains(name)) try c.capture(s, name);
        }
    }

    // ------------------------------------------------------------ suspension

    /// Which Handlers may suspend, over the call graph to a fixpoint, and the
    /// diagnostics that depend on it.
    fn suspension(c: *Checker) Allocator.Error!void {
        // A Handler may suspend when a clause holds a written Suspension
        // Point, or a Command Call with `and wait` to a Handler that may. One
        // without it never suspends (chapter 5), so only that call is reported.
        var changed = true;
        while (changed) {
            changed = false;
            for (c.scopes.items) |s| {
                if (s.kind != .handler and s.kind != .fallback) continue;
                const h = c.handlers.getPtr(s.selector) orelse continue;
                if (h.may_suspend) continue;
                for (s.sites) |x| {
                    const suspends = switch (x.kind) {
                        .intrinsic => true,
                        .command => x.waits and c.handlers.get(x.target).?.may_suspend,
                        .function_style, .imported_function_style => false,
                    };
                    if (suspends) {
                        h.may_suspend = true;
                        changed = true;
                        break;
                    }
                }
            }
        }
        var it = c.handlers.iterator();
        while (it.next()) |e| try c.suspends.put(c.a, e.key_ptr.*, e.value_ptr.may_suspend);
        // Which functions reach a Suspension Point, through what they call.
        var reaching: std.StringHashMapUnmanaged(void) = .empty;
        defer reaching.deinit(c.scratch);
        changed = true;
        while (changed) {
            changed = false;
            var functions = c.function_scopes.iterator();
            while (functions.next()) |e| {
                if (reaching.contains(e.key_ptr.*)) continue;
                for (c.scopes.items[e.value_ptr.*].sites) |x| {
                    const reached = switch (x.kind) {
                        .intrinsic => true,
                        .command => x.waits and c.handlers.get(x.target).?.may_suspend,
                        .function_style => c.reaches(&reaching, x.target),
                        .imported_function_style => true,
                    };
                    if (reached) {
                        try reaching.put(c.scratch, e.key_ptr.*, {});
                        changed = true;
                        break;
                    }
                }
            }
        }
        for (c.scopes.items) |s| {
            const body = &c.bodies.items[s.body];
            for (s.sites) |x| {
                const suspends = switch (x.kind) {
                    .intrinsic => true,
                    .command => blk: {
                        const g = c.handlers.get(x.target).?;
                        if (g.may_suspend and !x.waits and !x.forbidden) try c.report(.missing_and_wait, x.token);
                        if (!g.may_suspend and x.waits) try c.report(.needless_and_wait, x.token);
                        // Where it is forbidden, the call is refused either way.
                        break :blk g.may_suspend and (x.waits or x.forbidden);
                    },
                    .function_style => blk: {
                        // A Handler or Lambda that calls such a function isn't
                        // at fault: the function's own site is reported.
                        const strict = x.forbidden or s.kind == .function or c.handlers.contains(x.target);
                        if (strict and c.reaches(&reaching, x.target)) try c.report(.cant_suspend_here, x.token);
                        break :blk false;
                    },
                    .imported_function_style => false,
                };
                if (!suspends) continue;
                body.may_suspend = true;
                if (x.forbidden or s.kind == .function) try c.report(.cant_suspend_here, x.token);
            }
        }
        // A deciding Handler's `veto` and `pass` come before any Suspension
        // Point; a Handler reached by a local call holds no Decision.
        for (c.scopes.items) |s| {
            const h = s.handler orelse continue;
            if (s.kind != .handler or !c.deciding(h)) continue;
            if (c.handlers.get(s.selector)) |info| if (info.called) {
                try c.vetoes(h.body);
            };
            _ = try c.flow(&s, h.body, false);
        }
    }

    /// Whether a function-style call to `name` can reach a Suspension Point,
    /// given the functions found to reach one.
    fn reaches(c: *Checker, reaching: *const std.StringHashMapUnmanaged(void), name: []const u8) bool {
        if (c.handlers.get(name)) |h| return h.may_suspend;
        return reaching.contains(name);
    }

    fn vetoes(c: *Checker, b: ast.Block) Allocator.Error!void {
        var tokens: std.ArrayList(Tok) = .empty;
        try vetoTokens(c.a, b, &tokens);
        for (tokens.items) |t| try c.report(.veto_outside_a_decision, t);
    }

    /// Whether a Suspension Point may have been reached after `b`, given
    /// whether one may have been before it; reports `veto` and `pass` after
    /// one.
    fn flow(c: *Checker, s: *const Done, b: ast.Block, before: bool) Allocator.Error!bool {
        var state = before;
        for (b) |st| state = try c.flowStmt(s, st, state);
        return state;
    }

    fn flowStmt(c: *Checker, s: *const Done, st: *const Stmt, before: bool) Allocator.Error!bool {
        switch (st.data) {
            .veto, .pass => {
                if (before) try c.report(.after_a_suspension, st.first);
                return before;
            },
            .wait, .wait_for, .join => return true,
            .wait_block => |wb| {
                var out = true;
                for (wb.branches) |br| out = try c.flow(s, br.body, true) or out;
                return out;
            },
            .send => |snd| return before or snd.wait != null,
            .ask => |op| return before or op.wait != null,
            .tell_block => |tb| {
                for (tb.lines) |line| if (line.wait != null) return true;
                return before;
            },
            .call => |cs| return before or cs.wait != null,
            .command => |cmd| {
                const sel = try c.selector(cmd.name, cmd.labels);
                if (cmd.wait == null) return before;
                if (c.handlers.get(sel)) |g| return before or g.may_suspend;
                if (c.importedHandler(c.text(cmd.name))) |ex| return before or ex.may_suspend;
                return true;
            },
            .@"if" => |f| {
                var out = before;
                for (f.arms) |arm| out = try c.flow(s, arm.body, before) or out;
                if (f.@"else") |e| out = try c.flow(s, e, before) or out;
                return out;
            },
            .repeat => |r| {
                const once = try c.flow(s, r.body, before);
                // A later pass starts after an earlier one.
                return try c.flow(s, r.body, before or once) or before;
            },
            .match => |m| {
                var out = before;
                for (m.branches) |br| out = try c.flow(s, br.body, before) or out;
                if (m.@"else") |e| out = try c.flow(s, e, before) or out;
                return out;
            },
            .@"try" => |t| {
                const body = try c.flow(s, t.body, before);
                var out = body;
                for (t.offers) |o| out = try c.flow(s, o.body, body) or out;
                for (t.catches) |k| out = try c.flow(s, k.body, body) or out;
                if (t.finally) |f| out = try c.flow(s, f.body, out);
                return out;
            },
            .timeout => |t| return c.flow(s, t.body, before),
            else => return before,
        }
    }
};

/// Walk statements without entering Lambda bodies, whose vetoes have their
/// own scope checks. Keep local-call and inherited-call checking in agreement.
fn vetoTokens(a: Allocator, b: ast.Block, out: *std.ArrayList(Tok)) Allocator.Error!void {
    for (b) |st| switch (st.data) {
        .veto => try out.append(a, st.first),
        .@"if" => |f| {
            for (f.arms) |arm| try vetoTokens(a, arm.body, out);
            if (f.@"else") |e| try vetoTokens(a, e, out);
        },
        .repeat => |r| try vetoTokens(a, r.body, out),
        .match => |m| {
            for (m.branches) |br| try vetoTokens(a, br.body, out);
            if (m.@"else") |e| try vetoTokens(a, e, out);
        },
        .@"try" => |t| {
            try vetoTokens(a, t.body, out);
            for (t.offers) |o| try vetoTokens(a, o.body, out);
            for (t.catches) |k| try vetoTokens(a, k.body, out);
            if (t.finally) |f| try vetoTokens(a, f.body, out);
        },
        .timeout => |t| try vetoTokens(a, t.body, out),
        .wait_block => |w| for (w.branches) |br| try vetoTokens(a, br.body, out),
        .join => |j| try vetoTokens(a, j.body, out),
        else => {},
    };
}

// ---------------------------------------------------------------- tests

const testing = std.testing;
const parser = @import("../syntax/parser.zig");

test "exports keep declaration order and combine selectors including private clauses" {
    var arena: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const source =
        \\constant first = 1
        \\private on hidden
        \\end hidden
        \\private on action x to y
        \\  wait 1 s
        \\end action
        \\on action x
        \\end action
        \\function twice x, factor = 2
        \\  return x * factor
        \\end twice
        \\on action x to y
        \\end action
    ;
    const tree = (try parser.parse(a, source)).tree;
    const result = try check(a, &tree, .{ .library = true });
    try testing.expectEqual(@as(usize, 0), result.diagnostics.len);
    const got = try exportsWithScratch(a, testing.allocator, &tree, &result);
    try testing.expectEqual(@as(usize, 3), got.len);
    try testing.expectEqualStrings("first", got[0].name);
    try testing.expectEqualStrings("action", got[1].name);
    try testing.expectEqual(.handler, got[1].kind);
    try testing.expect(got[1].may_suspend);
    try testing.expectEqualStrings("twice", got[2].name);
    try testing.expectEqual(.function, got[2].kind);
    try testing.expectEqual(@as(usize, 1), got[2].required);
    try testing.expectEqual(@as(usize, 2), got[2].total);
}

/// The diagnostics of `source`, as `code at line:col` lines, or the first
/// syntax error.
fn diagnose(a: Allocator, source: []const u8, context: Context) ![]const u8 {
    var arena: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena.deinit();
    const result = try parser.parse(arena.allocator(), source);
    var lines: lexer.Lines = try .init(arena.allocator(), source);
    var out: std.ArrayList(u8) = .empty;
    errdefer out.deinit(a);
    switch (result) {
        .failure => |d| {
            const p = lines.position(d.offset);
            try out.print(a, "{s} at {d}:{d}\n", .{ d.code.spelling(), p.line, p.column });
        },
        .tree => |*tree| {
            const checked = try check(arena.allocator(), tree, context);
            for (checked.diagnostics) |d| {
                const p = d.position(&lines);
                try out.print(a, "{s} at {d}:{d}\n", .{ d.code.spelling(), p.line, p.column });
            }
        },
    }
    return out.toOwnedSlice(a);
}

test "an unknown later name in a Whose condition is marked for an `it's` hint" {
    var arena: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena.deinit();
    const source = "on t things\nput every element of things whose item is not nothing and container is nothing into items\nreturn region\nend\n";
    const result = try parser.parse(arena.allocator(), source);
    const checked = try check(arena.allocator(), &result.tree, .{});
    try testing.expectEqual(2, checked.diagnostics.len);
    try testing.expect(checked.diagnostics[0].whose_name != null);
    try testing.expect(checked.diagnostics[1].whose_name == null);
}

fn expectDiagnostics(source: []const u8, context: Context, expected: []const u8) !void {
    const got = try diagnose(testing.allocator, source, context);
    defer testing.allocator.free(got);
    try testing.expectEqualStrings(expected, got);
}

test "Built-in calls check arity but shadowing variables remain dynamic" {
    try expectDiagnostics("constant x = codePoint(\"a\", \"b\")", .{}, "wrong argument count at 1:14\n");
    try expectDiagnostics(
        \\on t
        \\  return [min(), max(), round(), round(1, 2, 3, 4)]
        \\end t
    , .{}, "wrong argument count at 2:11\nwrong argument count at 2:18\nwrong argument count at 2:25\nwrong argument count at 2:34\n");
    try expectDiagnostics(
        \\on t
        \\  return [min([1, 2]), min(1, 2), max(1, 2, 3), round(1), round(1, 2), round(1, 2, "half up")]
        \\end t
    , .{}, "");
    try expectDiagnostics(
        \\script variable round = nothing
        \\on t min
        \\  let max be given a, b: a + b
        \\  return [min(), max(1, 2), round(), given: min(1, 2)]
        \\end t
    , .{}, "");
}

test "extensions preserve inherited Handler and value lookup in either order" {
    const variable: Inherited = .{ .name = "foo", .variable = true };
    const constant: Inherited = .{ .name = "bar", .unit = "@s", .export_ = .{ .name = "bar", .kind = .constant } };
    const foo: Inherited = .{ .name = "foo", .unit = "@s", .export_ = .{ .name = "foo", .kind = .handler } };
    const bar: Inherited = .{ .name = "bar", .unit = "@s", .export_ = .{ .name = "bar", .kind = .handler, .may_suspend = true } };
    for ([_][4]Inherited{ .{ variable, constant, foo, bar }, .{ foo, bar, variable, constant } }) |names| {
        const context: Context = .{ .inherited = &names };
        try expectDiagnostics("constant copy = bar\non later\nfoo\nbar and wait\nreturn it + foo + copy\nend\n", context, "");
        try expectDiagnostics("on later\nbar\nend\n", context, "missing and wait at 2:1\n");
        try expectDiagnostics("on later\nfoo and wait\nend\n", context, "needless and wait at 2:1\n");
        try expectDiagnostics("function f\nbar and wait\nend\n", context, "can't suspend here at 2:1\n");
    }
}

test "forbidSuspension refuses every Suspension Point but a Join Member (ADR 0178)" {
    const context: Context = .{ .forbid_suspension = true };
    try expectDiagnostics("on t\n  wait 1 s\n  later\nend t\non later\n  wait 1 s\nend later\n", context, "can't suspend here at 2:3\ncan't suspend here at 3:3\ncan't suspend here at 6:3\n");
    try expectDiagnostics("on t\n  wait for all\n    send ping to me and wait\n  end wait\nend t\n", context, "can't suspend here at 2:3\n");
    try expectDiagnostics("on t\n  note\nend t\non note\nend note\n", context, "");
    try expectDiagnostics("on t\n  wait 1 s\nend t\n", .{}, "");
}

test "private declarations follow the suspension rules (#2649)" {
    const library: Context = .{ .library = true };
    const waits = "private on b\n  wait 1 s\nend b\n";
    const still = "private on b\n  return 1\nend b\n";
    try expectDiagnostics(waits ++ "on a\n  b and wait\nend a", library, "");
    try expectDiagnostics(waits ++ "on a\n  b\nend a", library, "missing and wait at 5:3\n");
    try expectDiagnostics(still ++ "on a\n  b\nend a", library, "");
    try expectDiagnostics(still ++ "on a\n  b and wait\nend a", library, "needless and wait at 5:3\n");
    try expectDiagnostics("private function f\n  wait 1 s\nend f", library, "can't suspend here at 2:3\n");
    try expectDiagnostics(waits ++ "private function f\n  return b()\nend f", library, "can't suspend here at 5:10\n");
    try expectDiagnostics("private on b\n  try\n    put 1 into x\n  finally\n    wait 1 s\n  end try\nend b", library, "can't suspend here at 5:5\n");
    try expectDiagnostics(waits ++ "private function f\n  return given\n    b and wait\n  end given\nend f", library, "");
    try expectDiagnostics(waits ++ "private function f\n  return given\n    b\n  end given\nend f", library, "missing and wait at 6:5\n");
}

test "can't suspend here follows calls between functions, and leaves a Handler's call (#2650)" {
    const waits = "function f\n  wait 1 s\nend f\n";
    const calls = "function g\n  return f()\nend g\n";
    try expectDiagnostics(waits ++ calls ++ "function h\n  return g()\nend h", .{}, "can't suspend here at 2:3\ncan't suspend here at 5:10\ncan't suspend here at 8:10\n");
    // The order of the declarations makes no difference.
    try expectDiagnostics("function h\n  return g()\nend h\n" ++ calls ++ waits, .{}, "can't suspend here at 2:10\ncan't suspend here at 5:10\ncan't suspend here at 8:3\n");
    // Recursion ends, with and without a Suspension Point.
    try expectDiagnostics("function p\n  return q()\nend p\nfunction q\n  return p()\nend q", .{}, "");
    try expectDiagnostics("function p\n  return q()\nend p\nfunction q\n  put p() into x\n  wait 1 s\nend q", .{}, "can't suspend here at 2:10\ncan't suspend here at 5:7\ncan't suspend here at 6:3\n");
    // Only the function is at fault, whoever calls the Handler or Lambda.
    try expectDiagnostics(waits ++ "on g\n  return f()\nend g\non t\n  put g() into x\nend t", .{}, "can't suspend here at 2:3\n");
    try expectDiagnostics(waits ++ "on g\n  put given: f() into x\nend g", .{}, "can't suspend here at 2:3\n");
    // A `finally` block may not reach one through a function either.
    try expectDiagnostics(waits ++ calls ++ "on t\n  try\n    put 1 into x\n  finally\n    put g() into y\n  end try\nend t", .{}, "can't suspend here at 2:3\ncan't suspend here at 5:10\ncan't suspend here at 11:9\n");
    // Nor may a Script loaded with `forbidSuspension`.
    try expectDiagnostics(waits ++ "on t\n  put f() into x\nend t", .{ .forbid_suspension = true }, "can't suspend here at 2:3\ncan't suspend here at 5:7\n");
    // Code after the block is outside it, and so is a Lambda made in it.
    try expectDiagnostics(waits ++ "on t\n  try\n    put 1 into x\n  finally\n    put given: f() into y\n  end try\n  put f() into z\nend t", .{}, "can't suspend here at 2:3\n");
    // A Handler that waits, called function-style, is still refused at the call.
    try expectDiagnostics("on b\n  wait 1 s\nend b\nfunction g\n  return b()\nend g\non t\n  put b() into x\n  put g() into y\nend t", .{}, "can't suspend here at 5:10\ncan't suspend here at 8:7\n");
}

test "can't suspend here follows an imported Handler's call, and reaches a Recovery Catch (#2650)" {
    const rest: Inherited = .{ .name = "rest", .unit = "@s", .export_ = .{ .name = "rest", .kind = .handler, .may_suspend = true } };
    const imports: Context = .{ .inherited = &.{rest} };
    const f = "function f\n  return rest()\nend f\n";
    try expectDiagnostics(f ++ "function g\n  return f()\nend g\nfunction h\n  return g()\nend h", imports, "can't suspend here at 2:10\ncan't suspend here at 5:10\ncan't suspend here at 8:10\n");
    try expectDiagnostics(f ++ "on t\n  try\n    put 1 into x\n  finally\n    put f() into y\n  end try\n  put f() into z\nend t", imports, "can't suspend here at 2:10\ncan't suspend here at 8:9\n");
    // A Lambda's own call doesn't make the function that holds it reach one.
    try expectDiagnostics("function f\n  return given: rest()\nend f\nfunction g\n  return f()\nend g", imports, "can't suspend here at 2:17\n");
    // A Recovery Catch may not reach one through a function; a plain Catch may.
    const waits = "function f\n  wait 1 s\nend f\n";
    try expectDiagnostics(waits ++ "on t\n  try\n    throw 1\n  catch 1 before unwind\n    put f() into x\n  end try\nend t", .{}, "can't suspend here at 2:3\ncan't suspend here at 8:9\n");
    try expectDiagnostics(waits ++ "on t\n  try\n    throw 1\n  catch 1\n    put f() into x\n  end try\nend t", .{}, "can't suspend here at 2:3\n");
}

test "a call missing `and wait` is reported alone, and doesn't suspend (#2652)" {
    const waits = "on b\n  wait 1 s\nend b\n";
    // Its callers don't wait through it.
    try expectDiagnostics(waits ++ "on a\n  b\nend a\non c\n  a\nend c\non d\n  a and wait\nend d", .{}, "missing and wait at 5:3\nneedless and wait at 11:3\n");
    // Nor does a function reach a Suspension Point through it.
    try expectDiagnostics(waits ++ "function g\n  b\nend g\nfunction h\n  return g()\nend h", .{}, "missing and wait at 5:3\n");
    // A Decision may still be made after it.
    try expectDiagnostics(waits ++ "on t, deciding\n  b\n  veto\nend t", .{}, "missing and wait at 5:3\n");
    try expectDiagnostics(waits ++ "on t, deciding\n  b and wait\n  veto\nend t", .{}, "after a suspension at 6:3\n");
    // Another call that does wait still counts.
    try expectDiagnostics(waits ++ "on a\n  b\n  b and wait\nend a\non c\n  a\nend c", .{}, "missing and wait at 5:3\nmissing and wait at 9:3\n");
    // An imported Handler follows the same rules.
    const rest: Inherited = .{ .name = "rest", .unit = "@s", .export_ = .{ .name = "rest", .kind = .handler, .may_suspend = true } };
    const imports: Context = .{ .inherited = &.{rest} };
    try expectDiagnostics("on a\n  rest\nend a\non c\n  a\nend c\non d\n  a and wait\nend d", imports, "missing and wait at 2:3\nneedless and wait at 8:3\n");
    try expectDiagnostics("function g\n  rest\nend g\nfunction h\n  return g()\nend h", imports, "missing and wait at 2:3\n");
    try expectDiagnostics("on t, deciding\n  rest\n  veto\nend t", imports, "missing and wait at 2:3\n");
    // In a `finally` block it is refused, and its callers still don't wait.
    try expectDiagnostics("on a\n  try\n    put 1 into x\n  finally\n    rest\n  end try\nend a\non c\n  a\nend c", imports, "can't suspend here at 5:5\n");
    // Nor does it give a timeout anything to interrupt, local or imported.
    const timed = "on t\n  with timeout of 1 s\n    rest\n  end timeout\nend t";
    const forbidden: Context = .{ .inherited = &.{rest}, .forbid_suspension = true };
    try expectDiagnostics(timed, imports, "empty timeout at 2:3\nmissing and wait at 3:5\n");
    try expectDiagnostics(timed, forbidden, "empty timeout at 2:3\ncan't suspend here at 3:5\n");
    try expectDiagnostics("on rest\n  wait 1 s\nend rest\n" ++ timed, .{}, "empty timeout at 5:3\nmissing and wait at 6:5\n");
}

test "inherited veto diagnostics retain all clauses and positions and deduplicate calls" {
    var arena: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const source =
        \\on guarded x, deciding
        \\ if x then
        \\  veto
        \\ end if
        \\end guarded
        \\on guarded x, deciding
        \\ try
        \\  throw 1
        \\ catch e
        \\  veto
        \\ end try
        \\end guarded
    ;
    const tree = (try parser.parse(a, source)).tree;
    const checked = try check(a, &tree, .{});
    try testing.expectEqual(@as(usize, 0), checked.diagnostics.len);
    const exported = try exportsWithScratch(a, testing.allocator, &tree, &checked);
    const context: Context = .{ .inherited = &.{.{ .name = "guarded", .unit = "@s", .export_ = exported[0] }} };
    try expectDiagnostics("on caller\n guarded true\n return guarded(true)\nend caller", context, "veto outside a decision at 3:3\nveto outside a decision at 10:3\n");
    // Diagnostics in the new unit and inherited vetoes share position order.
    try expectDiagnostics("on caller\n return absent + guarded(true)\nend caller", context, "unknown name at 2:9\nveto outside a decision at 3:3\nveto outside a decision at 10:3\n");
    try expectDiagnostics("on caller\n return 1\nend caller", context, "");
    try expectDiagnostics("on caller\n return given guarded: guarded()\nend caller", context, "");
}

test "a load-time diagnostic's range is its token, its end exclusive (#2334)" {
    var arena: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    for ([_]struct { []const u8, []const u8 }{
        // Columns count Unicode scalars: an astral character before the token.
        .{ "on t\n  return \"\u{1F600}\" & zed\nend t\n", "unknown name at 2:16 end=2:19\n" },
        // CRLF line ends.
        .{ "on t\r\n  return zed\r\nend t\r\n", "unknown name at 2:10 end=2:13\n" },
        // Lines after a multi-line text literal.
        .{ "on t\n  return 1 + \"\"\"\n    a\u{1F600}\n    \"\"\" & zed\nend t\n", "unknown name at 4:11 end=4:14\n" },
        .{ "use zed from nowhere\n", "unknown import at 1:14 end=1:21\n" },
    }) |case| try testing.expectEqualStrings(case[1], try checkUnit(a, case[0], .{}, null, true));
}

test "Library Imports still clash with local Handlers" {
    for ([_]Export{
        .{ .name = "foo", .kind = .constant },
        .{ .name = "foo", .kind = .handler },
    }) |export_| {
        const context: Context = .{ .libraries = &.{.{ .name = "lib", .exports = &.{export_} }} };
        try expectDiagnostics("use foo from lib\non foo\nend\n", context, "name clash at 1:5\n");
        try expectDiagnostics("on foo\nend\nuse foo from lib\n", context, "name clash at 3:5\n");
    }
}

test "per-name use aliases check local name uniqueness and report unknown export at its remote name (ADR 0201)" {
    const context: Context = .{ .libraries = &.{.{
        .name = "lib",
        .exports = &.{
            .{ .name = "f", .kind = .function },
            .{ .name = "c", .kind = .constant },
        },
    }} };
    try expectDiagnostics("use f as f1, c as c1 from lib\non t\n  return [f1, c1]\nend t\n", context, "");
    try expectDiagnostics("use f as f from lib\n", context, "");
    try expectDiagnostics("use f as f1, f as f2 from lib\n", context, "");
    try expectDiagnostics("use f as x, c as x from lib\n", context, "name clash at 1:18\n");
    try expectDiagnostics("use missing as ok from lib\n", context, "unknown import at 1:5\n");
}

test "names resolve, and unknown ones are reported" {
    try expectDiagnostics(
        \\script variable seen = 0
        \\constant limit = 10
        \\function double x
        \\  return x * 2
        \\end double
        \\on t y
        \\  put double(y) + limit + seen + pi into z
        \\  put z into seen
        \\  return absent
        \\end t
    , .{}, "unknown name at 9:10\n");
}

test "a one-line `wait for`'s Guard has a Guard's restrictions and its event's bindings" {
    try expectDiagnostics(
        \\function f x
        \\ return x
        \\end f
        \\on t
        \\ wait for go n or 1 s where n > 0 and f(n)
        \\ wait for go n where m > 0
        \\end t
    , .{}, "not in a guard at 5:39\nunknown name at 6:22\n");
}

test "Lambdas capture and may not write captured locals" {
    try expectDiagnostics(
        \\on t
        \\  put 3 into k
        \\  put given x: x * k into triple
        \\  put given
        \\    put 1 into k
        \\    pass t
        \\  end into bad
        \\end t
    , .{}, "can't write at 5:16\nnot in a lambda at 6:5\n");
}

test "the may-suspend analysis" {
    try expectDiagnostics(
        \\on slow
        \\  wait 1 s
        \\end slow
        \\on viaSlow
        \\  slow and wait
        \\end viaSlow
        \\on quick
        \\end quick
        \\on t
        \\  viaSlow
        \\  quick and wait
        \\  put slow() into x
        \\  try
        \\  finally
        \\    viaSlow and wait
        \\  end try
        \\end t
        \\on beforeMove m, deciding
        \\  wait 1 s
        \\  veto "late"
        \\end beforeMove
        \\function f
        \\  return 1
        \\  veto
        \\end f
    , .{}, "missing and wait at 10:3\nneedless and wait at 11:3\ncan't suspend here at 12:7\ncan't suspend here at 15:5\nafter a suspension at 20:3\nveto outside a decision at 24:3\n");
}

test "Capability calls against the Script's Grants" {
    const grants = [_]Grant{.{ .name = "feed", .operations = &.{
        .{ .name = "fetch", .mode = .suspending, .required = 0, .total = 1 },
        .{ .name = "now", .mode = .immediate, .required = 0, .total = 0 },
        .{ .name = "log", .mode = .fire_and_forget, .required = 1, .total = 1 },
    } }};
    try expectDiagnostics(
        \\on t
        \\  ask feed to fetch and wait
        \\  ask feed to fetch
        \\  ask feed to now
        \\  tell feed to now
        \\  tell feed to log 1, 2
        \\  ask other to x
        \\  ask feed to absent
        \\  say 1
        \\end t
    , .{ .grants = &grants }, "wrong mode at 3:3\nwrong mode at 5:3\nwrong argument count at 6:16\nunknown operation at 7:7\nunknown operation at 8:15\nunknown operation at 9:3\n");
}

test "an ask writes the Ask Word its Operation declares (ADR 0185)" {
    const grants = [_]Grant{.{ .name = "clock", .operations = &.{
        .{ .name = "now", .mode = .immediate, .required = 0, .total = 0, .ask_for = true },
        .{ .name = "wait", .mode = .suspending, .required = 0, .total = 0, .ask_for = true },
        .{ .name = "set", .mode = .immediate, .required = 1, .total = 1 },
        .{ .name = "log", .mode = .fire_and_forget, .required = 0, .total = 0 },
        .{ .name = "move", .mode = .immediate, .required = 2, .total = 2, .labels = &.{"to"}, .ask_for = true },
    } }};
    try expectDiagnostics(
        \\on t a
        \\  ask clock for now
        \\  ask clock for wait and wait
        \\  ask clock to set a
        \\  ask clock for move a to a
        \\  wait for all
        \\    ask clock for wait and wait
        \\  end wait
        \\end t
    , .{ .grants = &grants }, "");
    // Both directions, alongside the other rules; a fire-and-forget
    // Operation is only `wrong mode`; an unknown one has no Ask Word.
    try expectDiagnostics(
        \\on t a
        \\  ask clock to now
        \\  ask clock for set a
        \\  ask clock to now a
        \\  ask clock to wait
        \\  ask clock to move a at a
        \\  ask clock for log
        \\  ask clock to log
        \\  ask clock for absent
        \\end t
    , .{ .grants = &grants }, "wrong ask word at 2:13\nwrong ask word at 3:13\nwrong ask word at 4:13\nwrong argument count at 4:16\nwrong mode at 5:3\nwrong ask word at 5:13\nwrong ask word at 6:13\nwrong labels at 6:23\nwrong mode at 7:3\nwrong mode at 8:3\nunknown operation at 9:17\n");
    // A Library's call, rechecked against a Script's Grants.
    const need: Need = .{ .grant = "clock", .operation = "now", .ask = true, .line = false, .waits = false, .args = 0, .literals = &.{}, .ask_word = .to };
    try testing.expect(needProblems(need, &grants).codes.eql(.initOne(.wrong_ask_word)));
    var told = need;
    told.ask_word = .none;
    try testing.expectEqual(@as(usize, 0), needProblems(told, &grants).count());
    var other = need;
    other.operation = "absent";
    try testing.expect(needProblems(other, &grants).codes.eql(.initOne(.missing_grant)));
}

test "labelled Capability calls are checked against the declared labels (ADR 0115)" {
    const grants = [_]Grant{.{ .name = "world", .operations = &.{
        .{ .name = "move", .mode = .immediate, .required = 2, .total = 2, .labels = &.{"to"} },
        .{ .name = "mark", .mode = .fire_and_forget, .required = 1, .total = 3, .labels = &.{ "at", "by" } },
        .{ .name = "fetch", .mode = .suspending, .required = 2, .total = 2, .labels = &.{"toward"} },
        .{ .name = "swap", .mode = .immediate, .required = 2, .total = 2 },
    } }};
    // Declared labels, a prefix where Optional arguments are left off, and
    // positional calls all load, in every position.
    try expectDiagnostics(
        \\on t a, b
        \\  ask world to move a to b
        \\  ask world to move a, b
        \\  tell world to mark a
        \\  tell world to mark a at b
        \\  tell world to mark a at b by 2
        \\  tell world
        \\    mark a at b
        \\    fetch a toward b and wait
        \\  end tell
        \\  wait for all
        \\    ask world to fetch a toward b and wait
        \\  end wait
        \\end t
    , .{ .grants = &grants }, "");
    // The first label that doesn't match; any label on an Operation that
    // declares none; the count first.
    try expectDiagnostics(
        \\on t a, b
        \\  ask world to move a at b
        \\  tell world to mark a by b at a
        \\  ask world to swap a to b
        \\  ask world to move a to b to a
        \\  tell world
        \\    mark a at b to 2
        \\  end tell
        \\  wait for all
        \\    ask world to fetch a to b and wait
        \\  end wait
        \\end t
    , .{ .grants = &grants }, "wrong labels at 2:23\nwrong labels at 3:29\nwrong labels at 4:23\nwrong argument count at 5:16\nwrong labels at 7:17\nwrong labels at 10:26\n");
}

test "a labelled call may leave out an Optional argument with its label (ADR 0160)" {
    const grants = [_]Grant{.{ .name = "world", .operations = &.{
        .{ .name = "mark", .mode = .fire_and_forget, .required = 1, .total = 3, .labels = &.{ "at", "by" } },
        .{ .name = "play", .mode = .fire_and_forget, .required = 1, .total = 3, .labels = &.{ "on", "with" } },
        .{ .name = "place", .mode = .fire_and_forget, .required = 2, .total = 3, .labels = &.{ "at", "by" } },
    } }};
    try expectDiagnostics(
        \\on t a, b
        \\  tell world to mark a by b
        \\  tell world to play a with b
        \\  tell world to play a on b with a
        \\  tell world
        \\    play a with b
        \\  end tell
        \\end t
    , .{ .grants = &grants }, "");
    // Skipping a required argument, or labels out of order, are wrong.
    try expectDiagnostics(
        \\on t a, b
        \\  tell world to place a by b
        \\  tell world to play a with b on a
        \\end t
    , .{ .grants = &grants }, "wrong labels at 2:25\nwrong labels at 3:31\n");
    // A Library's need counts the left-out argument.
    const o = grants[0].operations[1];
    try testing.expectEqual(@as(usize, 3), o.passedCount(2, &.{"with"}));
    try testing.expectEqual(@as(usize, 0), needProblems(.{ .grant = "world", .operation = "play", .ask = false, .line = false, .waits = false, .args = 2, .literals = &.{ null, null }, .labels = &.{"with"} }, &grants).count());
}

test "a Host Command answers a Selector for each set of labels it may write (ADR 0160)" {
    const play: Operation = .{ .name = "play", .mode = .fire_and_forget, .required = 1, .total = 3, .command = true, .labels = &.{ "on", "with" } };
    try testing.expect(play.spells("play", &.{}));
    try testing.expect(play.spells("play", &.{"on"}));
    try testing.expect(play.spells("play", &.{"with"}));
    try testing.expect(play.spells("play", &.{ "on", "with" }));
    try testing.expect(!play.spells("play", &.{ "with", "on" }));
    const mark: Operation = .{ .name = "mark", .mode = .fire_and_forget, .required = 2, .total = 3, .command = true, .labels = &.{ "at", "by" } };
    try testing.expect(mark.spells("mark", &.{"at"}));
    try testing.expect(!mark.spells("mark", &.{"by"}));
    try testing.expect(mark.spells("mark", &.{ "at", "by" }));
}

test "a Library's labelled call is rechecked against an importer's labels (ADR 0115)" {
    var arena: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const declared = [_]Operation{.{ .name = "move", .mode = .immediate, .required = 2, .total = 2, .labels = &.{"to"} }};
    const tree = switch (try parser.parse(a, "on route a, b\n  ask world to move a to b\nend route\n")) {
        .tree => |t| t,
        .failure => return error.TestUnexpectedResult,
    };
    const result = try check(a, &tree, .{ .library = true, .grants = &.{.{ .name = "world", .operations = &declared }} });
    try testing.expectEqual(@as(usize, 0), result.diagnostics.len);
    const need = result.needs[0];
    try testing.expectEqualStrings("to", need.labels[0]);
    try testing.expectEqual(@as(usize, 0), needProblems(need, &.{.{ .name = "world", .operations = &declared }}).count());
    const other = [_]Operation{.{ .name = "move", .mode = .immediate, .required = 2, .total = 2, .labels = &.{"toward"} }};
    try testing.expect(needProblems(need, &.{.{ .name = "world", .operations = &other }}).codes.eql(.initOne(.wrong_labels)));
    const none = [_]Operation{.{ .name = "move", .mode = .immediate, .required = 2, .total = 2 }};
    try testing.expect(needProblems(need, &.{.{ .name = "world", .operations = &none }}).codes.eql(.initOne(.wrong_labels)));
    const three = [_]Operation{.{ .name = "move", .mode = .immediate, .required = 3, .total = 3, .labels = &.{ "to", "by" } }};
    try testing.expect(needProblems(need, &.{.{ .name = "world", .operations = &three }}).codes.eql(.initOne(.wrong_argument_count)));
}

test "a labelled Host Command has a Selector for each labelled spelling (ADR 0115)" {
    var arena: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const world = [_]Operation{
        .{ .name = "move", .mode = .immediate, .required = 2, .total = 2, .command = true, .labels = &.{"to"} },
        .{ .name = "mark", .mode = .fire_and_forget, .required = 1, .total = 3, .command = true, .labels = &.{ "at", "by" } },
    };
    const grants = [_]Grant{.{ .name = "world", .operations = &world }};
    const source =
        \\on go a, b
        \\  move a to b
        \\  move a, b
        \\  mark a
        \\  mark a at b
        \\  mark a at b by 2
        \\  move a at b
        \\  mark a by b
        \\  move a
        \\  mark a at b by 2 to 3
        \\end go
        \\on mark x at y
        \\  return y
        \\end mark
    ;
    const tree = switch (try parser.parse(a, source)) {
        .tree => |t| t,
        .failure => return error.TestUnexpectedResult,
    };
    const result = try check(a, &tree, .{ .grants = &grants });
    // `move a` is the plain spelling with too few arguments.
    try testing.expectEqual(@as(usize, 1), result.diagnostics.len);
    try testing.expectEqual(Code.wrong_argument_count, result.diagnostics[0].code);
    var lines = try lexer.Lines.init(a, tree.source);
    var resolved: [11]bool = @splat(false);
    var it = result.commands.keyIterator();
    while (it.next()) |t| resolved[lines.position(tree.tokens[t.*].start).line] = true;
    // By line: the plain and declared spellings resolve; `mark a at b` is
    // the Handler's; other labels and too many arguments stay messages.
    // `mark a by b` leaves out the Optional `at` argument (ADR 0160).
    try testing.expectEqualSlices(bool, &.{ false, false, true, true, true, false, true, false, true, true, false }, &resolved);
    // Two Grants spelling one Selector clash at the call; spelling
    // different ones, they don't.
    const toward = [_]Operation{.{ .name = "move", .mode = .immediate, .required = 2, .total = 2, .command = true, .labels = &.{"toward"} }};
    try expectDiagnostics("on go a, b\n  move a to b\n  move a toward b\n  move a, b\nend go\n", .{ .grants = &.{ .{ .name = "world", .operations = world[0..1] }, .{ .name = "other", .operations = &toward } } }, "name clash at 4:3\n");
}

test "Result Targets write like put, including Join Members (ADR 0114)" {
    try expectDiagnostics(
        \\script variable last
        \\constant limit = 3
        \\on t
        \\  ask g to op into last
        \\  ask g to op into fresh
        \\  ask g to op into limit
        \\  wait for all
        \\    ask g to op into early
        \\    ask g to op into y and wait
        \\  end wait
        \\  return fresh
        \\end t
    , .{}, "can't write at 6:20\n");
}

test "Host Commands resolve after the unit's Handlers and are checked as Operation calls" {
    const till = [_]Operation{
        .{ .name = "fetch", .mode = .suspending, .required = 1, .total = 1, .command = true },
        .{ .name = "note", .mode = .fire_and_forget, .required = 1, .total = 1, .command = true },
        .{ .name = "price", .mode = .immediate, .required = 1, .total = 1, .command = true },
        .{ .name = "plain", .mode = .immediate, .required = 0, .total = 0 },
    };
    const grants = [_]Grant{.{ .name = "till", .operations = &till }};
    // A local Handler shadows `price`; a labelled call and an Operation not
    // declared `command` stay Command Calls; `and wait` stays refused in a
    // Join, which it doesn't join.
    try expectDiagnostics(
        \\on go
        \\  price "a"
        \\  note "a"
        \\  note "a" to "b"
        \\  plain
        \\  fetch "a" and wait
        \\  fetch "a"
        \\  note "a" and wait
        \\  note
        \\  wait for all
        \\    fetch "a" and wait
        \\  end wait
        \\end go
        \\on price sku
        \\  return 1
        \\end price
    , .{ .grants = &grants }, "wrong mode at 7:3\nwrong mode at 8:3\nwrong argument count at 9:3\nempty join at 10:3\nnot in a join at 11:5\n");
    // Without Grants nothing resolves.
    try expectDiagnostics("on go\n  fetch \"a\"\nend go\n", .{}, "");
    // Two Grants offering one command clash at a call, not otherwise; an
    // Import named like one clashes at its name, called or not.
    const twice = [_]Grant{ .{ .name = "till", .operations = &till }, .{ .name = "spare", .operations = till[2..3] } };
    const libraries = [_]Library{.{ .name = "prices", .exports = &.{.{ .name = "price", .kind = .handler }} }};
    try expectDiagnostics(
        \\on go
        \\  note "a"
        \\  price "a"
        \\end go
    , .{ .grants = &twice }, "name clash at 3:3\n");
    try expectDiagnostics("use price from prices\n", .{ .grants = &grants, .libraries = &libraries }, "name clash at 1:5\n");
    try expectDiagnostics("use price from prices\n", .{ .libraries = &libraries }, "");
}

test "a resolved Host Command records its Grant, form and need" {
    var arena: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const till = [_]Operation{
        .{ .name = "fetch", .mode = .suspending, .required = 1, .total = 1, .command = true },
        .{ .name = "note", .mode = .fire_and_forget, .required = 1, .total = 1, .command = true },
        .{ .name = "price", .mode = .immediate, .required = 1, .total = 1, .command = true },
    };
    const grants = [_]Grant{.{ .name = "till", .operations = &till }};
    const source = "on go\n  price \"a\"\n  note \"b\"\n  fetch \"c\" and wait\nend go\n";
    const tree = switch (try parser.parse(a, source)) {
        .tree => |t| t,
        .failure => return error.TestUnexpectedResult,
    };
    const result = try check(a, &tree, .{ .grants = &grants });
    try testing.expectEqual(@as(usize, 0), result.diagnostics.len);
    try testing.expectEqual(@as(u32, 3), result.commands.count());
    var told: usize = 0;
    var it = result.commands.valueIterator();
    while (it.next()) |hc| {
        try testing.expectEqualStrings("till", hc.grant);
        if (hc.told) {
            told += 1;
            try testing.expectEqualStrings("note", hc.operation);
        }
    }
    try testing.expectEqual(@as(usize, 1), told);
    try testing.expectEqual(@as(usize, 3), result.needs.len);
    for (result.needs) |n| try testing.expectEqual(@as(usize, 0), needProblems(n, &grants).count());
    try testing.expect(needProblems(result.needs[0], &.{}).codes.eql(.initOne(.missing_grant)));
}

test "both sides of otherwise and an optional read's operands are checked" {
    // An unselected fallback's call is still `not in a guard`.
    try expectDiagnostics("function f x\nreturn x\nend\non t x where true otherwise f(x)\nend\n", .{}, "not in a guard at 4:29\n");
    try expectDiagnostics("function f x\nreturn x\nend\non t x where f(x) otherwise true\nend\n", .{}, "not in a guard at 4:14\n");
    // An optional read of a known Host Object is its plain read (#2093):
    // a Host property is no Guard's, and `id` stays allowed.
    const objects: []const Object = &.{.{ .name = "warehouse", .kind = "store" }};
    try expectDiagnostics("on t where the optional label of warehouse is \"w1\"\nend\n", .{ .objects = objects }, "not in a guard at 1:12\n");
    try expectDiagnostics("on t where the optional id of warehouse is \"w1\"\nend\n", .{ .objects = objects }, "");
    try expectDiagnostics("on t where the id of warehouse is \"w1\"\nend\n", .{ .objects = objects }, "");
    try expectDiagnostics("on t where the label of warehouse is \"w1\"\nend\n", .{ .objects = objects }, "not in a guard at 1:12\n");
    try expectDiagnostics("on t\nreturn absent otherwise 1\nend\n", .{}, "unknown name at 2:8\n");
    try expectDiagnostics("on t\nreturn 1 otherwise absent\nend\n", .{}, "unknown name at 2:20\n");
    try expectDiagnostics("on t\nreturn the optional k of absent\nend\n", .{}, "unknown name at 2:26\n");
    try expectDiagnostics("on t\nreturn the optional (absent) of nothing\nend\n", .{}, "unknown name at 2:22\n");
}

test "random is not constant" {
    try expectDiagnostics("constant x = random(6)\n", .{}, "not constant at 1:14\n");
    try expectDiagnostics("function f a = random(6)\nreturn a\nend\n", .{}, "not constant at 1:16\n");
}

test "an unknown name in an initialiser is also not constant" {
    try expectDiagnostics("constant x = unknown\n", .{}, "unknown name at 1:14\nnot constant at 1:14\n");
    try expectDiagnostics("constant x = 1 + unknown\n", .{}, "unknown name at 1:18\nnot constant at 1:18\n");
    try expectDiagnostics("constant x = [unknown]\n", .{}, "unknown name at 1:15\nnot constant at 1:15\n");
    try expectDiagnostics("constant x = 1 otherwise unknown\n", .{}, "unknown name at 1:26\nnot constant at 1:26\n");
    try expectDiagnostics("constant x = unknown(1)\n", .{}, "unknown name at 1:14\nnot constant at 1:14\n");
    try expectDiagnostics("script variable v = unknown\n", .{}, "unknown name at 1:21\nnot constant at 1:21\n");
    try expectDiagnostics("function f a = unknown\nreturn a\nend\n", .{}, "unknown name at 1:16\nnot constant at 1:16\n");
    // `not constant` names only the first token that isn't allowed.
    try expectDiagnostics("script variable v = 1\nconstant x = v + unknown\n", .{}, "not constant at 2:14\nunknown name at 2:18\n");
}

test "it outside a body is an unknown name" {
    try expectDiagnostics("constant x = it\n", .{}, "unknown name at 1:14\nnot constant at 1:14\n");
    try expectDiagnostics("script variable x = it\n", .{}, "unknown name at 1:21\nnot constant at 1:21\n");
    try expectDiagnostics("function f x = it\nreturn it\nend\n", .{}, "unknown name at 1:16\nnot constant at 1:16\n");
    try expectDiagnostics("script variable v = 1\nconstant x = [v, it, it]\n", .{}, "not constant at 2:15\nunknown name at 2:18\nunknown name at 2:22\n");
    try expectDiagnostics("script variable v = 1\nscript variable x = v otherwise it\n", .{}, "not constant at 2:21\nunknown name at 2:33\n");
    try expectDiagnostics("script variable v = 1\nfunction f x = v + it\nreturn it\nend\n", .{}, "not constant at 2:16\nunknown name at 2:20\n");
    try expectDiagnostics("constant x = it otherwise it\n", .{}, "unknown name at 1:14\nnot constant at 1:14\nunknown name at 1:27\n");
    try expectDiagnostics("on t\nreturn it\nend\nfunction f\nreturn it\nend\n", .{}, "");
    try expectDiagnostics("constant f = given: given: it\nfunction g x = given: it\nreturn it\nend\n", .{}, "");
}

test "otherwise and optional reads are eligible where their operands are" {
    for ([_][]const u8{
        "constant fallback = 3\nconstant x = nothing otherwise fallback\n",
        "constant m = {a: 1}\nconstant x = the optional a of m otherwise 0\n",
        "script variable x = the optional a of nothing otherwise 1\n",
        "function f a = nothing otherwise 1\nreturn a\nend\n",
        "on t xs\nreturn every item of xs whose the optional active of it otherwise false\nend\n",
        "on t\nput 1 into otherwise\nreturn otherwise\nend\n",
        "function otherwise x\nreturn x\nend\non t\nreturn otherwise(2)\nend\n",
        "on t\nreturn {otherwise: 1, optional: 2}\nend\n",
    }) |source| try expectDiagnostics(source, .{}, "");
    try expectDiagnostics("script variable v = 1\nconstant x = nothing otherwise v\n", .{}, "not constant at 2:32\n");
    try expectDiagnostics("script variable v = 1\nconstant x = the optional a of v\n", .{}, "not constant at 2:32\n");
    try expectDiagnostics("function f x\nreturn x\nend\nconstant y = nothing otherwise f(1)\n", .{}, "not constant at 4:32\n");
    try expectDiagnostics("on t xs\nreturn every item of xs whose it otherwise f(it)\nend\nfunction f x\nreturn x\nend\n", .{}, "not in a whose at 2:44\n");
}

/// The diagnostics a case's Trace expects of one unit, as `diagnose` writes
/// them.
fn expectedDiagnostics(a: Allocator, trace: []const u8, unit: []const u8) ![]const u8 {
    var out: std.ArrayList(u8) = .empty;
    const prefix = try std.fmt.allocPrint(a, "diag {s} code=\"", .{unit});
    var lines = std.mem.splitScalar(u8, trace, '\n');
    while (lines.next()) |line| if (std.mem.startsWith(u8, line, prefix)) {
        const rest = line[prefix.len..];
        const q = std.mem.indexOfScalar(u8, rest, '"').?;
        const pos = std.mem.indexOf(u8, rest, "pos=").?;
        try out.print(a, "{s} at {s}\n", .{ rest[0..q], rest[pos + 4 ..] });
    };
    return out.items;
}

/// Checks a unit, giving its diagnostics as text, each with its range's
/// end as a Trace's `diag` writes it when `ends`, and, for a Library, its
/// exports.
fn checkUnit(a: Allocator, source: []const u8, context: Context, exported: ?*[]const Export, ends: bool) ![]const u8 {
    const result = try parser.parse(a, source);
    var lines: lexer.Lines = try .init(a, source);
    var out: std.ArrayList(u8) = .empty;
    switch (result) {
        .failure => |d| {
            const p = lines.position(d.offset);
            try out.print(a, "{s} at {d}:{d}", .{ d.code.spelling(), p.line, p.column });
            const e = lines.position(d.end);
            if (ends) try out.print(a, " end={d}:{d}", .{ e.line, e.column });
            try out.append(a, '\n');
        },
        .tree => |*tree| {
            const checked = try check(a, tree, context);
            for (checked.diagnostics) |d| {
                const p = d.position(&lines);
                try out.print(a, "{s} at {d}:{d}", .{ d.code.spelling(), p.line, p.column });
                const e = d.endPosition(&lines);
                if (ends) try out.print(a, " end={d}:{d}", .{ e.line, e.column });
                try out.append(a, '\n');
            }
            if (exported) |e| e.* = try exports(a, tree, &checked);
        },
    }
    return out.items;
}

test "every corpus unit gives the diagnostics its case expects" {
    const io = testing.io;
    var arena: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var dir = try std.Io.Dir.cwd().openDir(io, "../../corpus", .{ .iterate = true });
    defer dir.close(io);
    var walker = try dir.walk(testing.allocator);
    defer walker.deinit();
    var failures: usize = 0;
    var units: usize = 0;
    while (try walker.next(io)) |entry| if (entry.kind == .file and std.mem.eql(u8, entry.basename, "case.toml")) {
        const case = std.fs.path.dirname(entry.path) orelse continue;
        // Cases whose diagnostics need an Operation's Shapes, a Text Pattern
        // program, a run, a Library's calls held to its importer's Grants, or
        // a Grant revoked before a Reload, or a Reload, Extend or Library
        // replacement refused: the runner's. Object-kind
        // declarations (`*-properties`, `implicit-property-targets`) are too.
        if (among(case, &.{
            "load-diagnostics/object-properties",       "load-diagnostics/pattern-too-large",         "load-diagnostics/initialiser-failed",
            "text-patterns/pattern-size-literal-limit", "capabilities/effect-reload-carry",           "capabilities/effect-replace-library",
            "capabilities/load-checks",                 "capabilities/revoke-in-flight",              "libraries/caller-capabilities",
            "libraries/needs-transitive",               "reload/replacement-transitive",              "tell-block/library",
            "examples/tenants-globex",                  "load-diagnostics/implicit-property-targets", "capabilities/host-commands-library",
            "capabilities/host-commands-load-checks",   "capabilities/argument-labels-library",       "capabilities/argument-labels-load-checks",
            "libraries/needs-diamond",                  "reload/forbid-suspension",                   "libraries/ask-word-needs",
            "load-diagnostics/mode-and-arguments",      "builtins/literal-shapes",                    "functions/parameter-shapes",
            "reload/replacement-private-suspension",
        })) continue;
        const toml = try dir.readFileAlloc(io, entry.path, a, .unlimited);
        const trace = dir.readFileAlloc(io, try std.fmt.allocPrint(a, "{s}/case.trace", .{case}), a, .unlimited) catch "";
        const all = (try @import("../corpus/case.zig").read(a, toml)).units;
        // Libraries first, until each sees the exports of those it imports.
        var libraries: std.ArrayList(Library) = .empty;
        for (all) |u| if (u.library) try libraries.append(a, .{ .name = u.name, .exports = &.{} });
        for (0..libraries.items.len + 1) |_| {
            var i: usize = 0;
            for (all) |u| if (u.library) {
                const source = try dir.readFileAlloc(io, try std.fmt.allocPrint(a, "{s}/{s}", .{ case, u.source }), a, .unlimited);
                var exported: []const Export = &.{};
                _ = try checkUnit(a, source, .{ .library = true, .libraries = libraries.items }, &exported, false);
                libraries.items[i].exports = exported;
                i += 1;
            };
        }
        for (all) |u| {
            if (u.source.len == 0) continue;
            const source = try dir.readFileAlloc(io, try std.fmt.allocPrint(a, "{s}/{s}", .{ case, u.source }), a, .unlimited);
            const expected = try expectedDiagnostics(a, trace, u.name);
            // Ranges once the case's `diag` records give them (#2333).
            const ends = std.mem.indexOf(u8, expected, " end=") != null;
            const got = try checkUnit(a, source, .{ .library = u.library, .objects = u.objects, .grants = if (u.library) null else u.grants, .libraries = libraries.items, .forbid_suspension = u.forbid_suspension }, null, ends);
            units += 1;
            if (!std.mem.eql(u8, got, expected)) {
                failures += 1;
                std.debug.print("{s}/{s}:\n  expected:\n{s}  got:\n{s}", .{ case, u.source, expected, got });
            }
        }
    };
    try testing.expect(units > 400);
    try testing.expectEqual(@as(usize, 0), failures);
}

test "named Shapes: `bad shape` at load, and `is a` with a Shape (ADR 0168)" {
    const cases = [_]struct { []const u8, []const u8 }{
        .{ "shape S is {a: Missing}", "bad shape at 1:16\n" },
        .{ "constant C = \"text\"\nshape S is C", "bad shape at 2:12\n" },
        .{ "shape S is a quantity of colour", "bad shape at 1:26\n" },
        .{ "shape S is {a: text, b: text, a: number}", "bad shape at 1:31\n" },
        .{ "shape S is {\"a\": text, a: number}", "bad shape at 1:24\n" },
        .{ "shape text is number", "bad shape at 1:7\n" },
        .{ "shape any is number", "bad shape at 1:7\n" },
        .{ "shape GBP is number", "bad shape at 1:7\n" },
        .{ "shape days is number", "bad shape at 1:7\n" },
        .{ "shape length is number", "bad shape at 1:7\n" },
        .{ "shape S is list of S", "bad shape at 1:20\n" },
        .{ "shape A is {b: B}\nshape B is list of A", "bad shape at 1:16\n" },
        .{ "shape A is B\nshape B is A\nshape C is D\nshape D is C", "bad shape at 1:12\nbad shape at 3:12\n" },
        .{ "shape Late is Early\nshape Early is number or GBP or m/s", "" },
        .{ "constant S = 1\nconstant S = 2", "name clash at 2:10\n" },
        .{ "constant S = 1\nshape S is text", "name clash at 2:7\n" },
        .{ "shape S is text\nfunction S\nend S", "name clash at 2:10\n" },
        .{ "function S\nend S\nshape S is text", "name clash at 3:7\n" },
        .{ "script variable S\nshape S is text", "name clash at 2:7\n" },
        .{ "shape S is text\nscript variable S", "name clash at 2:17\n" },
        .{ "constant Line = \"number\"\non t x\n  put x is a Line into y\nend t", "unknown kind at 3:14\n" },
        .{ "shape Line is {sku: text}\non t x\n  put [x is a Line, x is not an Line] into y\nend t", "" },
    };
    for (cases) |c| try expectDiagnostics(c[0], .{}, c[1]);
    const context: Context = .{ .libraries = &.{.{ .name = "lib", .exports = &.{
        .{ .name = "Line", .kind = .constant, .shape = true },
        .{ .name = "Plain", .kind = .constant },
    } }} };
    try expectDiagnostics("use Line, Plain from lib\nshape S is list of Line\non t x\n  put x is a Line into y\nend t", context, "");
    try expectDiagnostics("use Line, Plain from lib\nshape S is list of Plain", context, "bad shape at 2:20\n");
}

test "map literal keys are duplicates across keyed and shorthand entries, never spreads (ADR 0189)" {
    try expectDiagnostics(
        \\on t a, b
        \\  put {a, b, offer: 1, to: 2} into m
        \\  put {a: 1, a: 2} into m
        \\  put {a, b: 1, a: 2} into m
        \\  put {...a, x: 1, ...a, x: 2} into m
        \\  put {...a, x: 1, ...a} into m
        \\  put {...a, a} into m
        \\  put {c} into m
        \\  put {...absent} into m
        \\end t
    , .{}, "duplicate key at 3:14\nduplicate key at 4:17\nduplicate key at 5:26\nunknown name at 8:8\nunknown name at 9:11\n");
}

test "a map literal with a spread is not closed, so its keys are not checked against a Shape (ADR 0189)" {
    const no_x = struct {
        fn call(_: *const anyopaque, _: usize, literal: Literal) bool {
            if (literal != .map) return true;
            for (literal.map) |k| if (std.mem.eql(u8, k, "x")) return false;
            return true;
        }
    };
    const grants = [_]Grant{.{ .name = "world", .operations = &.{
        .{ .name = "put", .mode = .fire_and_forget, .required = 1, .total = 1, .accepts = .{ .context = undefined, .call = no_x.call } },
    } }};
    try expectDiagnostics(
        \\on t a, x
        \\  tell world to put {x: 1}
        \\  tell world to put {x}
        \\  tell world to put {...a, x: 1}
        \\  tell world to put {y: 1}
        \\end t
    , .{ .grants = &grants }, "wrong argument at 2:21\nwrong argument at 3:21\n");
}
