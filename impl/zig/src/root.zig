//! The NorthTalk Zig Core. Hosts use it through include/talk.h; see README.md.

pub const unicode = @import("unicode/unicode.zig");
pub const decimal = @import("decimal/decimal.zig");
pub const value = @import("value.zig");
pub const units = @import("units.zig");
pub const builtins = @import("machine/builtins.zig");
pub const display = @import("display.zig");
pub const encoding = @import("encoding.zig");
pub const binary_value = @import("binary_value.zig");
pub const request_pump = @import("request_pump.zig");
pub const syntax = @import("syntax/syntax.zig");
pub const check = @import("check/check.zig");
pub const analysis = @import("analysis.zig");
pub const lower = @import("lower/lower.zig");
pub const machine = @import("machine/machine.zig");
pub const corpus_trace = @import("corpus/trace.zig");
pub const corpus_case = @import("corpus/case.zig");
pub const corpus_disassembly = @import("corpus/disassembly.zig");
pub const corpus_replay = @import("corpus/replay.zig");
pub const talk = @import("talk.zig");
pub const message = @import("message.zig");
pub const notify = @import("notify/router.zig");

/// Tables generated from the Spec's Data Files by tools/zig/generate.ts and
/// tools/unicode/generate.ts. Never edit them by hand.
pub const generated = struct {
    pub const corpus = @import("generated/corpus.zig");
    pub const costs = @import("generated/costs.zig");
    pub const diagnostics = @import("generated/diagnostics.zig");
    pub const errors = @import("generated/errors.zig");
    pub const grammar = @import("generated/grammar.zig");
    pub const limits = @import("generated/limits.zig");
    pub const machine = @import("generated/machine.zig");
    pub const opcodes = @import("generated/opcodes.zig");
    pub const rates = @import("generated/rates.zig");
    pub const stdlib = @import("generated/stdlib.zig");
    pub const stdlib_sources = @import("generated/stdlib_sources.zig");
    pub const unicode = @import("generated/unicode.zig");
    pub const units = @import("generated/units.zig");
    pub const version = @import("generated/version.zig");
};

comptime {
    // Keeps talk.h's exports in every build.
    _ = talk;
    // And the Message Layer's, in the wasm32-wasi build.
    _ = message;
    _ = @import("message/wasm.zig");
    _ = notify;
}

test {
    _ = unicode;
    _ = decimal;
    _ = value;
    _ = display;
    _ = encoding;
    _ = binary_value;
    _ = request_pump;
    _ = @import("exchange.zig");
    _ = @import("need.zig");
    _ = @import("envelope_codec.zig");
    _ = syntax;
    _ = check;
    _ = analysis;
    _ = lower;
    _ = machine;
    _ = @import("sort.zig");
    _ = @import("ids.zig");
    _ = @import("machine/chunks.zig");
    _ = @import("machine/binary.zig");
    _ = @import("machine/http_fetch.zig");
    _ = @import("machine/convert.zig");
    _ = @import("machine/matcher.zig");
    _ = @import("machine/capabilities.zig");
    _ = @import("machine/standard.zig");
    _ = @import("machine/sqlite.zig");
    _ = @import("machine/objects.zig");
    _ = @import("machine/builtins.zig");
    _ = @import("machine/random.zig");
    _ = @import("machine/group_allocator.zig");
    _ = @import("machine/nothing_defaults_test.zig");
    _ = @import("machine/map_literals_test.zig");
    _ = @import("machine/restricted_test.zig");
    _ = @import("machine/metering_test.zig");
    _ = @import("machine/musical_wait_test.zig");
    _ = @import("machine/verify.zig");
    _ = @import("machine/reports.zig");
    _ = @import("machine/clause_charge_test.zig");
    _ = @import("machine/fast_steps_test.zig");
    _ = @import("machine/error_during_test.zig");
    _ = @import("machine/lifecycle_test.zig");
    _ = @import("machine/batch_reload_test.zig");
    _ = @import("precise_arena.zig");
    _ = @import("process_allocator.zig");
    _ = @import("machine/load_memory_test.zig");
    _ = @import("machine/extend_veto_test.zig");
    _ = @import("machine/library_binding_test.zig");
    _ = @import("machine/crossing_test.zig");
    _ = @import("machine/elements_test.zig");
    _ = @import("machine/waits.zig");
    _ = @import("machine/run_lifecycle.zig");
    _ = @import("machine/wait_for_guard_test.zig");
    _ = @import("machine/join_modes_test.zig");
    _ = @import("machine/wait_range_test.zig");
    _ = @import("machine/list_write_test.zig");
    _ = @import("machine/text_concat_test.zig");
    _ = notify;
    _ = @import("decimal/transcendental.zig");
    _ = @import("pattern.zig");
    _ = corpus_trace;
    _ = corpus_case;
    _ = corpus_disassembly;
    _ = corpus_replay;
    _ = @import("dates.zig");
    _ = talk;
    _ = message;
}
