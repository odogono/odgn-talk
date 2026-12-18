# 8. The Abstract Machine and the Cost Model

_Draws on:_ [ADR 0001](../docs/adr/0001-value-semantics.md), [ADR 0006](../docs/adr/0006-limit-faults-roll-back-the-segment.md), [ADR 0009](../docs/adr/0009-twin-cores-held-to-bit-for-bit-parity.md), [ADR 0010](../docs/adr/0010-normative-lowering-onto-a-stack-abstract-machine.md), [ADR 0013](../docs/adr/0013-binary-patterns-are-sequential-destructuring.md), [ADR 0017](../docs/adr/0017-errors-are-plain-maps-raised-with-throw-and-caught-by-destructuring.md), [ADR 0020](../docs/adr/0020-scripts-share-code-through-stateless-libraries.md), [ADR 0021](../docs/adr/0021-the-stdlib-is-a-small-built-in-core-plus-libraries-written-in-the-language.md), [ADR 0025](../docs/adr/0025-lambdas-are-first-class-function-values-that-run-in-their-home-script.md), [ADR 0026](../docs/adr/0026-a-join-starts-several-calls-from-one-run-and-suspends-once.md), [ADR 0035](../docs/adr/0035-trailing-function-parameters-may-have-constant-defaults.md), [ADR 0037](../docs/adr/0037-errors-raised-in-stdlib-code-point-at-the-scripts-call.md), [ADR 0053](../docs/adr/0053-backticks-interpolate-and-raw-fences-preserve-text.md), [ADR 0060](../docs/adr/0060-errors-may-transfer-to-named-recovery-offers-chosen-before-unwinding.md), [ADR 0063](../docs/adr/0063-a-tell-block-calls-several-operations-of-one-grant.md), [ADR 0073](../docs/adr/0073-a-timeout-block-sets-one-deadline-for-the-waits-written-inside-it.md), [ADR 0186](../docs/adr/0186-conditional-expressions-use-prefix-if-then-else.md), [ADR 0192](../docs/adr/0192-functions-may-require-a-shape-of-a-parameter.md), [ADR 0193](../docs/adr/0193-an-immediate-operation-may-be-asked-in-parentheses-inside-an-expression.md), [ADR 0199](../docs/adr/0199-joins-support-racing-with-first-and-settling-with-each.md).

Every Script and Library compiles to a code unit for one Abstract Machine: a stack machine with numbered local slots. The instruction set, and the exact instructions each construct lowers to, are normative, including which local slot each name gets and the order of the constant pool ([ADR 0010](../docs/adr/0010-normative-lowering-onto-a-stack-abstract-machine.md)). Each instruction is one language-level operation, and is charged Fuel by the Cost Model. So both Cores charge the same Fuel, fault at the same instruction and report the same positions, and a Disassembly Case can pin a Script's lowering exactly ([chapter 11](11-the-trace-and-conformance.md)).

## The machine's state

Every catch uses two-phase search: dispatch tests run before failed frames or cleanup are discarded. An error escaping a Recovery policy follows [chapter 6](06-errors-and-limits.md#catching): its exited policy and retained cleanup run before the search goes on outward from the catching try. [The Unwind Table](#the-unwind-table) defines retained and active control, including nested policy, cleanup and transfer; [chapter 10](10-save-and-restore.md#what-a-save-holds) defines how that state is saved.

The state is defined abstractly. A Core may represent it any way it likes, as long as it behaves as stated here.

- **A Group** holds its Scripts, in the order they were loaded, and the code units of its Libraries, with the Clock reading, the input queue and the counters for ids ([chapter 5](05-handlers-messages-and-scheduling.md), [chapter 9](09-embedding.md)).
- **A Script** holds its code unit, its Script Variables (one slot each, in declaration order), the values of its code unit's definitions, its mailbox and work queue, its Runs, each clause's queue of parked Runs, and the named Grants disabled by failed abandonment.
- **A Run** holds:
  - its stack of frames, and its status: running, ready, suspended, parked or preempted
  - the Fuel and allocation it has used, and the Cleanup Budget spent
  - its Segment ordinal, open Capability Scope slots in opening order, and optional participating named Grant ([lifecycle contract](embedding/scoped-effects.md)); bookkeeping is bounded by the finite Grants and scope names, adds no Script allocation, and prevents saving while live
  - its segment base: the Script Variables' bindings when its Segment began, for rollback ([ADR 0006](../docs/adr/0006-limit-faults-roll-back-the-segment.md))
  - its Delivery: the message's name and arguments, `me`, `the target`, its delivery id, and its open Verdict, if it holds one
  - while it dispatches, the Handler and the number of the clause being tried, and the arguments
  - while it waits, its wait: for `wait`, its deadline; for `wait-for` and `wait-for-any`, the event entry, the values the instruction popped, each `after` branch's deadline, and its place in the order waits began
  - its pending calls, each with its call id, and for an open Join, its mode (`all`, `first` or `each`), each member in start order with its optional Result Target destination, and any retained answers or failure(s)
  - its cleanup stack: one entry per `finally` block it is running because of an Error, cancellation or pending acceptance/offer transfer, giving the control activation, entry, Error or transfer mode, and progress
  - its dispatch-context stack: each original Error and fault position, retained continuations, the try being dispatched, owner-local reference, activation, selection boundary, pending target and arguments, attempt number and cleanup progress
  - its per-Run offer-attempt counter, initially zero, preserved across preemption and restore
- **A frame** holds its code unit, its body, its pc (an instruction index in the code unit), its locals (as many as the body table says, [below](#bodies)) and its operand stack. A new frame's locals are all Nothing, apart from the arguments.
- **A dispatch activation** has its own PC and operand stack, initialized with its owner's outer iterator prefix and the dispatched Error, while reading and writing the owner's actual locals. Original failed PCs and stacks remain retained. A nested context may refer to an earlier activation's continuation; the ultimate local owner is a real frame. Ownership and continuation references are acyclic control references, never Script Values or Trace ids.
- **A Function Value** is its Home Script, its body (a code unit and a body index, or an imported function), its captured values and its may-suspend flag. It is stale when, since it was made, its Home Script has stopped or reloaded, or its code has been replaced. Extending the Script doesn't make it stale ([chapter 10](10-save-and-restore.md#extend-script)) ([chapter 3](03-values.md#function-values)).
- **Values on the operand stack** are Script values, plus five internal values that only instructions can see, and that are plain data too:
  - an **iterator**: a list, map, Path or range snapshot and a position, or a count left
  - a **stepped iterator**: an integer range snapshot, a signed nonzero canonical integer step, and an optional next canonical integer cursor ([ADR 0200](../docs/adr/0200-repeat-for-each-can-walk-an-integer-range-by-a-signed-step.md))
  - a **replacement**: a text, its Matches, a position and the pieces so far
  - a **reader**: Bytes, a position and the bits left over from a bit field
  - a **deadline**: a Timeout Block's mathematical microsecond deadline and its duration ([ADR 0073](../docs/adr/0073-a-timeout-block-sets-one-deadline-for-the-waits-written-inside-it.md))

## Code units

A code unit is the compiled form of one Script, Library or Script extension. It holds, in order:

1. **The constant pool:** each distinct constant, in the order the lowering first uses it. A Lambda's or an event test's body is lowered where its construct appears, so its constants are numbered there. A constant is a number, a Quantity, a text, `true`, `false` or `nothing`, a Built-in Constant by name, a list of map keys, a Text Pattern with no splices, a Text Pattern template whose splices are numbered `${1}`, `${2}`, …, a list of bit-field widths, or the empty Bytes `<<>>`.
2. **The definitions:** first each Constant that a `use` line imports or the unit declares, in source order, then each function parameter's default, in source order. The initialiser computes the unit's own ones when the unit loads.
3. **The variables:** the Script Variables, in declaration order.
4. **The objects:** each well-known object name and Script name the code uses, in first-use order. The Host binds them at load ([chapter 9](09-embedding.md)).
5. **The body table** ([below](#bodies)).
6. **The code:** one array of instructions for every body, each body's a contiguous range, in body order.
7. **The Unwind Table** ([below](#the-unwind-table)).
8. **The offer records:** each owning body, outer iterator depth and after-try PC, followed by its ordered descriptors (Name, parameter slot list and action-entry PC). Only tries declaring offers have records.
9. **The event table** ([below](#the-event-table)).

- **Code positions:** a code position is a code unit and an instruction index in it, so a Run paused inside Library code is still a position a Snapshot can hold ([ADR 0020](../docs/adr/0020-scripts-share-code-through-stateless-libraries.md)).
- **Code identity** covers the source, the language and Cost Model versions, and the identities of the Libraries it imports ([chapter 7](07-libraries-and-the-standard-library.md)).

An extension keeps the older code units unchanged. Its variables table starts with all existing Script Variables in declaration order, followed by its new ones. Its definitions start with the existing Constants in declaration order across the Script and its extensions, followed by its own definitions in the order above. Existing local functions, Handlers and Constants are linked as imports from `@<unit>`, where `<unit>` is the code unit that declares them; names already imported from a Library keep that Library link. Calls and Function Values use the same imported-call and imported-function instructions as Library imports, with the same charges. The extension's initialiser computes only its new definitions and variables ([chapter 10](10-save-and-restore.md#extend-script)).

### Bodies

The body table lists every body of the code unit, in this order:

1. **The initialiser**, body 0, named `initialiser`. Every newly allocated Script Variable slot starts as Nothing. A Script Variable declared without `=` emits no initialiser instructions. The initialiser first evaluates each named Shape the unit declares, each after the unit's named Shapes it names: depth-first from each in source order, so a Shape that names one declared below it still finds that one's value ([ADR 0203](../docs/adr/0203-a-named-shape-reads-the-shapes-it-names-from-their-constants.md)). A Name of another named Shape inside one, local or imported, lowers to `load-definition` of that Shape. Then it evaluates each explicitly written Script Variable initial value, each other Constant and each parameter default, in source order. It stores each with `store-var` or `store-definition`, and ends with `const nothing` and `return`. It runs once, when the unit loads. An explicit `= nothing` still emits `const nothing` and `store-var`.
2. **Each function, and each Handler Clause,** in source order. A Handler's clauses are numbered from 1, in source order. A Fallback Handler's clauses are bodies of kind `fallback`, named `any message`, numbered from 1 in source order, each with one parameter, the message map ([chapter 5](05-handlers-messages-and-scheduling.md#the-fallback-handler)).
3. **Each Lambda and each event test,** in the order the lowering reaches it: in the initialiser first, then in each declaration in source order.

Each entry gives the body's kind (`init`, `function`, `handler`, `fallback`, `lambda` or `event`), its name, its clause number, its parameters, its defaults, its number of captures, its number of locals, whether it may suspend, and its range of instructions. A Lambda is named by its enclosing body's name, then its position (`compare:25:8`, `compare:25:8:25:20` for a Lambda inside it, and `initialiser:3:14` for one in a Constant), and an event test by its message.

- **May suspend:** a body may suspend when it holds a Suspension Point instruction (`suspends` in the table below). For a Lambda, the flag is part of the Function Value ([ADR 0025](../docs/adr/0025-lambdas-are-first-class-function-values-that-run-in-their-home-script.md)). A Handler that may suspend is one whose body may, or that calls one that may, found by the loader over the call graph ([chapter 5](05-handlers-messages-and-scheduling.md)).

### Slots

Each body numbers its locals from 0, in this order:

1. **Slot 0** is `it`.
2. **The arguments,** from slot 1: for a function, its parameters. For a Handler Clause, a Lambda or an event test, one slot per parameter: a parameter that is a plain name is that name's slot, and any other pattern's argument has a slot of its own.
3. **The names a parameter pattern binds**, left to right.
4. **The captures** of a Lambda or an event test, in the order its code first names them ([Lambdas](#calls-lambdas-and-function-values)).
5. **The body's other locals**, in the order their first binding sites appear in the source ([chapter 4](04-expressions-and-statements.md#bodies-and-locals)). A binding site is a name in a pattern, a Capture written in a Text Pattern that binds, a Container's root or an offer parameter Name, and one inside a nested Lambda doesn't count. An offer parameter that binds an existing local uses that local's existing slot.
6. **Temps:** a lowering that needs a slot of its own takes the lowest-numbered temp that isn't in use, or else a new slot after all the others. It releases the temp when the construct that took it has been lowered, as each rule below says.

## The instruction set

Each instruction's operands, stack effect and Error Codes are in [`machine.toml`](data/machine.toml). A count such as `count + 1` is given by the instruction's operand of that kind. An `event` operand counts the values its entry takes ([below](#the-event-table)). An instruction with a label either continues with the next instruction, or jumps and leaves what "on a jump" says.

The operand kinds:

<!-- generated: machine.operands -->

| Operand kind | Is |
| --- | --- |
| `name` | a case-sensitive plain Name |
| `constant` | an index into the code unit's constant pool, shown with the constant |
| `local` | a local slot of the current body, shown with its name |
| `variable` | a Script Variable's slot, shown with its name |
| `definition` | a Constant of the code unit or of an Import, shown by its name in the definitions |
| `body` | a body of the code unit, shown by its index, with its name |
| `import` | an imported function, Handler or Constant, shown as library:name |
| `builtin` | a Built-in function, shown by name |
| `handler` | a Handler of the code unit, or an imported one, shown by name |
| `grant` | a Grant, by the name the Script uses |
| `operation` | an Operation name |
| `message` | a message name |
| `object` | a well-known object or Script name, shown by name |
| `label` | an instruction index in the same body, shown as the code's indices are |
| `count` | a non-negative integer |
| `index` | a positive integer |
| `kind` | a kind name, `integer`, or a Unit, as written after `is a`, `as` or `can be` |
| `chunk` | a chunk kind: character, word, line, item, byte or code point |
| `property` | a Built-in property name |
| `key` | a map key, shown as text in the display form |
| `fold` | `fold` if the operation ignores case, and absent otherwise |
| `field` | a Binary Pattern field type: an integer type with its byte order, or a size unit |
| `event` | an entry of the code unit's event table |
| `code` | an Error Code from errors.toml |
| `target-kind` | local or variable; present together with target |
| `target` | a non-negative writable slot in the member start frame/body or its Script Variables; present together with target-kind |
| `join-mode` | `first` or `each` for racing or settled Joins, and absent for `all` |

<!-- end -->

### Values and slots

<!-- generated: machine.values -->

| Instruction | Operands | Pops | Pushes | Does | Raises |
| --- | --- | --- | --- | --- | --- |
| `const` | `constant` | 0 | 1 | Pushes a constant from the pool |  |
| `pop` |  | 1 | 0 | Discards the top value |  |
| `load` | `local` | 0 | 1 | Pushes a local |  |
| `store` | `local` | 1 | 0 | Pops a value into a local |  |
| `move` | `local`, `local` | 0 | 0 | Copies the first local into the second, which commits a pattern's binding |  |
| `load-var` | `variable` | 0 | 1 | Pushes a Script Variable | `restricted operation` |
| `store-var` | `variable` | 1 | 0 | Pops a value into a Script Variable | `restricted operation` |
| `load-definition` | `definition` | 0 | 1 | Pushes a Constant, the code unit's own or an imported one |  |
| `store-definition` | `definition` | 1 | 0 | Pops a Constant's value, in the code unit's initialiser only | `restricted operation` |
| `load-object` | `object` | 0 | 1 | Pushes the well-known Host Object bound to a name at load, or a Script's name, which its `send` checks the Group holds | `restricted operation` |
| `me` |  | 0 | 1 | Pushes `me` | `restricted operation` |
| `target` |  | 0 | 1 | Pushes `the target` | `restricted operation` |

<!-- end -->

### Control

<!-- generated: machine.control -->

| Instruction | Operands | Pops | Pushes | Does | Raises |
| --- | --- | --- | --- | --- | --- |
| `jump` | `label` | 0 | 0 | Continues at the label |  |
| `hold` |  | 0 | 0 | Opens a `set`'s landing hold: a Stop, cancel or rewind made before the next `set-property` or raise lands after it |  |
| `branch-not-nothing` | `label` | 1 | 1, 1 on a jump | Preserves the top value and continues at the label if it is not Nothing |  |
| `branch-false` | `label` | 1 | 0 | Pops a boolean and continues at the label if it is false | `wrong kind` |
| `branch-true` | `label` | 1 | 0 | Pops a boolean and continues at the label if it is true | `wrong kind` |
| `check-boolean` |  | 1 | 1 | Raises `wrong kind` unless the top value is a boolean | `wrong kind` |
| `not` |  | 1 | 1 | Negates a boolean | `wrong kind` |

<!-- end -->

### Operators

Each operator does what [chapter 3](03-values.md) and [chapter 4](04-expressions-and-statements.md#operators) say, on the two values it pops, the first pushed being the left operand.

<!-- generated: machine.operators -->

| Instruction | Operands | Pops | Pushes | Does | Raises |
| --- | --- | --- | --- | --- | --- |
| `add` |  | 2 | 1 | `a + b` | `wrong kind`, `incompatible units`, `overflow`, `out of range` |
| `subtract` |  | 2 | 1 | `a - b` | `wrong kind`, `incompatible units`, `overflow`, `out of range` |
| `multiply` |  | 2 | 1 | `a * b` | `wrong kind`, `incompatible units`, `overflow` |
| `divide` |  | 2 | 1 | `a / b` | `wrong kind`, `incompatible units`, `overflow`, `division by zero` |
| `div` |  | 2 | 1 | `a div b` | `wrong kind`, `overflow`, `division by zero` |
| `mod` |  | 2 | 1 | `a mod b` | `wrong kind`, `division by zero` |
| `power` |  | 2 | 1 | `a ^ b` | `wrong kind`, `incompatible units`, `overflow`, `division by zero`, `out of domain` |
| `negate` |  | 1 | 1 | Unary `-a` | `wrong kind` |
| `concat` |  | 2 | 1 | `a & b` |  |
| `range` |  | 2 | 1 | `a..b` | `wrong kind`, `incompatible units` |
| `equal` | `fold` (optional) | 2 | 1 | `a = b`, and `a is b` |  |
| `not-equal` | `fold` (optional) | 2 | 1 | `a <> b`, and `a is not b` |  |
| `less` | `fold` (optional) | 2 | 1 | `a < b` | `can't compare` |
| `greater` | `fold` (optional) | 2 | 1 | `a > b` | `can't compare` |
| `less-or-equal` | `fold` (optional) | 2 | 1 | `a <= b` | `can't compare` |
| `greater-or-equal` | `fold` (optional) | 2 | 1 | `a >= b` | `can't compare` |
| `member` | `fold` (optional) | 2 | 1 | `a is in b` | `wrong kind`, `can't compare` |
| `is-kind` | `kind` | 1 | 1 | `a is a K`, and `a is an integer` |  |
| `check-kind` | `kind` | 1 | 0 | Checks a `function` Parameter Shape for a kind or `integer`, raising `wrong kind` on mismatch | `wrong kind` |
| `is-empty` |  | 1 | 1 | `a is empty` |  |
| `can-convert` | `kind` | 1 | 1 | `a can be K` |  |
| `convert` | `kind` | 1 | 1 | `a as K` | `can't convert`, `out of range` |
| `contains` | `fold` (optional) | 2 | 1 | `a contains b` | `wrong kind` |
| `begins-with` | `fold` (optional) | 2 | 1 | `a begins with b` | `wrong kind` |
| `ends-with` | `fold` (optional) | 2 | 1 | `a ends with b` | `wrong kind` |
| `matches` | `fold` (optional) | 2 | 1 | `a matches b` | `wrong kind` |

<!-- end -->

### Keys, properties and chunks

<!-- generated: machine.access -->

| Instruction | Operands | Pops | Pushes | Does | Raises |
| --- | --- | --- | --- | --- | --- |
| `get-key` | `key` | 1 | 1 | `the k of x`: a map's value, or a Host Object's property | `wrong kind`, `object gone`, `restricted operation` |
| `get-key-computed` |  | 2 | 1 | `the (k) of x`, with the key below the value | `wrong kind`, `object gone`, `restricted operation` |
| `get-optional-key` | `key` | 1 | 1 | `the optional k of x`: reads the key `k` of a map, or gives Nothing for a missing key or a Nothing receiver; on a Host Object it is `get-key`; any other receiver is `wrong kind` | `wrong kind`, `object gone` |
| `get-optional-key-computed` |  | 2 | 1 | `the optional (k) of x`, with the key below the receiver: after both are evaluated, the key must be text, then reads as `get-optional-key` does | `wrong kind`, `object gone` |
| `get-element` |  | 2 | 1 | `element s of o`: pops the Host Object and, below it, the selector, and pushes the member the Object Kind's collection gives, or Nothing | `wrong kind`, `object gone`, `out of domain`, `restricted operation` |
| `count-elements` |  | 1 | 1 | `the number of elements of o`: pops the Host Object and pushes its collection's count | `wrong kind`, `object gone`, `out of domain`, `restricted operation` |
| `list-elements` |  | 1 | 1 | `the elements of o`, and the walk of an element Whose Clause: pops the Host Object and pushes a list of its collection's members | `wrong kind`, `object gone`, `out of domain`, `restricted operation` |
| `property` | `property` | 1 | 1 | `the p of x`, for a Built-in property | `wrong kind` |
| `property-delimited` | `property` | 2 | 1 | `the items of x delimited by d`, with the delimiter on top | `wrong kind`, `out of range` |
| `chunk-get` | `chunk` | 2 | 1 | One chunk level: pops the value, then its index, and pushes the chunk | `wrong kind` |
| `chunk-get-delimited` | `chunk` | 3 | 1 | An `item` level with its delimiter: pops the delimiter, the value and the index | `wrong kind`, `out of range` |
| `chunk-set` | `chunk` | 3 | 1 | One chunk level of a write: pops the new part, the whole and the index, and pushes the new whole | `wrong kind`, `out of range` |
| `chunk-set-delimited` | `chunk` | 4 | 1 | An `item` level of a write, with its delimiter on top | `wrong kind`, `out of range` |
| `chunk-delete` | `chunk` | 2 | 1 | `delete` of one chunk level: pops the whole and the index, and pushes the new whole | `wrong kind` |
| `chunk-delete-delimited` | `chunk` | 3 | 1 | `delete` of an `item` level, with its delimiter on top | `wrong kind`, `out of range` |
| `test-chunk` | `chunk`, `label` | 2 | 0 | For `delete`: pops the value and the index, and jumps to the label if that chunk isn't there | `wrong kind` |
| `test-chunk-delimited` | `chunk`, `label` | 3 | 0 | `test-chunk` for an `item` level with its delimiter on top | `wrong kind`, `out of range` |
| `test-key` | `key`, `label` | 1 | 0 | For `delete`: pops a map, and jumps to the label if it has no such key | `wrong kind` |
| `test-key-computed` | `label` | 2 | 0 | `test-key` with the key below the map | `wrong kind` |
| `set-key` | `key` | 2 | 1 | One key level of a write: pops the new value and the map, and pushes the new map | `wrong kind` |
| `set-key-computed` |  | 3 | 1 | A computed key level of a write: pops the new value, the map and the key | `wrong kind` |
| `delete-key` | `key` | 1 | 1 | `delete` of a key: pops the map, and pushes it without the key | `wrong kind` |
| `delete-key-computed` |  | 2 | 1 | `delete` of a computed key: pops the map and the key | `wrong kind` |
| `append` |  | 2 | 1 | `put e after c`: pops `e` and the current value, and pushes the new value | `wrong kind` |
| `prepend` |  | 2 | 1 | `put e before c` | `wrong kind` |
| `append-all` |  | 2 | 1 | `put ...e after c` | `wrong kind` |
| `prepend-all` |  | 2 | 1 | `put ...e before c` | `wrong kind` |
| `set-property` | `key` | 2 | 0 | `set the p of o to e`: pops the value and the Host Object, and calls the Host's `Set` | `wrong kind`, `read only`, `object gone`, `restricted operation` |
| `set-property-computed` |  | 3 | 0 | `set the (k) of o to e`: pops the value, the Host Object and the key | `wrong kind`, `read only`, `object gone`, `restricted operation` |
| `path-get` |  | 2 | 1 | `x at p`: pops the Path and the value below it, and pushes the value the Path locates, or Nothing when a step is missing or reaches Nothing | `wrong kind` |
| `path-set` |  | 3 | 1 | A Path level of a write: pops the new part, the whole and the Path, and pushes the new whole, as `withPath` builds it | `wrong kind`, `out of range` |
| `path-delete` |  | 2 | 1 | `delete` of a Path level: pops the whole and the Path, and pushes the new whole, as `withoutPath` builds it | `wrong kind`, `out of domain` |

<!-- end -->

### Building values

<!-- generated: machine.building -->

| Instruction | Operands | Pops | Pushes | Does | Raises |
| --- | --- | --- | --- | --- | --- |
| `list` | `count` | count | 1 | Pops `count` values and pushes them as a list, the deepest first |  |
| `list-append` |  | 2 | 1 | Pops a value and a list, and pushes the list with the value added last |  |
| `list-extend` |  | 2 | 1 | `...e` in a list literal: pops a list and the list so far, and pushes them joined | `wrong kind` |
| `map` | `constant`, `count` | count | 1 | Pops `count` values and pushes a map with the keys the constant lists, in order |  |
| `map-extend` |  | 2 | 1 | `...e` or a later run of entries in a map literal: pops a map and the map so far, and pushes the map so far with each of the popped map's entries put in turn, a later value winning | `wrong kind` |
| `make-pattern` | `constant`, `count` | count | 1 | Builds a Text Pattern from the constant's template and `count` spliced values | `wrong kind`, `can't convert` |
| `bytes-field` | `field` | 2 | 1 | One field of a `<< … >>` build: pops the value and the Bytes so far, and pushes them extended | `wrong kind`, `out of range` |
| `bytes-sized` | `field` | 3 | 1 | A `v as n bytes` field of a build: pops the size, the value and the Bytes so far, and pushes them extended | `wrong kind`, `out of range` |
| `bytes-bits` | `constant`, `count` | count + 1 | 1 | A run of `count` bit fields, with the widths the constant lists: pops their values and the Bytes so far | `wrong kind`, `out of range` |
| `match-all` |  | 2 | 1 | `every match of p in s`: pops the text and the pattern, and pushes the list of Matches | `wrong kind` |
| `replace-start` | `count` | 2 | 1 | Pops the text and the pattern, and pushes a replacement over its matches, only the first if `count` is 1 | `wrong kind` |
| `replace-next` | `label` | 1 | 2, 1 on a jump | Pushes the replacement's next Match, or jumps to the label when there are none |  |
| `replace-put` |  | 2 | 1 | Pops the text for the current Match, shown as `&` shows it, and the replacement |  |
| `replace-end` |  | 1 | 1 | Pops the replacement, and pushes the finished text |  |
| `make-closure` | `body`, `count` | count | 1 | Pops `count` captured values and pushes a Function Value of the Lambda body |  |
| `make-function` | `body` | 0 | 1 | Pushes a named function as a Function Value, with no captures |  |
| `make-imported-function` | `import` | 0 | 1 | Pushes an imported function as a Function Value |  |
| `make-path` | `count` | count | 1 | A run of a Path Literal's segments: pops `count` keys and positions, the first deepest, and pushes the Path of them | `wrong kind`, `out of range` |
| `path-join` |  | 2 | 1 | `${...e}` in a Path Literal, and joining runs: pops a Path or list and the Path so far, and pushes them joined | `wrong kind`, `out of range` |

<!-- end -->

### Calls

<!-- generated: machine.calls -->

| Instruction | Operands | Pops | Pushes | Does | Raises |
| --- | --- | --- | --- | --- | --- |
| `call` | `body`, `count` | count | 1 | Calls a function of the code unit with `count` arguments, and pushes its result |  |
| `call-import` | `import`, `count` | count | 1 | Calls an imported function with `count` arguments |  |
| `call-handler` | `handler`, `count` | count | 1 | Calls a Handler of the Script or an imported one, trying its clauses in order | `no match` |
| `call-handler-wait` (suspends) | `handler`, `count` | count | 1 | `name args and wait`: calls a Handler that may suspend, as `call-handler` does, and suspends when its body does | `no match`, `restricted operation` |
| `call-builtin` | `builtin`, `count` | count | 1 | Calls a Built-in function, charged by its own Cost Model key | `restricted operation` |
| `call-value` | `count` | count + 1 | 1 | Calls the Function Value below the `count` arguments, which must run here without suspending | `wrong kind`, `function gone`, `wrong arity`, `would suspend` |
| `call-restricted` |  | 2 | 1 | Calls the Function Value below one argument under an inherited restriction on effects and live state observations; emitted only by the trusted stdlib intrinsic | `wrong kind`, `function gone`, `wrong arity`, `would suspend` |
| `call-value-wait` (suspends) | `count` | count + 1 | 1 | `f(x) and wait`: calls a local Function Value, or sends a foreign one to its Home Script and waits | `wrong kind`, `function gone`, `wrong arity`, `mailbox full`, `send failed`, `timeout`, `scope open`, `restricted operation` |
| `return` |  | 1 | 0 | Ends the body with the popped value as its result |  |
| `clause-fail` |  | 0 | 0 | Ends a failed clause, test or branch body, so the Core tries the next |  |

<!-- end -->

### Destructuring

The test instructions never raise on a value of the wrong kind: they jump. A test pops its subject whether or not it jumps, and a Binary Pattern instruction that jumps pops its reader too.

<!-- generated: machine.patterns -->

| Instruction | Operands | Pops | Pushes | Does | Raises |
| --- | --- | --- | --- | --- | --- |
| `test-constant` | `constant`, `fold` (optional), `label` | 1 | 0 | Pops a value, and jumps to the label unless it `=` the constant |  |
| `test-equal` | `label` | 2 | 0 | Pops two values, and jumps to the label unless they are `=`, for a pin |  |
| `test-list` | `count`, `label` | 1 | 0 | Pops a value, and jumps unless it is a list of exactly `count` items |  |
| `test-list-at-least` | `count`, `label` | 1 | 0 | Pops a value, and jumps unless it is a list of `count` items or more |  |
| `list-item` | `index` | 1 | 1 | Pops a list the pattern has tested, and pushes its item at `index` |  |
| `list-rest` | `index` | 1 | 1 | Pops a list the pattern has tested, and pushes its items from `index` on |  |
| `test-map` | `label` | 1 | 0 | Pops a value, and jumps unless it is a map |  |
| `map-get` | `key`, `label` | 1 | 1 | Pops a map, and pushes its value under the key, or jumps if it has no such key |  |
| `match-whole` | `fold` (optional), `label` | 2 | 1 | Pops a Text Pattern and a value, and pushes the Captures map of a whole-text match, or jumps |  |
| `match-search` | `fold` (optional), `label` | 2 | 1 | Pops a Text Pattern and a value, and pushes the Captures map of the first match, or jumps |  |
| `bin-start` | `label` | 1 | 1 | Pops a value, and pushes a reader at its first byte, or jumps unless it is Bytes |  |
| `bin-literal` | `constant`, `label` | 1 | 1 | Reads the constant's bytes, or pops the reader and jumps if they differ or run out |  |
| `bin-int` | `field`, `label` | 1 | 2 | Reads an integer field and pushes it above the reader, or pops the reader and jumps |  |
| `bin-bits` | `constant`, `count`, `label` | 1 | count + 1 | Reads a run of `count` bit fields of the widths the constant lists, and pushes each above the reader |  |
| `bin-bytes` | `field`, `label` | 2 | 2 | Pops a size, and reads that many bytes, as Bytes or as text, above the reader, or pops the reader and jumps |  |
| `bin-rest` | `field`, `label` | 1 | 1 | Pops the reader, and pushes the bytes left, as Bytes or as text, or jumps if they don't decode |  |
| `bin-end` | `label` | 1 | 0 | Pops the reader, and jumps unless every byte was read |  |
| `test-path` | `label` | 2 | 1 | A Path Pattern: pops the Path and the value below it, and pushes the value the Path locates, or jumps if a step is missing or of the wrong kind |  |

<!-- end -->

### Loops

<!-- generated: machine.loops -->

| Instruction | Operands | Pops | Pushes | Does | Raises |
| --- | --- | --- | --- | --- | --- |
| `iterate` |  | 1 | 1 | Pops a list, a map, a Path or an integer range, and pushes an iterator over a snapshot of it | `wrong kind` |
| `iterate-by` |  | 2 | 1 | Pops a signed integer step and an integer range, and pushes a stepped iterator over it | `wrong kind`, `out of domain` |
| `iterate-times` |  | 1 | 1 | Pops a count, and pushes an iterator that runs that many times | `wrong kind`, `out of range` |
| `next` | `label` | 1 | 2, 1 on a jump | Pushes the iterator's next item above it, or jumps to the label, leaving the iterator, when there are none |  |

<!-- end -->

### Errors

<!-- generated: machine.errors -->

| Instruction | Operands | Pops | Pushes | Does | Raises |
| --- | --- | --- | --- | --- | --- |
| `throw` |  | 1 | 0 | `throw e`: raises the popped map or text | `bad throw` |
| `catch-accept` |  | 0 | 0 | Accepts an ordinary catch, runs exited cleanup scopes and continues in its real owner frame |  |
| `catch-next` |  | 0 | 0 | Disposes this catch dispatch activation and continues the search outward |  |
| `choose-offer` | `name`, `count` | count | 0 | Looks up the nearest eligible offer, validates exact arity and transfers after exited cleanup scopes | `offer unavailable`, `wrong arity`, `restricted operation` |
| `raise` | `code` | 0 | 0 | Raises a catalogue error that has no fields, such as `no match` |  |
| `end-cleanup` |  | 0 | 0 | Ends a `finally` block reached by an Error, cancellation or pending catch/offer transfer, which then goes on |  |

<!-- end -->

### Effects and suspension

<!-- generated: machine.effects -->

| Instruction | Operands | Pops | Pushes | Does | Raises |
| --- | --- | --- | --- | --- | --- |
| `ask` | `grant`, `operation`, `count` | count | 1 | Calls an immediate Operation, and pushes its result | `wrong kind`, `capability revoked`, `host error`, `capability disabled`, `scope already open`, `scope not open`, `scope in join`, `segment participant conflict`, `restricted operation` |
| `ask-wait` (suspends) | `grant`, `operation`, `count` | count | 1 | Calls a suspending Operation, and suspends until it answers | `wrong kind`, `capability revoked`, `host error`, `timeout`, `capability disabled`, `scope open`, `restricted operation` |
| `tell` | `grant`, `operation`, `count` | count | 0 | Calls a fire-and-forget Operation | `wrong kind`, `capability revoked`, `host error`, `capability disabled`, `restricted operation` |
| `send` | `message`, `count` | count + 1 | 0 | Pops the receiver and `count` arguments, and puts the message in the receiver's mailbox | `mailbox full`, `object gone`, `wrong kind`, `restricted operation` |
| `send-wait` (suspends) | `message`, `count` | count + 1 | 1 | Sends as `send` does, then suspends until the reply | `mailbox full`, `object gone`, `wrong kind`, `send failed`, `timeout`, `scope open`, `restricted operation` |
| `send-named` | `count` | count + 2 | 0 | Pops the receiver, `count` arguments and the message name below them, checks the name, and sends as `send` does | `bad message name`, `mailbox full`, `object gone`, `wrong kind`, `restricted operation` |
| `send-named-wait` (suspends) | `count` | count + 2 | 1 | Sends as `send-named` does, then suspends until the reply | `bad message name`, `mailbox full`, `object gone`, `wrong kind`, `send failed`, `timeout`, `scope open`, `restricted operation` |
| `send-spread` |  | 3 | 0 | A `send` with a spread: pops the receiver, the argument list and the message name below it, checks the name against the list's length, and sends as `send-named` does, and recording its optional Result Target for whole-Join success | `bad message name`, `mailbox full`, `object gone`, `wrong kind`, `restricted operation` |
| `send-spread-wait` (suspends) |  | 3 | 1 | Sends as `send-spread` does, then suspends until the reply | `bad message name`, `mailbox full`, `object gone`, `wrong kind`, `send failed`, `timeout`, `scope open`, `restricted operation` |
| `send-up` | `message`, `count` | count | 0 | A Command Call with no Handler: sends the message up the Message Path | `mailbox full`, `restricted operation` |
| `send-up-wait` (suspends) | `message`, `count` | count | 1 | `name args and wait` with no Handler: sends up the Message Path and waits | `mailbox full`, `send failed`, `timeout`, `scope open`, `restricted operation` |
| `wait` (suspends) |  | 1 | 0 | `wait d`: pops an exact duration, and suspends until it has passed | `wrong kind`, `scope open`, `restricted operation` |
| `wait-for` (suspends) | `event` | event | 1 | Suspends until an event of the entry arrives, and pushes the message, or Nothing on a timeout | `wrong kind`, `scope open`, `restricted operation` |
| `wait-for-any` (suspends) | `event` | event | 2 | The block `wait for`: suspends until a branch fires, and pushes its message or Nothing, then its number | `wrong kind`, `scope open`, `restricted operation` |
| `join-start` | `join-mode` (optional) | 0 | 0 | Starts a Join (`all` by default, or `first` / `each`) | `scope open`, `restricted operation` |
| `join-ask` | `grant`, `operation`, `count`, `target-kind` (optional), `target` (optional) | count | 0 | Starts a suspending Operation as a Join Member, recording its optional Result Target for whole-Join success without a registration charge or write | `wrong kind`, `capability revoked`, `capability disabled`, `restricted operation` |
| `join-send` | `message`, `count`, `target-kind` (optional), `target` (optional) | count + 1 | 0 | Starts a `send … and wait` as a Join Member, recording its optional Result Target for whole-Join success without a registration charge or write | `mailbox full`, `object gone`, `wrong kind`, `restricted operation` |
| `join-send-named` | `count`, `target-kind` (optional), `target` (optional) | count + 2 | 0 | Starts a `send (e) … and wait` as a Join Member, checking the name as `send-named` does, and recording its optional Result Target for whole-Join success | `bad message name`, `mailbox full`, `object gone`, `wrong kind`, `restricted operation` |
| `join-send-spread` | `target-kind` (optional), `target` (optional) | 3 | 0 | Starts a `send … and wait` with a spread as a Join Member, checking the name as `send-spread` does, and recording its optional Result Target for whole-Join success | `bad message name`, `mailbox full`, `object gone`, `wrong kind`, `restricted operation` |
| `join-end` (suspends) |  | 0 | 1 | a Join's closing `end` (optionally `end wait`): suspends according to the Join's mode (`all`, `first` or `each`), commits applicable Result Targets, and pushes its result; with no members pushes `[]` for `all`/`each` or raises `no winner` for `first` without suspending | `no winner`, `send failed`, `timeout`, `restricted operation` |
| `timeout-start` |  | 1 | 1 | `with timeout of d`: pops an exact duration, and pushes a deadline at the Pump's Clock reading plus it, or a copy of the enclosing block's deadline when that is no later | `wrong kind`, `restricted operation` |
| `timeout-end` |  | 1 | 0 | Pops a Timeout Block's deadline as control leaves the block | `restricted operation` |
| `veto` |  | 1 | 0 | Pops the reason, vetoes the Decision and ends the Run | `restricted operation` |
| `pass` | `message` | 0 | 0 | Ends the Run and sends its message on up the Message Path; a Fallback Handler's operand is `any message` | `restricted operation` |

<!-- end -->

## Running

- **One instruction at a time:** a frame runs the instruction at its pc, which then moves to the next one, or to a label.
- **Charges:** each instruction's whole charge applies at it, so a Run that can't cover it has its Limit Fault at that instruction ([ADR 0010](../docs/adr/0010-normative-lowering-onto-a-stack-abstract-machine.md)).
- **Preemption** happens only between instructions ([chapter 5](05-handlers-messages-and-scheduling.md#fuel-slices)).
- **Suspension** happens only at an instruction marked "suspends". The Run resumes at the next instruction, with the instruction's result pushed.
- **Errors** are raised by an instruction, at its position in the source map ([below](#the-source-map)), and unwind as the Unwind Table says ([chapter 6](06-errors-and-limits.md)).
- **A frame's place,** for the Unwind Table and for cancellation, is the instruction it is running, the Suspension Point it is suspended at, or, for a caller, the call instruction it is waiting on. A preempted frame's place is the instruction it will run next.

### Calls

- **Calling a body:** `call`, `call-import`, `call-handler` and `call-value` pop their arguments and push a new frame for the callee's body, with the arguments in slots 1 on and every other local Nothing. The callee's `return` pops its result and its frame, and pushes the result onto the caller's stack.
- **Defaults:** a call to a function that passes fewer arguments than it has parameters fills each missing one from its default's definition ([ADR 0035](../docs/adr/0035-trailing-function-parameters-may-have-constant-defaults.md)). The loader has checked the count.
- **Handlers:** `call-handler` and `call-handler-wait`, like a Delivery, try the Handler's clauses in order. For each clause whose parameter count matches the argument count, it pushes a frame for the clause body and runs it. A clause body that reaches `clause-fail` is popped, and the next clause is tried. If none matches, `call-handler` raises `no match`. A Delivery that may reach a Fallback Handler then tries the Script's `fallback` clauses the same way, with the message map `{name, args}` as their one argument, built without charge. If none of those matches either, it ends as `unhandled` ([chapter 5](05-handlers-messages-and-scheduling.md#the-fallback-handler)). Each clause tried is charged at its body's first instruction ([Charging](#charging)).
- **Built-ins:** `call-builtin` runs the Built-in in place, with no frame, as one instruction. It fills missing arguments from the Built-in's defaults.
- **Function Values:** `call-value` checks, in order, that the value is a Function Value, that it isn't stale, that its Home Script is this Script, that it can't suspend and that it takes that many arguments ([chapter 4](04-expressions-and-statements.md#calls)). `call-value-wait` makes the same local call, suspending if the body does, or sends a foreign call to the Home Script and waits for its reply.
- **Lambdas:** a Lambda body's frame has its captured values in its capture slots, from the Function Value.
- **Call depth:** a call that would pass the call depth limit is a Limit Fault at the call ([chapter 6](06-errors-and-limits.md)).

### Restricted stdlib callbacks

The private `restrictedCall(f, value)` entry in normative `map` source is a
Core intrinsic ([ADR 0081](../docs/adr/0081-mappings-compose-shapes-with-restricted-transformations.md)).
Its body has the ordinary local loads and return; the unary Function Value
call lowers to `call-restricted`, with no operands, instead of `call-value 1`.
Only the Core's loader of the pinned normative Standard Library source enables
this lowering. Script and Host Library compilation never enables it, including
identical source, a Library named `map`, a function named `restrictedCall`, or
caller-attributed error options. Compile caches keep trusted and ordinary
compilations distinct. The entry is private, cannot be imported or obtained as
a Function Value by Script code, and adds no public embedding or pure-call API.
Built-ins still never call Script code.

`call-restricted` reads the Function Value below its single argument. It applies
the same eligibility checks, in the same order, as `call-value 1`: Function kind,
live Home Script, same Home Script and non-suspending body, then accepted arity.
Defaults, captured locals and destructured parameters work as in an ordinary
call. On success it removes both operands and pushes a callback frame marked
**restricted**. The callback's return supplies one value to the caller. It pays
the `call` rate (8 Fuel, no allocation); its body pays ordinary instruction costs.
Invalid calls retain ordinary call-error charging and call-depth fault rules.

Each frame carries its restriction, inherited by every synchronous callee.
Nested restricted calls cannot relax an inherited restriction. Catch selection,
accepted catches, cleanup activations, retained continuations and cancellation
cleanup keep the restriction of their owning frame, even when that frame is no
longer on the active stack. Returning or unwinding removes that frame's
restriction; the caller keeps its own. An uncaught ordinary Error reaches the
invoking Library unchanged, after ordinary cleanup. Limit Faults remain
uncatchable. Caller code handling a callback failure is outside the callback;
retained callback cleanup and any continuation re-entered by caller recovery
remain restricted.

Before operand validation, resource preflight, Host resolution, observation or
effects, a restricted frame refuses these operations:

- `load-var`, `store-var`, `store-definition`, `load-object`, `me`, `target`.
- `set-property`, `set-property-computed`; `get-key` and `get-key-computed` on a
  Host Object, except a text key exactly `id`; `get-element` and
  `count-elements` whatever their operands.
- `ask`, `ask-wait`, `tell`; every `send`, `send-wait`, `send-named`,
  `send-named-wait`, `send-spread`, `send-spread-wait`, `send-up`, `send-up-wait`.
- `wait`, `wait-for`, `wait-for-any`, `join-start`, `join-ask`, `join-send`,
  `join-send-named`, `join-send-spread`, `join-end`, `timeout-start`, `timeout-end`,
  `call-value-wait`, `call-handler-wait`, `veto`, `pass`.
- `choose-offer`, and `call-builtin` for `offerAvailable`, `availableOffers`, `isDisposed` or `random`.
  Recovery-offer lookup, enumeration and transfer are refused even when the name is unknown
  or names a callback-local offer, so none can observe or escape through the
  caller's recovery context.

Refusal pays only `restricted-refusal` (1 Fuel, no allocation), then raises
`restricted operation` with `instruction` equal to the instruction's canonical
name, plus the ordinary `code`, `message` and `at` fields. There is no Host
charge, lookup, call record, state read/write, message or suspension. Failure to
pay that charge is a Limit Fault. A callback may catch this Error and return a
fallback; its catch and finally code remain restricted. Argument expressions
evaluated before the attempted instruction retain their own charges and rules.

All other instructions and Built-ins retain their ordinary behavior. Arguments,
captured local values, Constants, Value-Semantics local mutation, map/key and
chunk computation, and Core-held immutable object identity (`id`, `objectKind`,
equality and kind tests) are allowed. Ordinary Function Value eligibility checks
remain required, rather than becoming disposal-observation APIs. Optional-key
reads retain their ordinary rejection of objects without Host access.

The restriction flag occupies the existing logical frame header, introducing
no new per-call logical allocation. Preemption does not change it. Save/restore
preserves it on every active, retained and cleanup frame, validates shared-owner
agreement, and never infers unrestricted state from a missing field. Cores bump
their private snapshot format and reject the prior format as `invalid save`;
there is no automatic snapshot migration.

## The lowering

A body's code is the lowering of its statements, in order, followed by `const nothing` and `return`, whether or not that end is reachable. Nothing is optimised at this level: every construct lowers to the instructions below, in the order below ([ADR 0010](../docs/adr/0010-normative-lowering-onto-a-stack-abstract-machine.md)).

In the rules, ⟦e⟧ is the lowering of `e`. For an expression, it pushes one value. For a statement, it leaves the stack as it found it. `t`, `t1`, … are temps, and `L`, `L1`, … are labels. Each instruction's position is the construct's, as [the source map](#the-source-map) says.

### Expressions

| Construct | Lowers to |
| --- | --- |
| a number, a Quantity, a text, `true`, `false`, `nothing` | `const` of it |
| a Built-in Constant, e.g. `pi` | `const pi` |
| `it` | `load 0` |
| `me`, `the target` | `me`, `target` |
| a local, or a captured local | `load` of its slot |
| a Script Variable | `load-var` |
| a Constant, the unit's or imported | `load-definition` |
| a function's bare name | `make-function`, or `make-imported-function` |
| a well-known object or Script name | `load-object` |
| `(e)` | ⟦e⟧ |
| `a op b`, for a binary operator | ⟦a⟧ ⟦b⟧, then the operator's instruction, with `fold` after `ignoring case` |
| `a is b`, `a is not b` | ⟦a⟧ ⟦b⟧ `equal`, or `not-equal` |
| `a is in b` | ⟦a⟧ ⟦b⟧ `member`, then `not` for `is not in` |
| `a is greater than b`, `a is less than b`, `a is at least b`, `a is at most b` | ⟦a⟧ ⟦b⟧ `greater`, `less`, `greater-or-equal` or `less-or-equal`, then `not` for `is not` |
| `a comes before b`, `a comes after b` | ⟦a⟧ ⟦b⟧ `less`, or `greater` |
| `a does not contain b`, and `begin with`, `end with`, `match` | ⟦a⟧ ⟦b⟧ `contains`, `begins-with`, `ends-with` or `matches`, then `not` |
| `a is a K`, `a is empty` | ⟦a⟧ `is-kind K`, or `is-empty`, then `not` for `is not` |
| `a can be K` | ⟦a⟧ `can-convert K` |
| `a as K` | ⟦a⟧ `convert K` |
| `not a`, `-a` | ⟦a⟧ `not`, or `negate` |
| `a and b` | ⟦a⟧ `branch-false L1` ⟦b⟧ `check-boolean` `jump L2`, L1: `const false`, L2: |
| `a or b` | ⟦a⟧ `branch-true L1` ⟦b⟧ `check-boolean` `jump L2`, L1: `const true`, L2: |
| `if c then a else b` (expression) | ⟦c⟧ `branch-false L1` ⟦a⟧ `jump L2`, L1: ⟦b⟧, L2: |
| `the k of x`, `x's k` | ⟦x⟧ `get-key k` |
| `the (k) of x` | ⟦k⟧ ⟦x⟧ `get-key-computed` |
| `the p of x`, for a Built-in property | ⟦x⟧ `property p`, or ⟦x⟧ ⟦d⟧ `property-delimited p` with `delimited by d` |
| a Chunk Expression | [below](#chunk-expressions) |
| a Whose Clause | [below](#whose-clauses) |
| `[a, b, …]` | ⟦a⟧ ⟦b⟧ … `list n` |
| a list with a `...` item | `list 0`, then for each item ⟦item⟧ `list-append`, or ⟦e⟧ `list-extend` for `...e` |
| `{k1: a, k2: b, …}` | ⟦a⟧ ⟦b⟧ … `map` of the key list's constant and `n`, a shorthand `k` lowering as `k: k` |
| a map with a `...` entry | its first run of written entries, possibly empty, as above; then ⟦e⟧ `map-extend` for each `...e`, and each later run of written entries as above followed by `map-extend` |
| a Path Literal with no holes | `const` of its Path |
| a Path Literal with holes | the `const` of the Path of its leading keys and positions, `/` if there are none; then, in order, each hole `${e}` as ⟦e⟧ `make-path 1` `path-join`, each splice `${...e}` as ⟦e⟧ `path-join`, and each run of keys and positions as the `const` of its Path and `path-join`. So each hole is checked before the next is evaluated |
| `x at p` | ⟦x⟧ ⟦p⟧ `path-get` |
| a Text Pattern with no splices | `const` of it |
| a Text Pattern with splices | ⟦s1⟧ ⟦s2⟧ … `make-pattern` of its template and `n` |
| `<< f1, f2, … >>` | `const <<>>`, then for each field ⟦value⟧ `bytes-field` of its type, for each `v as n bytes` field ⟦v⟧ ⟦n⟧ `bytes-sized` of its size unit, and for each run of bit fields ⟦v1⟧ … `bytes-bits` of its widths and `n` |
| `every match of p in s` | ⟦p⟧ ⟦s⟧ `match-all` |
| `replace p in s with e` | ⟦p⟧ ⟦s⟧ then [the replacement loop](#replace) |
| `(ask g to op a, …)` or `(ask g for op a, …)` | ⟦a⟧ … `ask` (no `store 0`) |
| `f(a, …)`, and Lambdas | [below](#calls-lambdas-and-function-values) |

- **Ordinals** lower as their index: `first` is `const 1`, …, `tenth` is `const 10`, and `last` is `const -1`.
- **Negative literals** are the literal and `negate`, so `-5` is `const 5` `negate`.
- **A field's type** in `bytes-field` is `value` when the field has no `as`, and otherwise its integer type and byte order (`uint16 little`). In `bytes-sized` it is its size unit, `bytes` or `bytes as text`, and ⟦n⟧ is the `load` of a pinned name, or ⟦size⟧, as in a Binary Pattern.

`a otherwise b` lowers to ⟦a⟧ `branch-not-nothing L` `pop` ⟦b⟧, L:.
The branch pops and pushes the same value, without copying or conversion,
and preserves it on both edges. Its stack signature requires an incoming
value. Both branch and pop point at `otherwise`.

`if c then a else b` lowers to ⟦c⟧ `branch-false L1` ⟦a⟧ `jump L2`, L1: ⟦b⟧, L2:
([ADR 0186](../docs/adr/0186-conditional-expressions-use-prefix-if-then-else.md)).
Both `branch-false` and `jump` point at that expression's `if` token, so in an
`else if` chain each nested conditional expression points its own `branch-false`
and `jump` at its own `if`. It adds no instructions or Cost Model rates: a true
branch pays 2 Fuel (`branch` plus `jump`) beyond ⟦c⟧ and ⟦a⟧, a false branch
pays 1 Fuel (`branch`) beyond ⟦c⟧ and ⟦b⟧, and the unselected branch pays no
Fuel or allocation.

`(ask g to op a, …)` and `(ask g for op a, …)` lower to ⟦a⟧ … `ask g op n`—the
statement `ask` lowering without its trailing `store 0` ([ADR 0193](../docs/adr/0193-an-immediate-operation-may-be-asked-in-parentheses-inside-an-expression.md)).
The `ask` instruction points at the expression's `ask` token in the source map,
so runtime error `at` and Trace `call` positions match statement `ask`. It adds
no instruction, Cost Model rate or save-format change, leaves `it` unchanged,
and inherits `ask`'s existing charging, Trace and restricted-callback refusal
rules.

`the optional k of x` lowers to ⟦x⟧ `get-optional-key k`;
`the optional (k) of x` lowers to ⟦k⟧ ⟦x⟧ `get-optional-key-computed`.
Both read instructions point at `the`, preserve operand positions and use
the same rules inside Guards. They allocate no result storage of their own.

An optional read charges 3 Fuel beyond its operands, including failure or
a Nothing receiver; on a Host Object it charges as `get-key` does there. A default adds 1 Fuel for a present left operand, or
2 plus the right operand's Fuel for Nothing. Left-associated chains retain
every branch: `1 otherwise 2 otherwise 3` costs 3 Fuel including its constant;
`nothing otherwise nothing otherwise 3` costs 7. A jump that skips later
branches would violate normative lowering. Budget exhaustion before any
branch, pop or read follows the ordinary Limit Fault rules.

### Chunk Expressions

A chain `k1 i1 of k2 i2 of … of x`, with an optional `delimited by d`, lowers to:

1. ⟦i1⟧ ⟦i2⟧ …, the outermost level's index first, as the source has them,
2. ⟦x⟧,
3. with `delimited by d`: ⟦d⟧ `store t`,
4. then, from the innermost level out, `chunk-get` of its kind, or `load t` `chunk-get-delimited item` for an `item` level with a delimiter.

The temp is released at the end. A plural chunk word lowers as its singular.

An Object Element Reference `element s of x` lowers to ⟦s⟧ ⟦x⟧ `get-element`;
an ordinal one lowers its ordinal's integer as a `const` in place of ⟦s⟧. An
Element Count lowers to ⟦x⟧ `count-elements`. Each is positioned at the
reference's first token, including a leading `the`. A `set` property target
reads through a reference with the same lowering; nothing else writes one
([the object element contract](embedding/object-elements.md)).

### Whose Clauses

`every K of x whose c`, and `the o K of x whose c` for an ordinal `o`, lower to ([ADR 0074](../docs/adr/0074-a-whose-clause-picks-the-chunks-whose-condition-holds.md)):

1. the result's start: `list 0` `store r` for `every`, and `const nothing` `store r` for an ordinal; then, for `second` to `tenth`, `const n` `store k`, where `n` is the ordinal's index,
2. the walk: ⟦x⟧ `property P`, where `P` is the plural of `K`. With `delimited by d`, it is ⟦x⟧ ⟦d⟧ `property-delimited P` when `x` has no chunk level, and otherwise `x` lowered as a [Chunk Expression](#chunk-expressions) with `delimited by d`, keeping its delimiter temp, then that temp's `load` and `property-delimited P`,
3. `iterate`, then L1: `next L2` `store t`, ⟦c⟧ `branch-false L1`,
4. the match:
   - for `every`: `load r` `load t` `list-append` `store r` `jump L1`
   - for `last`: `load t` `store r` `jump L1`
   - for `first`: `load t` `store r` `jump L2`
   - for `second` to `tenth`: `load k` `const 1` `subtract` `store k` `load k` `const 0` `equal` `branch-false L1`, then `load t` `store r` `jump L2`
5. L2: `pop` `load r`.

Inside ⟦c⟧, `it` is `load t`, and a Whose Key `K` lowers as `the K of it`. The temps are released at the end. A condition that isn't a boolean raises `wrong kind` at `branch-false`, and an ordinal Whose Clause stops at L2 without evaluating `c` on the chunks after its match.

### Calls, Lambdas and Function Values

| Construct | Lowers to |
| --- | --- |
| `f(a, …)`, `f` a function of the unit | ⟦a⟧ … `call f n` |
| `f(a, …)`, `f` imported | ⟦a⟧ … `call-import`, or `call-handler` for a Handler |
| `h(a, …)`, `h` a Handler of the unit | ⟦a⟧ … `call-handler h n` |
| `f(a, …)`, `f` a variable | `load` of `f`, ⟦a⟧ … `call-value n` |
| `e(a, …)`, `e` any other `Postfix` expression | ⟦e⟧, ⟦a⟧ … `call-value n` (at `(`) |
| `f(a, …)`, `f` a Built-in | ⟦a⟧ … `call-builtin f n` |
| a Lambda | the `load` of each captured local, in capture order, then `make-closure` of its body and the capture count |

- **Resolving `f`:** a call's name resolves as [chapter 4](04-expressions-and-statements.md#resolving-a-name) says, and only a name that resolves to nothing else is a Built-in, since a Script's names shadow Built-ins.
- **A Lambda's captures** are the locals of the enclosing body that the Lambda's code names, in the order it first names them, including names its own nested Lambdas capture. They are loaded when the Lambda is evaluated.
- **A Lambda's body:** its parameter patterns, bound directly, then ⟦e⟧ `return` for `given …: e`, or its block and then `const nothing` `return` for a block Lambda. With parameter patterns, F: `raise no match` comes last.

### Destructuring

A pattern tests the value in a slot `s`, and jumps to a fail label `F`.

| Pattern | Lowers to |
| --- | --- |
| a name `n` | `load s`, then `store` of `n`'s binding |
| `_` | nothing |
| `p as n` | the test of `p`, then `load s` and `store` of `n`'s binding |
| a literal `v` | `load s` `test-constant v F`, with `fold` under `match … ignoring case` |
| `^n` | `load s`, the `load` of `n`, `test-equal F` |
| `[p1, …, pk]` | `load s` `test-list k F`, then for each item `load s` `list-item i` and its sub-pattern |
| `[p1, …, pk, ...r]` | `load s` `test-list-at-least k F`, the items as above, then `load s` `list-rest k+1`, and the `store` of `r`'s binding, or `pop` for a bare `...` |
| `{k1: p1, …}` | `load s` `test-map F`, then for each entry `load s` `map-get k F` and its sub-pattern |
| `/a/b is p` | `load s`, ⟦the Path Literal⟧, `test-path F`, then the sub-pattern `p` |
| `/a/b` | `load s`, ⟦the Path Literal⟧, `test-path F` `pop` |
| a Text Pattern | `load s`, ⟦the pattern⟧, `match-whole F`, then for each Capture the literal writes, `load t` `get-key name` and its binding, with the Captures map in `t`, or `pop` if there are none |
| a Binary Pattern | [below](#binary-patterns) |

- **Sub-patterns:** a sub-pattern's value is on the stack. A name binds it straight away, `_` pops it, and anything else stores it in a temp and tests that temp, releasing it after.
- **Bindings:** in a Handler Clause, a Lambda or an event test, the body's frame is new, so a name's binding is its own slot. Everywhere else, each name binds to a new temp. When the whole pattern and its Guard have passed, `move` copies each temp into the name's slot, in binding order, and releases it, so a failed pattern binds nothing ([chapter 4](04-expressions-and-statements.md#destructuring)).
- **A Guard** that reads a pattern's names reads their temps.
- **Map shorthand:** `{name}` is `{name: name}`.

#### Binary Patterns

`load s` `bin-start F`, then for each field in order:

- a literal: `bin-literal` of its bytes and `F`
- `n: intType [order]`: `bin-int` of its type and `F`, then `n`'s binding, or `pop` for `_`
- a run of bit fields: `bin-bits` of their widths, their count and `F`, then their bindings, last field first
- `n: size bytes [as text]`: the size (the `load` of a pinned name, or ⟦size⟧), then `bin-bytes` of `bytes` or `bytes as text` and `F`, then `n`'s binding
- `...` or `...r [as text]`: `bin-rest` and `F`, then `r`'s binding, or `pop`, and nothing after it

and, unless the pattern ended in `...`, `bin-end F`. A name bound by an earlier field binds as the field is read, so a later size can read it: from the name's temp where the pattern binds to temps.

### Containers

Only chunk, key and Path levels occur on a Container’s path to its root Name. A Built-in property on that path is rejected during parsing ([chapter 2](02-grammar.md#statements)), so no property write, test or delete lowering exists. Property reads in the expressions computing indexes, keys or delimiters lower normally.

A write into a Container rooted in a name, with levels `l1` (next to the root) to `lk` (the leaf), lowers to one store to the root ([ADR 0010](../docs/adr/0010-normative-lowering-onto-a-stack-abstract-machine.md)):

1. Anything the statement evaluates before the Container, such as the value in `put e into c`, into a temp `v`.
2. Each chunk or key level's index or computed key, from the leaf-most back to `l1`, as the source has them, then each Path level's Path, from the one next to the root out, as the source has them too, each into a temp.
3. The delimiter of `delimited by`, if any, into a temp.
4. The root's value, with its `load`, into a temp `w0`, then each level's whole down to `lk-1`: its index or key temp, `load w(i-1)`, its `chunk-get` or `get-key`, into a temp `wi`.
5. The write, from `l1` out to the leaf: for each level, its index or key temp and `load w(i-1)`, then the next level's write, or at the leaf the new part, then its `chunk-set` or `set-key`, or for an `item` level with a delimiter, `load` of the delimiter's temp and `chunk-set-delimited`.
6. The `store` of the root, and every temp is released.

The new part depends on the statement:

| Statement | The new part |
| --- | --- |
| `put e into c` | `load v` |
| `put e after c`, `put e before c` | the leaf's old value, `load v`, `append` or `prepend` |
| `put ...e after c`, `before c` | the same, with `append-all` or `prepend-all` |
| `add e to c`, `subtract e from c` | the leaf's old value, `load v`, `add` or `subtract` |
| `multiply c by e`, `divide c by e` | the leaf's old value, then ⟦e⟧ into `v` and `load v`, then `multiply` or `divide` |
| `replace p in c with e` | `load v` (holding ⟦p⟧), the leaf's old value, then [the replacement loop](#replace) |

- **A Path level,** `at p`, is a level like a key level. Its temp holds ⟦p⟧, its read is ⟦whole⟧ ⟦p⟧ `path-get`, and its write `path-set`. Under `delete`, a Path level above the leaf is tested as the others are, with ⟦whole⟧ ⟦p⟧ `test-path S` `pop`, so a missing ancestor jumps past the store and nothing is written back. A Path leaf is deleted with ⟦p⟧ ⟦whole⟧ `path-delete`. `put e into c at p`, written as `chunk-set` would be, gives the new whole as `withPath` does ([chapter 4](04-expressions-and-statements.md#writing-through-a-path)).

The leaf's old value is its index or key temp, the whole above it and its `chunk-get`, `get-key` or `path-get`. A Container that is only a name skips steps 2 to 5, and its old value is its `load`: `add e to x` is ⟦e⟧ `store v`, the `load` of `x`, `load v`, `add` and the `store` of `x`. `put e into x` needs no temp: it is ⟦e⟧ and the `store` of `x`.

- **`delete c`** of a chunk or key is the write above for the Container one level up, with the chain's delimiter. The leaf's index or computed key is evaluated first, into a temp, as step 1. In step 4 every level, the last included, is first tested with `test-chunk`, `test-chunk-delimited`, `test-key` or `test-key-computed`, which jump to a label S after the root's `store` when the level isn't there, so nothing changes ([chapter 4](04-expressions-and-statements.md#delete)). The new part is `load` of the leaf's index temp, `load` of the last level's whole, then ⟦d⟧ for an `item` with `delimited by d`, and `chunk-delete`, `chunk-delete-delimited`, `delete-key` or `delete-key-computed`. `delete x` of a name is `const nothing` and its `store`.
- **`set the k of o to e`**, where `o` is a Name, `me`, `it` or `the target`, is ⟦o⟧ ⟦e⟧ `set-property k`, and `set the (k) of o to e` is ⟦k⟧ ⟦o⟧ ⟦e⟧ `set-property-computed`. Parentheses do not change this lowering.
- **A longer `set c to e`,** with levels `l1` to `lk` as above and `lf` the first key level from the root, lowers with no root store ([ADR 0135](../docs/adr/0135-set-writes-a-path-below-a-host-object-property-as-one-crossing.md)):
  1. Each level's index or computed key, from `lk` back to `l1`, each into a temp, then ⟦e⟧ into a temp `v`.
  2. `hold`.
  3. The wholes `w0` to `wk-1`, as step 4 above.
  4. From `lk` back to `lf+1`: a key level first has `load w(i-1)`, `is-kind object` and `branch-true Pi`. Then each level has its index or key temp, `load w(i-1)`, `load v`, its `chunk-set` or `set-key`, and `store v`.
  5. At `lf`: its key temp if computed, `load w(f-1)`, `load v`, `set-property` or `set-property-computed`, and `jump D`.
  6. Each `Pi`: the same as step 5 for level `i`, then `jump D`. At `D`, every temp is released.

  A chunk level never has a Host Object as its receiver, so the levels before `lf` are only read. A `set` with no key level is a load error.

#### `replace`

With the pattern and the text on the stack: `replace-start` of 1 for `replace first`, and 0 otherwise. Then L1: `replace-next L2` `store t`, then for each Capture the pattern's literal writes, `load t` `get-key captures` `get-key name` and the `store` of the name, then ⟦e⟧ `replace-put` `jump L1`, and L2: `replace-end`. The temp is released after the Captures.

### Statements

| Statement | Lowers to |
| --- | --- |
| `let p be e` | ⟦e⟧ `store t`, the pattern's test of `t` with temp bindings, the `move`s, `jump L2`, F: `raise no match`, L2: |

| `if c then a else b` | ⟦c⟧ `branch-false L1` ⟦a⟧ `jump L2`, L1: ⟦b⟧, L2:. Each `else if` is another arm before the `else` |
| `repeat for each p in e` | ⟦e⟧ `iterate`, L1: `next L2`, then the `store` of `p`'s name, or `store t`, the pattern's test of `t` with temp bindings, the `move`s, `jump L3`, F: `raise no match`, L3:, then the body, `jump L1`, L2: `pop` |
| `repeat for each p in e by s` | ⟦e⟧ ⟦s⟧ `iterate-by`, then the same loop body as `repeat for each p in e` ([ADR 0200](../docs/adr/0200-repeat-for-each-can-walk-an-integer-range-by-a-signed-step.md)) |
| `repeat e times` | ⟦e⟧ `iterate-times`, L1: `next L2` `pop`, the body, `jump L1`, L2: `pop` |
| `repeat while c` | L1: ⟦c⟧ `branch-false L2`, the body, `jump L1`, L2: |
| `repeat until c` | L1: ⟦c⟧ `branch-true L2`, the body, `jump L1`, L2: |
| `repeat forever` | L1: the body, `jump L1`, L2: |
| `repeat … counting i` | `const 0` and the `store` of `i` before the loop above, with the `load` of `i`, `const 1`, `add` and the `store` of `i` at the start of each pass (after `next L2`, and `pop` for `times`, or after the condition branch; before any pattern test or body) |
| `repeat … collecting e into v` | `list 0` and the `store` of `v`, then the loop above, with the `load` of `v`, ⟦e⟧, `list-append` and the `store` of `v` after the body, before its `jump L1` |
| `exit repeat`, `next repeat` | for each `finally` block and Timeout Block it leaves, innermost first, a copy of the `finally` block or `timeout-end`; then `jump` to the loop's L2, or L1 |
| `match e` | [below](#match) |
| `try` | [below](#try) |
| `throw e` | ⟦e⟧ `throw` |
| `return e` | ⟦e⟧, or `const nothing`; with `finally` blocks open, `store t`, those blocks innermost first, `load t`; then `return` |
| `veto e` | as `return e`, with `veto` in place of `return` |
| `pass m` | with `finally` blocks open, those blocks innermost first; then `pass m` |
| a Command Call `h a, …` | ⟦a⟧ … `call-handler h n` `store 0`, or `call-handler-wait h n` `store 0` with `and wait`. With no such Handler, a Host Command lowers as its Operation call below; otherwise `send-up h n`, or `send-up-wait h n` `store 0` with `and wait` |
| a call statement `f(a)` or `Name`-rooted `Postfix` call chain | the call, `call-value-wait` in place of the outermost `call-value` with `and wait`, then `store 0` |
| `ask g to op a, …` or `ask g for op a, …` | ⟦a⟧ … `ask`, or `ask-wait` with `and wait`, then `store 0`, or `join-ask` in a Join. Result Targets lower as [below](#result-targets) |
| `tell g to op a, …` | ⟦a⟧ … `tell` |
| a `tell g` block | each line as the one-line call its Operation's mode allows: `tell g to op a, …`, `ask g to op a, …`, or `ask g to op a, … and wait`, in order. The block itself emits nothing |
| `say e` | ⟦e⟧ `tell console write 1` |
| `send m with a, … to r` | ⟦a⟧ … ⟦r⟧ `send`, or `send-wait` `store 0`, or `join-send` in a Join |
| `send (e) with a, … to r` | ⟦e⟧ ⟦a⟧ … ⟦r⟧ `send-named`, or `send-named-wait` `store 0`, or `join-send-named` in a Join |
| a `send` whose `with` list has a `...` item | ⟦e⟧ for `send (e)`, or `const` of the name's text, then the arguments as a list literal with the same items lowers, then ⟦r⟧ `send-spread`, or `send-spread-wait` `store 0`, or `join-send-spread` in a Join |
| `pass any message` | `pass any message`, as `pass m` lowers |
| `wait d` | ⟦d⟧ `wait` |
| `wait for …` | [below](#waiting) |
| `wait for all … end wait` | `join-start`, the body, `join-end` `store 0` |
| `wait for first of … end wait` | `join-start first`, the body, `join-end` `store 0` |
| `wait for each of … end wait` | `join-start each`, the body, `join-end` `store 0` |
| `with timeout of d … end timeout` | ⟦d⟧ `timeout-start`, the body, `timeout-end` |

- **`if`** jumps to L2 after every arm, except the last one when there is no `else`.
- **An iterator** stays on the stack below the loop's body, which leaves the stack as it found it, and L2 pops it.
- **A deadline** stays on the stack below a Timeout Block's body in the same way, and `timeout-end` pops it. Wherever an iterator depth or prefix is given, such as an Unwind Table entry's depth, an offer record's depth or a dispatch activation's prefix, it counts the deadlines below too. So a catch outside the block drops its deadline, and a `return` leaves it with the frame.
- **`repeat for each`'s temp** is released after the `move`s, before the body.
- **Grants:** the name after `ask` or `tell` is a Grant, and the Operation's mode picks `ask`, `ask-wait` or `tell`, checked at load ([chapter 5](05-handlers-messages-and-scheduling.md)). In a `tell` block, the mode alone picks it ([ADR 0063](../docs/adr/0063-a-tell-block-calls-several-operations-of-one-grant.md)).

#### Result Targets

A Result Target on an ordinary result-producing call adds `move 0 x` for a local, or `load 0` and `store-var x` for a Script Variable, immediately after the call's `store 0`. This applies to `ask`, immediate/suspending `tell`-block lines and Host Commands, local/imported Handler Command Calls, Command Calls that send up the Message Path with `and wait`, call statements and every waiting `send` variant. No expression is evaluated between these stores; no new instruction, Suspension Point or Script Error is introduced. The added ordinary instructions have their existing charges (1 Fuel for the local move, or 3 for `load 0` and `store-var`, and no allocation). A fire-and-forget line/Host Command has no target, and a Message Path call or `send` with one requires explicit `and wait` ([chapter 4](04-expressions-and-statements.md#result-targets)).

For a Join Member, extend its member instruction with two optional trailing operands:

| Instruction | Operands with a target |
| --- | --- |
| `join-ask` | `grant operation count target-kind target` |
| `join-send` | `message count target-kind target` |
| `join-send-named` | `count target-kind target` |
| `join-send-spread` | `target-kind target` |

`target-kind` is `local` or `variable`, and `target` is a non-negative local slot or Script Variable index in the calling frame's code unit. The pair is either entirely absent or entirely present; an absent pair retains the old meaning and encoding. The loader resolves and checks the Name as a `put` write, including captured-local and counting/collecting-target restrictions. A member instruction records this destination alongside the member it starts. It neither writes the target nor pushes an answer, and adds no registration charge or allocation. Each execution of the instruction registers a fresh member/destination, so loops and conditionals need no static answer indexes. The descriptor is retained control, adds no logical size beyond the member's existing pending-call/answer state, and is dropped with the member on completion or abandonment.

On `join-end` completion, convert and charge applicable answers (every answer for `all`, only the winning answer for `first`, or every answer and failure `Data` for `each`) and construct the Join result before assigning any target. The Join's completion charge includes 1 Fuel per local target and 3 Fuel per Script Variable target that will be written (every started member's target for `all` and `each`, including repeated destinations, or only the winning member's target for `first`). Reserve all these charges before the first target write. There is no extra allocation for target assignment; `size(result)` allocates the answers list for `all`, `0` for `first` (whose winning answer is already charged by its own conversion), and the outcome list plus all `{ok: true, value}` / `{ok: false, error}` maps for `each`. The ordinary `join` charge of 10 Fuel remains at entry; on zero started members, `join-end` pays 10 Fuel and pushes `[]` for `all` and `each` or raises `no winner` for `first`. Then write the applicable targets in member start order (writing each member's outcome map for `each`, or only the winner's raw answer for `first`) and push the Join result. The next instruction is the existing `store 0`. No suspension or instruction that can raise a Script Error intervenes. A failed start, body error, failed answer conversion/charge, raised Join failure, timeout, revocation or abandonment writes none of the member targets. A Limit Fault follows the ordinary Segment rollback rule. An immediate call inside the Join lowers as an ordinary call and is unaffected by this deferred assignment.

**Delivery boundary ([ADR 0114](../docs/adr/0114-result-targets-apply-to-result-producing-calls.md)):** these optional operands and completion charges are normative here. The generated instruction/rate tables still reflect the pre-extension executable Data Files. Add the optional pairs to `machine.toml` and the completion component to `costs.toml` with Core execution support, regenerate all consumers, and move the staged reference cases into shared sketches and Disassembly Cases at that stage. The [handoff](../docs/handoffs/1350-result-targets.md) identifies the exact deferred changes; a passing existing instruction-coverage check alone does not implement these rules.

#### `match`

⟦e⟧ `store t`, then for each `when` branch, with F its own label:

1. A guard region: the pattern's test of `t`, with temp bindings, or for `when contains <p>`, `load t` ⟦p⟧ `match-search F` and its Captures, then the Guard.
2. The `move`s, the branch's body, `jump L`.
3. F:.

Then the `else` body, if any, and L:. `ignoring case` on the subject adds `fold` to each test. The temp is released at the end.

#### `try`

`try` with a body, catch clauses and a `finally` block lowers to:

1. The body, then a copy of the `finally` block, then `jump L`.
2. With catch clauses, the catch handler: `store t` of the Error, then each clause's pattern tests and Guard in a guard region targeting its own F. An ordinary catch emits `catch-accept`, binding `move`s, its body, an inlined `finally` and `jump L`. A Recovery Catch emits binding `move`s and its body, falling through to F on decline. After the last clause, `catch-next` continues the search. A text literal head is `{code: "…"}`. Dispatch scratch slots are allocated after every temporary used in the protected body, so they cannot overwrite retained caller work; source locals remain shared.
3. Offer actions, in declaration order, followed by their ordinary finally-copy exits and `jump L`. The normal path jumps past them. They are outside their own catch/offer ranges and inside the offering try's finally protection.
4. With a `finally` block, its cleanup copy: the `finally` block and `end-cleanup`.
5. L:.

A Handler ending in `finally` is this with no catch clauses around its body.

- **Its entries:** an `offer` entry for the protected body when offers are declared, targeting its ordered record; a `catch` entry for the body's instructions, targeting the catch handler, and a `finally` entry for the body's and the catch handler's instructions, targeting the cleanup copy ([The Unwind Table](#the-unwind-table)).
- **Copies are outside:** every copy of a `finally` block inlined by a `return`, `veto`, `pass`, `exit repeat` or `next repeat`, or on the normal path, is outside the spans of that `try`'s entries and of every `try` inside it, together with the instructions that leave after it: its `jump`, or its `load t` and `return`. So an error in a copy isn't caught by them, and a Run cancelled there doesn't run the block again. The catch handler's first `store t` is outside the `finally` entry too. An entry whose instructions are split this way is several entries, one per span, in order.
- **Leaving a `finally` block:** a `return`, `veto` or `pass` inside a `finally` block, or an `exit repeat` or `next repeat` whose loop is outside it, is a load error ([chapter 6](06-errors-and-limits.md#finally)).

#### Waiting

- **`wait [from x] for m p… [or d]`:** ⟦x⟧, the `load` of each local the event's test captures, then ⟦d⟧, then `wait-for` of its event entry, then `store 0`.
- **The block form:** for each branch in order, ⟦x⟧ and its captures for a `when`, or ⟦d⟧ for an `after`, then `wait-for-any` of its entry, then `store t` of the branch number and `store 0` of the message. Then for each branch, numbered from 1, with F its own label: `load t` `const i` `equal` `branch-false F`, the branch's body, `jump L`, F:. And L:.
- **Bindings:** when an event matches, the Core writes the values its test gives into the slots its entry lists at once, before its Run is ready, then resumes it.
- **A Timeout Block's deadline:** `wait`, `wait-for`, `wait-for-any`, `ask-wait`, each `send…-wait` and `join-end` are bounded by the topmost deadline on their frame's operand stack, if there is one. It is the innermost Timeout Block's, which `timeout-start` already made the earliest in force. A Lambda runs in a frame of its own, so a block outside it bounds none of its waits ([chapter 5](05-handlers-messages-and-scheduling.md#timeout-blocks)).
- **Already past:** when that deadline is at or before the Pump's Clock reading, the instruction raises `timeout` with `after`, `deadline: true` and, for `ask-wait`, `capability` and `operation`. It does so once its own operands are checked, before `scope open`, and charges nothing. `join-end` with members abandons them first, in start order. With no members it doesn't suspend, so it pushes `[]` for `all` and `each` or raises `no winner` for `first`.

### Handler Clauses

A Handler Clause's body lowers to:

1. **A guard region:** each parameter pattern that isn't a plain name, tested against its argument's slot and bound directly; then each Clause Shape, left to right, as `load` of its argument's slot, the expression `is a`'s test (`call-builtin conforms 2` after loading a named Shape, or `is-kind`) and `branch-false F`, all at the head's `is`; then the Guard with a failure going to F ([ADR 0171](../docs/adr/0171-a-handler-clause-may-require-a-shape-of-a-parameter.md)).
2. The body, or its `try` with its `finally` block.
3. `const nothing` `return`, then F: `clause-fail`.

A function's body lowers to each Parameter Shape, left to right at its parameter's `is`, then its statements, then `const nothing` `return` ([ADR 0192](../docs/adr/0192-functions-may-require-a-shape-of-a-parameter.md)). Its parameters are plain names:

- A Kind or `integer` Parameter Shape lowers to `load` of the parameter's slot and `check-kind <kind>` (pops 1, pushes 0, cost `test`, raising `wrong kind` with `expected` `<kind>`, `got` `kindOf(v)` and `value` `v`).
- A named Shape Parameter Shape lowers to `load` of the parameter's slot, `load-definition` of the named Shape, `call-builtin check 2` and `pop`.

Both forms are pure and permitted in restricted callbacks.

### Guards

A Guard lowers to ⟦g⟧ `branch-false F`. In a Handler Clause, a `match` branch, a `catch` clause or an event test, the pattern's tests and the Guard are one guard region, a `guard` entry targeting F. So an error while testing, a Guard that gives something other than a boolean, or an error in the Guard, skips the clause, and `try` never sees it ([chapter 4](04-expressions-and-statements.md#guards)).

## The Unwind Table

Each code unit has one Unwind Table, whose entries are part of its disassembly ([ADR 0017](../docs/adr/0017-errors-are-plain-maps-raised-with-throw-and-caught-by-destructuring.md)).

- **An entry** gives a range, kind (`catch`, `finally`, `guard` or `offer`), target and outer loop iterator depth. An `offer` target is an offer-record index; other targets are PCs.
- **Order:** entries are grouped by body. Nested entries precede enclosing entries; source order is preserved within a scope. Offer records are ordered by body, nested records before enclosing records and siblings in source order.
- **Guard lookup:** an Error at a guard-region instruction cuts the stack to its depth and continues at the failure target, emitting only `guard-skip`.
- **Catch search:** find the innermost untested catch entry covering the retained failing PC, then search callers outward. Passing a finally does not execute it. Tests run in a dispatch activation with its own PC and operand stack (the owner's outer iterator prefix plus the Error), sharing the owner's actual locals. Original PCs and operand stacks remain retained. Each search step atomically charges `unwind` for frames it leaves before running the next test; popping those frames later is free.
- **Acceptance:** `catch-accept` runs exited finally scopes innermost first, then discards failed frames and the dispatch activation and resumes the real owner at the binding moves. The activation remains retained through that cleanup. A Recovery Catch executes its moves and policy in dispatch control; falling through preserves writes and tries the next clause. `catch-next` disposes dispatch control and continues outward. With no accepting catch, finally scopes run before the Run ends errored.
- **Offer lookup:** scan active offer scopes in retained frames innermost first, declarations in source order. The nearest name wins without arity fallback. Local calls, Library code and same-Run callbacks participate; foreign Functions and fresh `on error` Runs do not share this chain.
- **Transfer:** lowering evaluates arguments left to right, then emits `choose-offer name count`. The instruction performs complete nearest-name lookup and checks exact arity, paying lookup charges even for a missing name or wrong arity. A valid choice runs exited dispatch-local finally scopes, then exited original scopes. The offering finally remains to protect the action. After cleanup, bind all parameter slots atomically, preserve owner locals and outer iterator prefix, and enter the action. No failed instruction resumes. An escaping cleanup Error cancels acceptance/transfer and attaches the original as `during` if absent; a rejecting cleanup-local catch does not prevent this replacement.
- **Nested policy failures:** a nested context searches only local selection control and its helpers, excluding the original failure's offer chain and inherited scopes. Local acceptance restores its policy continuation. Escape adds `during` if absent, aborts the outer context and skips the catching try's siblings. Policy-local cleanup precedes exited original cleanup; consecutive selection boundaries use the same rule.
- **Pending cleanup:** `end-cleanup` continues an acceptance or offer transfer at its existing 2 Fuel, without raising the original Error. Error-mode cleanup retains its ordinary raise record.
- **Control accounting:** a context retains its original Error, continuation references, search cursor, activation and pending arguments/cleanup. Real frames and owner locals count once; helpers are real call-depth frames, dispatch activations are not. Unwind charges real frames left by search; offer lookup counts each real owner examined once, even when its control has multiple continuations. Completed, faulted and stopped contexts are discarded. Cancellation also discards the interrupted dispatch contexts, including their original Errors and pending transfer arguments, even while cancellation cleanup remains pending; it retains only the frames and activations needed by that cleanup. [Pending cleanup state](#pending-cleanup-state) fixes their Persistent State accounting.
- **Cancellation** enumerates dispatch-local and retained `finally` scopes innermost first, using control activation plus cleanup entry as identity. Activations inherit the owners' already active scopes rather than duplicating them. An entered cleanup copy is not restarted; remaining scopes keep their shared owner locals ([chapter 6](06-errors-and-limits.md#cancellation-and-stop)). It isn't unwinding: it charges no `unwind`, and a frame with no `finally` entry left to run is dropped, not popped by an error.
- **Preemption:** catch search and offer lookup are indivisible. Their complete charge may create Fuel Slice debt; preemption happens only at the following instruction boundary, with no mid-scan saved cursor.
- **Entering a `try`** costs nothing, since it has no instruction; offer metadata adds no normal-path Fuel.

## The event table

Each `wait for` has an entry. For each branch, a `when` entry gives its message, whether it has `from`, its test body, its number of captures and the slots it binds. An `after` entry is just a duration. A `wait for … or d` has a timeout.

- **The values `wait-for` pops,** deepest first: for each branch in order, the `from` object and the captured values of a `when`, or the duration of an `after`, then the timeout.
- **A test body** is a body of kind `event`. Its arguments are the message's arguments, and its captures are in its capture slots. It tests the event's patterns and Guard as one guard region, pushes the values of the names they bind, in order, then `list n` and `return`. A failure reaches `clause-fail`. An event with no patterns and no Guard has no test body.
- **Matching** is chapter 5's ([chapter 5](05-handlers-messages-and-scheduling.md)). A pending branch retains its evaluated `from` object and captured values; their logical sizes count in its Run’s Persistent State, while a named Script is not a value. The Core runs a pending `wait for`'s test body when a message is dispatched, charging it to the waiting Run: it runs within what that Run has left of its Fuel per Run (its Cleanup Budget during cleanup) and Allocation per Run, each instruction checked before its charge as anywhere else. A test that can't cover a charge stops there, keeping what it spent; the wait's later branches aren't tested and the message doesn't fire it. The waiting Run then faults at its `wait for` on that limit when it next takes its turn ([ADR 0214](../docs/adr/0214-guard-tests-run-within-the-waiting-runs-limits.md)). Any other limit a test reaches only fails the test. The Pump accounts for this work in the order fixed by [chapter 5's Fuel Slices](05-handlers-messages-and-scheduling.md#fuel-slices).

## The canonical disassembly

Each Core prints a code unit in one canonical text, which a Disassembly Case pins ([chapter 11](11-the-trace-and-conformance.md)). It is a series of sections, in order, each a heading line and then indented lines, and a section with nothing in it is left out:

```text
unit <name> <script or library>
constants
  <index> <constant in the display form>
definitions
  <index> <name, or library:name, or function.parameter>
variables
  <index> <name>
objects
  <index> <name>
bodies
  <index> <kind> <name> [clause <n>] (<parameters>) [captures <n>] locals <n> [may suspend] <first>..<last>
code
  <pc> <line>:<column> <instruction> <operands> [; <note>]
unwind
  <first>..<last> <kind> -> <target> depth <n>
  <first>..<last> offer -> entry <index> depth <n>
offers
  <index> body <body> depth <n> end <pc>
    offer <Name> -> <pc> binds [<slots>]
events
  <index> <branch>; <branch>…[; or]
```

- **Spacing:** the fields of a line are separated by one space, with no padding, as in `  0004 2:9 add` and `  0005 2:3 store 3 ; total`.
- **Numbers:** an instruction index is four digits or more, padded with zeros. A parameter with a default is `name = <definition index>`, and a pattern parameter is `…`.
- **Operands** are shown as their operand kind says. A `constant`, `local`, `variable` or `body` operand is its number, and a `label` an instruction index. A `key` is text in the display form, as in `get-key "unit price"`. Every other operand is its name, as written: `load-definition rate`, `load-object door`, `call-import list:sortBy 2`, `is-kind civil date`, `raise no match`.
- **Notes** after `;` name what each `constant`, `local`, `variable` and `body` operand refers to, in operand order, separated by `, `: the constant in the display form, the local's or Script Variable's name, or the body's name, as in `move 13 3 ; (13), a`. They are part of the canonical text, and a line with no such operand has none. A temp's name is its slot in parentheses, `(12)`, and so is the argument slot of a pattern parameter.
- **Offers:** descriptors use four-space indentation, plain Names, zero-padded PCs and comma-separated slot numbers; empty parameters print `binds []`. Each record and its Unwind entries share the outer iterator depth.
- **Events:** a `when` branch is `when <message>`, then `from`, `body <index>`, `captures <n>` and `binds <slot>, <slot>…`, each only where it applies, and an `after` branch is `after`. A `wait for … or d` ends with `; or`.
- **Line ends** are LF, and the text ends with one.

## The source map

Each instruction has a source position, the second column of its disassembly line ([chapter 1](01-lexical-structure.md#source-text)). It is the position of the construct whose lowering emits it, where ⟦e⟧'s instructions are `e`'s own, and everything else a rule emits (its jumps, `store`s, `move`s, `pop`s and tests) is the construct's the rule is for. A construct's position is:

- for an operator, the operator's token, such as the `+` of `a + b`, or the first word of an operator of several words, such as the `is` of `is not in` and the `does` of `does not contain`, and for `not` and unary `-`, that token
- for a literal or a name, its token, for a list, a map or a build, its opening bracket, and for a Chunk Expression, its chunk word
- for a key, its `the` or `'s`, and for a call, the function's name
- for a statement, its first token, for a `when`, `catch` or `wait for` branch, its first word, and for a Guard, its first token
- for a Container write, each level's instructions (its index's `store`, its test, its read and its write) are that level's, and the value's `store`, the root's `load` and the root's `store` are the statement's
- for a pattern, its first token, and for a Binary Pattern field, the field's first token
- for a Lambda, `given`, and for a conditional expression, `if`
- for a body's closing `const nothing` and `return`, the `end` that closes it, or line 1, column 1 in the initialiser. A clause's `clause-fail` has the same position

Some rules emit instructions for constructs the list doesn't place. Their positions are:

- **Declarations:** a Script Variable's `store-var` and a Constant's `store-definition` are the declaration's first token, and a parameter default's `store-definition` its parameter's name.
- **Named Shapes:** every instruction that builds a named Shape's data, a `load-definition` of a Shape it names included, is the declaration's first token, since a Shape Term is not an expression ([ADR 0203](../docs/adr/0203-a-named-shape-reads-the-shapes-it-names-from-their-constants.md)).
- **`try`:** its normal-path jump and `end-cleanup` map to `try`, or `finally` for a Handler ending in one. Catch bookkeeping maps to the catch head; a choice maps to `choose`. Generated action exits map to the offer declaration; argument and action expressions retain their own positions. An empty action's entry PC is its generated exit bookkeeping.
- **Patterns:** a list or map pattern's `load s`, `list-item`, `list-rest` and `map-get` are that pattern's. A sub-pattern's own `store` or `pop`, the `store` of a name or `_` included, is the sub-pattern's.
- **Chunks:** a `delimited by`'s `store t` is the outermost level's chunk word, and an ordinal's `const` its level's chunk word.
- **Lambdas:** a `given …: e`'s `return`, and a Lambda's `raise no match`, are its `given`.
- **Joins:** `join-end` is the closing `end` token, whether bare or written `end wait`. The Join's `join-start` and following `store 0` keep the `wait for all`, `wait for first of` or `wait for each of` head's position.
- **Waiting:** an event test's own instructions (its bindings' `load`s, `list`, `return` and `clause-fail`), the `load`s of its captures, and a block `wait for` branch's `load t` `const i` `equal` `branch-false` and `jump`, are the branch's first word, or the `wait` of a one-line `wait for`.
- **Builds:** a field's `bytes-field` or `bytes-sized`, and a run of bit fields' `bytes-bits`, are the first token of the field, or of the run's first field.
- **Maps:** a spread's `map-extend` is its `...`. A map literal's other `map` and `map-extend` instructions are the literal's, and each value's own expression keeps its position.
- **Sends:** a spreading `send`'s `const` of its static name, `list 0`, `list-append`s and `list-extend`s are the `send`'s, while each item's own expression keeps its position.
- **`tell` blocks:** a line's `ask`, `ask-wait`, `join-ask` or `tell`, and the `store 0` after an `ask`, are its Operation name, since the line has no `ask` or `tell` of its own.
- **Result Targets:** the `move`, or the `load 0` and `store-var`, of an ordinary call's Result Target are its Name. A Join Member's destination operands keep the call instruction's position; `join-end` completion charging and assignment belong to the closing `end`.
- **Whose Clauses:** the `property` or `property-delimited` of the walk, and an ordinal's `const n`, are the clause's chunk word. Its other instructions, outside ⟦x⟧, ⟦d⟧ and ⟦c⟧, are its `whose`.
- **Loops:** `repeat for each`'s `store` of a plain name is its `repeat`. A counting clause's `const 0`, `const 1`, `add`, and its target's `load` and `store`s, are its `counting`. A collecting clause's `list 0`, `list-append`, and its target's `load` and `store`s, are its `collecting`.

An error's `at` and the debugger's breakpoints both read it ([chapter 6](06-errors-and-limits.md#errors)). Inside the stdlib, `at` is the Script's call instead ([ADR 0037](../docs/adr/0037-errors-raised-in-stdlib-code-point-at-the-scripts-call.md)).

> **Note.** [`tools/machine/`](../tools/machine/check.ts) holds a compiler that follows this chapter. `bun run machine:check` lowers the stdlib, the syntax sketch, the corpus and every `talk` block in `docs/` and `spec/`. It checks every instruction against `machine.toml`: each exists, with its operands, and every path through a body reaches each instruction with one stack depth and ends in an instruction that leaves the body. It also compiles every Text Pattern it reads to a program, and runs a table of patterns whose matches and steps this chapter's rules fix. `bun tools/machine/check.ts --dis FILE` prints a file's canonical disassembly. Like all tooling, it isn't normative ([ADR 0028](../docs/adr/0028-tooling-is-one-ts-stack-and-nothing-it-produces-is-normative.md)).

## Text Pattern programs

A Text Pattern compiles to a program for one linear-time matcher, a Pike VM, that runs the same on both Cores and never on a Host's regex engine ([ADR 0007](../docs/adr/0007-text-patterns-are-linear-time.md)). The program and the way the matcher's thread list evolves are normative, since matching Fuel counts the matcher's threads ([ADR 0010](../docs/adr/0010-normative-lowering-onto-a-stack-abstract-machine.md)). A Core may run a different matcher, as long as it gives the same matches and the same `steps`.

### The program

A program is a list of instructions, numbered from 0, and its size is the `program` measure. It works over Characters: a position is between two, from 0 before the first to `n` after the last.

| Instruction | Does |
| --- | --- |
| `char c` | matches one Character equal to `c` |
| `char c fold` | matches one Character whose simple case folding equals `c`'s |
| `class k` | matches one Character in the class `k`: `any`, `digit`, `letter`, `uppercase`, `lowercase`, `punctuation`, `whitespace` or `nonspace` |
| `split a b` | continues at `a`, and at `b` with less priority |
| `jump a` | continues at `a` |
| `save n` | records the position in capture slot `n` |
| `assert k` | continues only if the anchor `k` holds at the position |
| `match` | the pattern has matched |

A class holds a Character when its first scalar does, as [chapter 4](04-expressions-and-statements.md#elements) says. `digit` is exactly one of `0` to `9`, and `nonspace` is a Character that isn't White_Space.

### Compiling

A pattern's program is the code of its elements in order, then `match`. In the rules, `P` is the code for `p`, and `L`, `E` are the instruction numbers the code reaches:

| Element | Compiles to |
| --- | --- |
| a text literal | one `char` per Character, `char … fold` under `ignoring case` |
| `character`, `digit`, `letter`, `punctuation`, `whitespace` | `class any`, `class digit`, `class letter`, `class punctuation`, `class whitespace` |
| `uppercase letter`, `lowercase letter` | `class uppercase`, `class lowercase` |
| `space` | `char " "` |
| `word` | one or more of `class nonspace` |
| `characters`, `digits`, `letters`, `spaces`, `uppercase letters`, `lowercase letters` | one or more of the singular's code |
| `words` | `word`, then zero or more of: one or more of `class whitespace`, then `word` |
| `text` | zero or more of `class any` |
| `a number` | optional `char "-"`, one or more of `class digit`, then optional: `char "."` and one or more of `class digit` |
| `one or more of p` | L: P, `split L E`, E: |
| `zero or more of p` | L: `split L+1 E`, P, `jump L`, E: |
| `optional p` | L: `split L+1 E`, P, E: |
| `p or q` | L: `split L+1 M`, P, `jump E`, M: Q, E: |
| `n p` | P, `n` times. For a plural keyword, `n` copies of its singular, and for `words`, `word`, then `n - 1` times one or more of `class whitespace` and `word` |
| `(p, q, …)` | P, Q, … |
| `name: p` | `save 2i`, P, `save 2i+1`, where `i` counts the pattern's Captures from 0, in order |
| an anchor | `assert` of it |
| `${e}`, a spliced Text Pattern | its elements' code, with its Captures numbered on from the ones before |
| `${e}`, spliced text | the code of a literal of it |

- **Lazily:** `lazily` swaps the two targets of each `split` the element's own repetition makes, so it prefers to match less: `one or more of p lazily` is L: P, `split E L`, E:. The element's own repetition is its `one or more of`, `zero or more of` or `optional`, or every repetition in a plural keyword's, `text`'s or `words`'s code. On a Capture it applies to the Capture's element. It doesn't reach the elements inside a `(…)` group, a repetition or an `or`.
- **When:** a pattern with no splices compiles when its code unit loads, as a constant. One with splices compiles at its `make-pattern`, which charges for it by the program's size.
- **Conversions** (`as number`, `a number`'s value) aren't code. They are done to the Captures after the match.
- **Size:** a program over the Text Pattern size limit fails as [chapter 6](06-errors-and-limits.md#limits) says. A pattern's logical size counts its program ([Logical sizes](#logical-sizes)).

> **Example.** `<"$", digits>` compiles to `0 char "$"`, `1 class digit`, `2 split 1 3`, `3 match`, a program of size 4. `<"$", digits lazily>` has `2 split 3 1` instead.

### Running

A run matches a program against the Characters of a text from a start position, and counts `steps`. It keeps a list of threads in priority order, each an instruction number and its capture slots, and a set of the instruction numbers already added at the current position.

- **Adding a thread** at an instruction and position: if the instruction was already added at this position, nothing happens. Otherwise it is marked, and:
  - `jump a` adds at `a`, and `split a b` adds at `a` then at `b`
  - `save n` adds at the next instruction, with slot `n` set to the position
  - `assert k` adds at the next instruction if `k` holds, and otherwise nothing
  - `char`, `class` and `match` are appended to the list
- **At each position,** from the start position up:
  1. **Seeding:** if the run seeds here, a new thread is added at instruction 0, with empty slots, after the threads already in the list.
  2. **Steps:** the number of threads in the list is added to `steps`.
  3. **Stepping:** each thread, in order, at a `char` or `class` that the Character at this position satisfies, adds a thread at its next instruction, at the next position, to a new list, with a new set of marks. A thread at `match` is a match, if the run accepts one here: it is recorded, and the threads after it in the list are dropped, since each is less preferred. A run that only needs to know a match exists stops at the first one.
  4. **Ending:** the new list and its marks become the current ones, for the next position. The run ends after position `n`, or when the list is empty and the run no longer seeds, or has recorded a match.
- **The match** a run gives is the last one it recorded, with its start (the position its thread was seeded at), its end and its capture slots. A capture slot never set took no part.

Each operation runs one of four kinds of run:

| Run | Seeds | Accepts a match | Used by |
| --- | --- | --- | --- |
| whole | at the start only | at the end only | `matches`, `match-whole` |
| search | at every position, until a match is recorded | anywhere | `contains`, `match-search`, `offset`, the Match Search |
| prefix | at the start only | anywhere | `begins with` |
| suffix | at every position, until a match is recorded | at the end only | `ends with` |

- **Stopping at the first match:** `matches`, `contains`, `begins with` and `ends with` need only a boolean, so they stop at the first match recorded. The others run to the end, since a later thread may be more preferred.
- **A text needle** is run as the program of a literal of it.
- **A Bytes needle** in a search of Bytes is run the same way over the bytes, one position per byte, with a `char` for each byte of the needle.
- **The Match Search** (`match-all`, `replace-start`, and the stdlib searches over it) runs searches one after another, each from where the last match ended. A search whose match is empty and starts where the last match ended is discarded, whether the last match was empty or not, and the next search starts one Character later. The Match Search stops when a search records no match, or when the next search would start past the end of the text. `steps` sums every search, the discarded ones included.
- **Captures:** a Match's `captures` and `ranges` come from the capture slots, and each Capture's conversion, such as `as number`, happens after the match, in Capture order.

> **Example.** `<"$", digits>` searching `"$895"`: at position 0 the list is the seed at `char "$"`, 1 step. At 1, it is `class digit` then a new seed at `char "$"`, 2 steps, and so on, with the match recorded at position 4, where its thread is first. The search counts 10 steps and gives `"$895"`, the greedy match. With `lazily`, the match at position 2 comes first, and it gives `"$8"` after 6 steps.

## The Cost Model

The Cost Model says how much Fuel and allocation each instruction is charged, and how large each value counts as ([ADR 0006](../docs/adr/0006-limit-faults-roll-back-the-segment.md), [ADR 0010](../docs/adr/0010-normative-lowering-onto-a-stack-abstract-machine.md)). It is [`costs.toml`](data/costs.toml), versioned on its own: a change to a rate, a size or the lowering is a new Cost Model version, and re-blesses the corpus ([chapter 0](00-introduction.md#versions)), except for provisional Cost Model 0 under [Changes to Cost Model 0](#changes-to-cost-model-0) and the [prerelease lowering exception](#prerelease-cost-model-exception).

> **Note.** Cost Model 0 is provisional. Its rates keep a simple instruction at about 1 Fuel and scale bulk work by its size, but they aren't measured. Cost Model 1 is calibrated against both Cores once they pass the seed corpus ([Appendix C](appendix-c-handed-off-open.md)).

### Charging

- **At the instruction:** each instruction is charged its key's Fuel formula and its allocation formula, together, when it runs, with every measure taken from the values it works on. If either takes the Run past its limit, the Run has a Limit Fault at that instruction, before it does anything ([chapter 6](06-errors-and-limits.md#limit-faults)).
- **Its own limit first:** an instruction that has a limit of its own checks it before its charge: a call checks the call depth, `make-pattern` the Text Pattern size, and `join-ask`, `join-send`, `join-send-named` and `join-send-spread` `MaxJoin`. One that passes it faults on that limit, and is never charged. So `make-pattern` compiles its program and measures it, and is charged by its size only when it fits.
- **Run-ending state check:** a `return` that ends the Run, `pass` and `veto` check Persistent State before their own Fuel and allocation, excluding the ending Run's frames. A breach faults at that instruction without its charge. Calls returning to a caller do not end the Run. Suspension still charges its instruction and any Host effect before measuring the state it retains.
- **Fuel next:** Fuel is checked before allocation, so a Run past both faults on Fuel.
- **A foreign Function Value call** uses `call-value-wait`'s `call` key (8 Fuel, no allocation), not the `send` key. Its receiver starts a Run with one frame and no Handler Clause, so dispatch charges no `clause`. The mailbox message's contents include the Function Value (including its captures) and supplied arguments. The caller's depth does not grow; subsequent calls in the receiver count toward its own call depth limit.
- **A Built-in** is charged by its own rate, `builtin.<name>`, in place of `call-builtin`'s key.
- **Dispatch** charges the `clause` rate for each Handler Clause it tries, Fallback clauses included, at the clause body's first instruction, added to that instruction's own charge. So a Run that can't pay for a clause faults at that instruction, with its position, and the clause is never tried. This holds for a Delivery's dispatch and for `call-handler` and `call-handler-wait` ([chapter 5](05-handlers-messages-and-scheduling.md)).
- **Search and lookup** are indivisible. `unwind` charges `4 * frames` for frames the current search step leaves, at its driving raise or `catch-next`; subsequent popping is free. `offer-lookup` charges `4 * frames` atomically for the complete scan (for `choose-offer`, `offerAvailable`, and `availableOffers`), including unknown names and wrong arity. Neither metadata nor entering a try costs Fuel. Search and lookup can incur Fuel Slice debt and preempt at the next instruction boundary. Cancellation charges no `unwind`.
- **A Capability call** charges the Operation's declared cost, which the Host sets, through `declared`, plus the conversion of its result. A Host function may charge more through its budget handle before it does the work ([chapter 9](09-embedding.md)).
- **Asynchronous metering:** a queued Host charge applies in its admission Pump, outside an instruction or Stretch, at the saved call position on refusal ([contract](embedding/metered-operations.md)). It contributes to Run, Script and Pump Fuel without creating a Segment.
- **Join target writes:** the successful completion component defined under [Result Targets](#result-targets) is charged after every member answer has been converted and charged, before any member target is written. It is not charged for a failed or abandoned Join.
- **A late answer:** an answer to a suspending call, or a Join member's answer, is charged when the Run resumes, in start order, by the rate of the instruction that waited: only its terms over `result`, since the rest was charged at the call, plus any additional unpaid cost that came with the answer; already accepted metering increments are not charged again. So a reply to `send … and wait` and the end of a `wait` charge nothing more.
- **Lifecycle:** scope checks and suspension guards precede the guarded instruction's charge, after operand/Grant validation and any instruction-specific limit check. They add no separate rate; raised errors use normal error/unwind charges. Segment hooks and automatic abandonment consume no Script Fuel or allocation. Finalization follows the boundary's existing checks and charges ([lifecycle contract](embedding/scoped-effects.md)).
- **Cleanup:** a cancelled Run's `finally` blocks are charged as any code is, but to its Cleanup Budget, not to its Fuel ([chapter 6](06-errors-and-limits.md#cancellation-and-stop)).
- **Not charged:** loading a code unit and running its initialiser, NFC when a Host builds a text value, and the Host's own work except for declared Capability costs and explicit synchronous or asynchronous charges.
- **Fuel Slices** count the same Fuel ([chapter 5](05-handlers-messages-and-scheduling.md#fuel-slices)).

### Formulas

A formula is a sum of terms: a whole number, or a measure, optionally multiplied by a whole number before it and divided by one after it, as in `3 + characters(result) / 16 + 2 * items(input)`. Each divided term rounds up on its own, so `characters(result) / 16` is 1 for 1 to 16 Characters. A measure of a value that isn't there, such as the result of an instruction that pushes nothing, is 0.

<!-- generated: costs.measures -->

| Measure | Counts |
| --- | --- |
| `size` | the logical size of the value, as the [[size]] table gives it |
| `contents` | the sum of the logical sizes of the values the value holds: a list's items, a map's keys and values, a range's ends, a Path's segments, a Function Value's captures |
| `characters` | the number of Characters, for text; 0 for any other value |
| `scalars` | the number of Unicode scalar values, for text; 0 for any other value |
| `utf8` | the length of the UTF-8 encoding, for text; 0 for any other value |
| `bytes` | the number of bytes, for Bytes; 0 for any other value |
| `items` | the number of items, for a list, of integers, for an integer range, and of segments, for a Path; 0 for any other value |
| `entries` | the number of keys, for a map; 0 for any other value |
| `digits` | the number of digits in the coefficient, 1 for a zero, for a number or the number of a Quantity; 0 for any other value |
| `scanned` | what the instruction examines, as its rate's `input` says |
| `steps` | at Join completion, the target-write Fuel defined by the join rate input; for `path-set` and `path-delete`, the summed allocation of their steps' writes, as their rate's input says; otherwise the Text Pattern matcher's steps: the threads in its list at each position, summed over the positions its runs reach (chapter 8, Running) |
| `program` | the number of instructions in a Text Pattern's compiled program (chapter 8, Compiling) |
| `frames` | the number of frames a catch search leaves or an offer lookup examines |
| `clauses` | the number of Handler Clauses a dispatch tries |
| `count` | the instruction's `count` operand, or 0 if it has none |
| `declared` | the Operation Declaration's per-call cost, which the Host sets |

| Subject | Is |
| --- | --- |
| `input` | the value the instruction works on, as its rate's `input` says |
| `result` | the value the instruction pushes, or the first of them |
| `v` | the value being measured, in a [[size]] formula |
| `x1` | a Built-in's first argument, and x2, x3, … the others |

<!-- end -->

- **Text measures:** `characters` counts Characters, so it covers segmenting text, and `scalars` covers work done per code point, such as NFC and case folding.
- **`input` and `scanned`** mean what each rate's "Input" column says.
- **Arguments:** in a Built-in's rate, `x1`, `x2`, … are its arguments, in order, defaults included.

### Logical sizes

The Allocation Budget and Persistent State count values by their logical size, as if nothing were shared ([ADR 0001](../docs/adr/0001-value-semantics.md)), so a value held twice counts twice, and a Core's sharing is never visible. Comparison charges count the same way: the `compare` rate counts a shared part at each occurrence, whether or not a Core compares it once (#890).

<!-- generated: costs.sizes -->

| Of | Logical size |
| --- | --- |
| nothing | `8` |
| boolean | `8` |
| number | `16` |
| quantity | `24` |
| text | `16 + utf8(v)` |
| bytes | `16 + bytes(v)` |
| list | `16 + 8 * items(v) + contents(v)` |
| map | `16 + 8 * entries(v) + contents(v)` |
| range | `16 + contents(v)` |
| path | `16 + 8 * items(v) + contents(v)` |
| instant | `16` |
| civil date | `16` |
| pattern | `16 + 8 * program(v)` |
| function | `32 + 8 * items(v) + contents(v)` |
| object | `16` |
| iterator | `24 + size(v)` |
| stepped iterator | `56 + size(v)` |
| replacement | `32 + contents(v)` |
| reader | `24 + size(v)` |
| deadline | `40` |
| frame | `64 + 8 * items(v) + contents(v)` |
| run | `96 + contents(v)` |
| message | `32 + contents(v)` |
| pending call | `48` |
| dispatch context | `96 + 8 * items(v) + contents(v)` |
| dispatch activation | `48 + contents(v)` |

<!-- end -->

- **Persistent State** is measured at each Segment's end, over everything the Script keeps ([chapter 6](06-errors-and-limits.md#limits)): each Script Variable's value, each message in its mailbox, and each suspended, ready, parked or preempted Run, which counts its frames, its pending calls and its Join's retained early answers or failure(s) (for `wait for first of`, at most the earliest-started failure seen so far; for `wait for each of`, all retained early answers and failure data/errors). A ready Run retains the answer or event it will resume with in place of the call it no longer waits on. A fired `wait for`'s event is its message, or Nothing, since its test's values are already in the slots it binds, in place of what they held. A cancelled Run awaiting cleanup retains the frames its remaining cleanup needs.
- **A frame's** `items` is its number of locals, and its `contents` the values in its locals and on its operand stack. A Run's `contents` is its real frames, dispatch contexts and activations, pending cleanup state as defined below, pending calls and retained answers; a message's is its arguments. A dispatch context's `items` is its pending argument count, and its `contents` is its original Error and pending argument Values. An activation's `contents` is its operand stack; its shared owner locals are counted only in the real owner frame.
- **An internal value** counts the value it holds as well: an iterator its list or range, a reader its Bytes, and a replacement its text and Matches.
- **The Allocation Budget** counts what each instruction's allocation formula says. An instruction that builds a value counts its size, and a write counts only the new part it puts in, not the whole it rebuilds ([ADR 0010](../docs/adr/0010-normative-lowering-onto-a-stack-abstract-machine.md)).

### Pending cleanup state

A cleanup-stack entry has no separate fixed logical size. Its control references,
Unwind Table entry, mode, search cursor and progress add no bytes beyond the
retained state below. This applies to both the running cleanup and queued
cleanup scopes; a reference to a frame, activation or context does not count
that control a second time.

- **Error mode:** retain the Error's dispatch context until propagation or
  replacement completes, even when no catch is being tested. Count its original
  Error by the dispatch-context formula. Count retained real frames and dispatch
  activations, including their operand stacks, even while a cleanup copy runs.
- **Acceptance:** retain the accepting dispatch context and its activation until
  exited cleanup finishes and the real owner resumes. The context still counts
  its original Error; acceptance has no pending argument Values.
- **Offer transfer:** retain the context, its original Error and the pending
  argument Values, including the `8 * items(v)` argument slots. Retain dispatch
  control while dispatch-local cleanup runs; when cleanup proceeds into the
  original scopes, discard the selection activation. The offering real owner
  and its locals remain until the action is entered.
- **Cancellation:** discard the interrupted dispatch contexts and their pending
  acceptance or offer transfer. Count each real owner and each dispatch
  activation needed by the remaining cleanup once. Truncate interrupted operand
  stacks to the iterator prefixes required by those cleanup entries; if a real
  owner is retained only for an activation's shared locals, retain no operand
  stack for that owner. Drop each owner or activation when no remaining cleanup
  needs it. An Error still held in an owner local counts as that local's value,
  even though its dispatch context has gone.

An Error-mode, acceptance or offer cleanup of a real frame shares its owner
locals, so the frame header, local slots and local Values count once. Its active
operand stack and the retained failed continuation's operand stack both count:
entering cleanup does not replace the retained operands. A cleanup running in
an activation uses the activation formula rather than adding a real frame;
distinct retained activations still count separately. Cancellation instead
keeps only the cleanup's required prefixes, as above. Values on distinct
retained stacks count at each occurrence under the usual logical-size rule.

These are Persistent State rules, not extra Allocation Budget or Fuel charges.
Save and restore preserve the same retained control and therefore its size
([chapter 10](10-save-and-restore.md#what-a-save-holds)).

### Rates

<!-- generated: costs -->

Cost Model **0**.

| Cost Model key | Fuel | Allocation | Input |
| --- | --- | --- | --- |
| `const` | `1` | 0 |  |
| `stack` | `1` | 0 |  |
| `slot` | `1` | 0 |  |
| `store-var` | `2` | 0 |  |
| `jump` | `1` | 0 |  |
| `branch` | `1` | 0 |  |
| `operator` | `2` | `size(result)` |  |
| `arithmetic` | `3 + digits(result) / 8` | `size(result)` |  |
| `power` | `8 + 2 * digits(result)` | `size(result)` |  |
| `concat` | `3 + scalars(result) / 16` | `size(result)` |  |
| `compare` | `2 + scanned / 16` | 0 | the two operands; `scanned` is the pairs compared in order, through the first that differs or to the end of the shorter, at every depth: a text pair counts Characters (their simple case foldings under `ignoring case`), a Bytes pair its bytes, a list pair counts each item pair plus what comparing it counts, a map pair counts each entry of the left operand, in its order, plus what comparing its value with the value under its key counts, a range pair counts what its ends count, a Function pair from one Lambda or named function counts each captured pair plus what comparing it counts, and a Path pair is scanned as a list pair of its segments; 0 for any other kind, and between two kinds. A part a value shares counts at each occurrence, as logical size does; a Core may compare a shared pair once, but charges for each occurrence it would have compared |
| `member` | `2 + scanned` | 0 | the list, map or range; `scanned` is, for each item compared through the first equal one, 1 plus what comparing it with the sought value counts under `compare`; 1 for an exact map lookup (or each scanned key under `fold`); or 2 for a range |
| `convert` | `4 + scalars(input) / 8 + scalars(result) / 8` | `size(result)` | the value converted |
| `search` | `4 + steps` | 0 | the text searched |
| `get-key` | `3` | 0 | the map, optional Nothing receiver, or Host Object; a Host Object's property also charges the value's conversion, as a Capability result does |
| `get-element` | `3 + scalars(input) / 8` | 0 | the selector; the Host's collection callback also charges its declared cost and the result's conversion, as a property getter does |
| `count-elements` | `3` | 0 | the Host Object; the Host's count callback also charges its declared cost and the result's conversion, as a property getter does |
| `list-elements` | `3 + items(result)` | `size(result)` | the Host Object; before the result's charge, the count callback and each member's callback also charge their declared cost and their result's conversion, as a property getter does |
| `property` | `3 + scalars(input) / 8 + items(result)` | `size(result)` | the value whose property is read |
| `chunk-get` | `3 + scanned / 8` | `size(result)` | the value read; `scanned` is the Characters or items from its start to the end of the chunk, code points for a `code point` chunk, and all of them when the chunk isn't there; `test-chunk` measures as a read of the chunk it tests |
| `chunk-set` | `4 + scalars(result) / 8 + items(result) / 8` | `size(input)` | the new part; the Fuel counts the whole rebuilt value, and the allocation only the new part (ADR 0010) |
| `set-key` | `4 + entries(result) / 16` | `8 + size(input)` | the new value |
| `path-get` | `scanned` | 0 | the Path; `scanned` is the summed Fuel of the steps taken, up to the first missing one, each charged exactly as the matching read is: a key step as `get-key`, and a position step as `chunk-get` of an `item` of that list, with its `scanned` term; `test-path` uses this rate |
| `path-set` | `scanned` | `steps` | the new part, or Nothing for `path-delete`; `scanned` is the summed Fuel of each step charged exactly as the matching Container write charges its level: a key step's read and write as `get-key` and `set-key`, a position step's as `chunk-get` and `chunk-set` of an `item`, with no read of the leaf, which is only written, and for `path-delete` the leaf as `delete-key` or `chunk-delete`; `steps` is the sum of those writes' allocations, each as its rate gives it |
| `make-path` | `2 + count + items(result) / 16` | `size(result)` |  |
| `append` | `3 + scalars(result) / 16` | `8 + size(input)` | the value appended |
| `set-property` | `10 + size(input) / 32` | 0 | the value set |
| `list` | `2 + count + items(result) / 16` | `size(result)` |  |
| `map` | `2 + 2 * count` | `size(result)` |  |
| `map-extend` | `4 + entries(result) / 16` | `size(result)` |  |
| `make-pattern` | `20 + 2 * program(result)` | `size(result)` |  |
| `bytes-field` | `3 + bytes(input) / 8` | `size(result)` | the field's value |
| `match` | `6 + steps` | `size(result)` | the text matched |
| `iterate` | `2` | `24` | an iterator shares its list, map, Path or range, so only the iterator itself is new |
| `iterate-by` | `2` | `56` | a stepped iterator shares its range and holds its step and cursor, so 56 bytes are new |
| `next` | `2` | `size(result)` | a map iterator constructs a `{key, value}` entry map and measures it as `result`; list, Path, range and replacement iterators share their snapshot and pass no `result`, so they allocate 0 |
| `make-closure` | `4 + count` | `size(result)` |  |
| `call` | `8` | 0 |  |
| `restricted-refusal` | `1` | 0 |  |
| `clause` | `4` | 0 | each Handler Clause a dispatch tries, charged at the clause body's first instruction |
| `return` | `2` | 0 |  |
| `test` | `1` | 0 |  |
| `bin-field` | `2 + bytes(result) / 8 + scalars(result) / 8` | `size(result)` | `result` is the value the field reads, which `bin-literal` has none of; for `bin-bits` it is the run's values, and their sizes add |
| `throw` | `10` | `48` | the `at` map the Core adds, when it adds one |
| `unwind` | `4 * frames` | 0 |  |
| `capability` | `10 + declared + size(result) / 32` | `size(result)` | the Operation's result, converted into Script values |
| `send` | `20 + size(input) / 32` | `size(input)` | the message, whose size counts toward the receiver's mailbox |
| `wait` | `10` | 0 |  |
| `join` | `10 + steps` | `size(result)` | completion only: steps is 1 per started local Result Target plus 3 per started Script Variable Result Target (all reached targets for `all` and `each`, or only the winner's target for `first`), including duplicates; reserve after applicable answers convert and are charged, before any target write; `size(result)` is the list (and outcome maps for `each`), or 0 for `first`; no completion target/allocation charge on failed or abandoned Joins, no registration charge, allocation or descriptor size |
| `timeout` | `2` | `40` | a deadline holds a mathematical microsecond count and the block's duration |
| `catch-accept` | `1` | 0 |  |
| `catch-next` | `1` | 0 |  |
| `choose-offer` | `8 + count` | 0 |  |
| `offer-lookup` | `4 * frames` | 0 |  |

<!-- end -->

### Built-in rates

Each Built-in has one rate ([ADR 0021](../docs/adr/0021-the-stdlib-is-a-small-built-in-core-plus-libraries-written-in-the-language.md)). The transcendental functions are charged a flat rate per call.

<!-- generated: costs.builtins -->

| Built-in | Fuel | Allocation | Input |
| --- | --- | --- | --- |
| `min` | `4 + scanned` | 0 | the values are the arguments, or a lone list argument's items; `scanned` is 1 for the first value, plus, for each later value examined through the first that can't be compared with the best so far, 1 plus what comparing it with the best so far counts under `compare` |
| `max` | `4 + scanned` | 0 | the values are the arguments, or a lone list argument's items; `scanned` is 1 for the first value, plus, for each later value examined through the first that can't be compared with the best so far, 1 plus what comparing it with the best so far counts under `compare` |
| `codePoint` | `3` | 0 |  |
| `fromCodePoint` | `4` | `size(result)` |  |
| `upper` | `4 + scalars(x1) / 4 + scalars(result) / 8` | `size(result)` |  |
| `lower` | `4 + scalars(x1) / 4 + scalars(result) / 8` | `size(result)` |  |
| `offset` | `4 + steps` | 0 |  |
| `isDisposed` | `2` | 0 |  |
| `objectKind` | `2` | `size(result)` |  |
| `rangeStart` | `2` | 0 |  |
| `rangeEnd` | `2` | 0 |  |
| `kindOf` | `2` | `size(result)` |  |
| `conforms` | `4 + scanned` | 0 | `scanned` is the Shape definition work and matching work of chapter 7's Shape checks: each Shape node and map entry examined in validation, the scalar values of each kind, Unit and Unit Kind text read, each value/Shape pair attempted, and for a text literal Shape compared against text, the Characters compared through the first that differs or the end of the shorter text, through the first mismatch or the end |
| `check` | `4 + scanned` | 0 | `scanned` is as for `conforms`; a successful `check` returns its first argument itself, so it allocates nothing |
| `explain` | `4 + scanned` | `size(result)` | `scanned` is as for `conforms`, but matching continues through every independently checkable failure, so every attempted pair counts, including each failed union alternative's |
| `functionArity` | `2` | `size(result)` |  |
| `functionName` | `2` | `size(result)` |  |
| `abs` | `3` | `size(result)` |  |
| `floor` | `3 + digits(x1) / 8` | `size(result)` |  |
| `ceiling` | `3 + digits(x1) / 8` | `size(result)` |  |
| `truncate` | `3 + digits(x1) / 8` | `size(result)` |  |
| `round` | `5 + digits(result) / 8` | `size(result)` |  |
| `sqrt` | `60` | `size(result)` |  |
| `exp` | `60` | `size(result)` |  |
| `ln` | `60` | `size(result)` |  |
| `log10` | `60` | `size(result)` |  |
| `power` | `60` | `size(result)` |  |
| `sin` | `60` | `size(result)` |  |
| `cos` | `60` | `size(result)` |  |
| `tan` | `60` | `size(result)` |  |
| `asin` | `60` | `size(result)` |  |
| `acos` | `60` | `size(result)` |  |
| `atan` | `60` | `size(result)` |  |
| `atan2` | `60` | `size(result)` |  |
| `degrees` | `60` | `size(result)` |  |
| `radians` | `60` | `size(result)` |  |
| `random` | `4` | `size(result)` |  |
| `bitAnd` | `4` | `size(result)` |  |
| `bitOr` | `4` | `size(result)` |  |
| `bitXor` | `4` | `size(result)` |  |
| `bitNot` | `4` | `size(result)` |  |
| `bitShiftLeft` | `4` | `size(result)` |  |
| `bitShiftRight` | `4` | `size(result)` |  |
| `bitRotateLeft` | `4` | `size(result)` |  |
| `bitRotateRight` | `4` | `size(result)` |  |
| `bitCount` | `4` | `size(result)` |  |
| `bitTest` | `4` | `size(result)` |  |
| `fromFloat64` | `8` | `size(result)` |  |
| `fromFloat32` | `8` | `size(result)` |  |
| `toFloat64` | `8` | `size(result)` |  |
| `toFloat32` | `8` | `size(result)` |  |
| `year` | `3` | 0 |  |
| `month` | `3` | 0 |  |
| `day` | `3` | 0 |  |
| `hour` | `3` | 0 |  |
| `minute` | `3` | 0 |  |
| `second` | `3` | 0 |  |
| `microsecond` | `3` | 0 |  |
| `weekday` | `4` | 0 |  |
| `dayOfYear` | `4` | 0 |  |
| `isoWeek` | `6` | 0 |  |
| `isoWeekYear` | `6` | 0 |  |
| `hasTime` | `2` | 0 |  |
| `toCivil` | `10 + 2 * scanned` | `size(result)` | `scanned` is the number of changes in Zone Rules given as `offset`, each checked and compared, and 0 for a fixed offset |
| `toInstant` | `10 + 2 * scanned` | `size(result)` | `scanned` is the number of changes in Zone Rules given as `offset`, each checked and compared, and 0 for a fixed offset |
| `offerAvailable` | `3 + utf8(x1) / 16` | 0 |  |
| `availableOffers` | `3 + scanned` | `size(result)` | `scanned` is the number of eligible offer declarations examined in the current recovery's bounded failure chain, including shadowed duplicates skipped during deduplication, and 0 outside recovery |

<!-- end -->


Dispatch context size includes `96 + 8 * argumentCount + contents(original Error and pending arguments)`; activation size is `48 + contents(operand stack)`. Owner-local storage and retained real frames count once. Separate holdings of the same Value count separately under the existing no-sharing rule. The Run's 96-byte base includes its offer-attempt counter.

### Changes to Cost Model 0

Cost Model 0 is provisional, so it changes in place, and each change is listed in [`costs.toml`](data/costs.toml). A change re-blesses every case blessed against it ([Appendix B](appendix-b-implementation-order.md#blessing-the-seed-corpus)). From Cost Model 1 on, a change is a new version.

<!-- generated: costs.changes -->

| Issue | Change |
| --- | --- |
| [#696](https://github.com/odogono/odgn-talk/issues/696) | call-restricted uses the call rate; refused restricted operations pay restricted-refusal only, with no operation allocation, Host charge or dynamic work; the frame restriction flag fits the existing frame header |
| [#115](https://github.com/odogono/odgn-talk/issues/115) | `next` and `replace-next` move from the `iterate` key to a new `next` key, at 2 Fuel and no allocation, since neither builds a value; `iterate` charged 24 allocation on every pass |
| [#115](https://github.com/odogono/odgn-talk/issues/115) | Dispatch charges the `clause` rate at the first instruction of each clause body it tries, together with that instruction's own charge, so a fault there has an instruction and a position |
| [#115](https://github.com/odogono/odgn-talk/issues/115) | An instruction checks its own limit (call depth, Text Pattern size or `MaxJoin`) before its Fuel and allocation, so an instruction that passes one faults on it and is never charged |
| [#126](https://github.com/odogono/odgn-talk/issues/126) | The `compare`, `member` and `chunk-get` rates say exactly what `scanned` counts, `test-chunk` measures as the read it tests, and a zero's coefficient has 1 digit |
| [#388](https://github.com/odogono/odgn-talk/issues/388) | Two-phase catch search charges frames left before cleanup, adds catch-accept/catch-next and replaces rethrow; Recovery Offer lookup and transfer add their declared Fuel and retained dispatch sizes |
| [#719](https://github.com/odogono/odgn-talk/issues/719) | Stage Nothing defaults with branch-not-nothing and pop, and optional map-key reads at the existing branch, stack and get-key rates; Cost Model 0 remains provisional. |
| [#722](https://github.com/odogono/odgn-talk/issues/722) | Language 1.0-rc.3 activates the Nothing-default and optional map-key read lowering under the prerelease exception, with no new rate; Cost Model 0 remains provisional and Cost Model 1 stays reserved for calibration. |
| [#788](https://github.com/odogono/odgn-talk/issues/788) | The `min` and `max` rates count every item they examine as `scanned`, the first included, through the item whose comparison fails |
| [#695](https://github.com/odogono/odgn-talk/issues/695) | The `conforms`, `check` and `explain` rates charge 4 Fuel plus `scanned` for Shape definition validation and matching, failed work included; `explain` also allocates its report's logical size and a successful `check` allocates nothing; Cost Model 0 remains provisional |
| [#890](https://github.com/odogono/odgn-talk/issues/890) | The `compare` rate counts the pairs a comparison examines at every depth, a shared part at each occurrence as logical size does, and the `member`, `min` and `max` rates count what comparing each item they examine counts; a Core may compare a shared pair once but charges for each occurrence; Cost Model 0 remains provisional |
| [#1132](https://github.com/odogono/odgn-talk/issues/1132) | The `min` and `max` rates scan their arguments, or a lone list argument's items, as they scanned a list's items; the rates are unchanged and Cost Model 0 remains provisional |
| [#1143](https://github.com/odogono/odgn-talk/issues/1143) | Add get-element and count-elements for Object Element References, at a 3-Fuel base plus the selector's scalars / 8, before each Host collection callback's declared cost and result conversion; Cost Model 0 remains provisional. |
| [#1350](https://github.com/odogono/odgn-talk/issues/1350) | Joins reserve 1 Fuel per started local Result Target and 3 per started Script Variable Result Target at successful completion, after answer conversion and charging and before any target write; no registration charge, extra allocation or descriptor logical size; Cost Model 0 remains provisional |
| [#1627](https://github.com/odogono/odgn-talk/issues/1627) | Add list-elements for `the elements of o` and element Whose Clauses, at a 3-Fuel base, then each collection callback's declared cost and result conversion, then items(result) Fuel and size(result) allocation for the list; Cost Model 0 remains provisional. |
| [#1754](https://github.com/odogono/odgn-talk/issues/1754) | A fired `wait for` writes its bound values into their slots when it fires, and while its Run is ready its event retains only its message, so Persistent State counts each bound value once, in place of what its slot held, with no extra slot per bind; Cost Model 0 remains provisional |
| [#2252](https://github.com/odogono/odgn-talk/issues/2252) | `toCivil` and `toInstant` charge 2 Fuel per change in Zone Rules given as their offset, on top of their base; a fixed offset costs as before; Cost Model 0 remains provisional |
| [#2365](https://github.com/odogono/odgn-talk/issues/2365) | Paths ([ADR 0184](../docs/adr/0184-paths-are-a-value-kind-written-as-path-literals.md)): the path size, Paths counted by items and contents, and the rates path-get (also test-path), path-set and make-path, each step charged exactly as the matching key or item read or write, a path-set leaf written but not read; `compare` scans a Path pair as a list pair of its segments |
| [#2364](https://github.com/odogono/odgn-talk/issues/2364) | Language 1.0-rc.4 activates Paths ([ADR 0184](../docs/adr/0184-paths-are-a-value-kind-written-as-path-literals.md)) under the prerelease exception, with no new rate; Cost Model 0 remains provisional and Cost Model 1 stays reserved for calibration. |
| [#2384](https://github.com/odogono/odgn-talk/issues/2384) | Language 1.0-rc.5 activates the Ask Word ([ADR 0185](../docs/adr/0185-an-operation-named-for-what-it-gives-is-asked-for.md)) under the prerelease exception, with no new rate; Cost Model 0 remains provisional and Cost Model 1 stays reserved for calibration. |
| [#2444](https://github.com/odogono/odgn-talk/issues/2444) | map-extend joins a map literal's spread and later entries ([ADR 0189](../docs/adr/0189-map-literals-take-shorthand-and-spread-entries-and-their-keys-stay-static.md)) at 4 + entries(result) / 16 Fuel and size(result) allocation; Cost Model 0 remains provisional. |
| [#2466](https://github.com/odogono/odgn-talk/issues/2466) | Add builtin.availableOffers ([ADR 0195](../docs/adr/0195-recovery-offer-introspection-checks-arity-and-lists-active-offers.md)) at 3 + scanned Fuel and size(result) allocation plus offer-lookup (4 * frames Fuel) inside recovery; builtin.offerAvailable stays unchanged for 1- and 2-argument calls; Cost Model 0 remains provisional. |
| [#2489](https://github.com/odogono/odgn-talk/issues/2489) | Map `member` charges `scanned = 1` (3 Fuel) for exact lookup or linear `1 + compare` per scanned key under `fold`, and map `next` allocates `size(result)` for each `{key, value}` entry map (0 for non-map iterators; [ADR 0198](../docs/adr/0198-maps-support-is-in-and-repeat-for-each-and-repeat-accepts-counting.md)); Cost Model 0 remains provisional. |
| [#2491](https://github.com/odogono/odgn-talk/issues/2491) | Joins gain `wait for first of` and `wait for each of` ([ADR 0199](../docs/adr/0199-joins-support-racing-with-first-and-settling-with-each.md)): `wait for first of` converts and charges only the winning answer, reserves `steps` only for the winner's Result Target, allocates 0 at `join-end`, and retains at most the earliest-started failure in Persistent State; `wait for each of` converts and charges every member's answer or failure `Data`, reserves `steps` for every reached target, and allocates `size(result)` covering the list and all outcome maps; Cost Model 0 remains provisional. |
| [#2503](https://github.com/odogono/odgn-talk/issues/2503) | Add `iterate-by` ([ADR 0200](../docs/adr/0200-repeat-for-each-can-walk-an-integer-range-by-a-signed-step.md)) at 2 Fuel and 56 bytes allocation, with `stepped iterator` size `56 + size(v)` (ordinary `iterator` stays `24 + size(v)` and `next` stays 2 Fuel, 0 allocation for range iterators); Cost Model 0 remains provisional. |
| [#2548](https://github.com/odogono/odgn-talk/issues/2548) | Language 1.0-rc.6 activates the syntax changes of ADRs 0187, 0188, 0190, 0198 and 0201 under the prerelease exception, with no new rate; Cost Model 0 remains provisional and Cost Model 1 stays reserved for calibration. |

<!-- end -->

## Fenced-text lowering

For literal pieces L0, L1, … Ln separated by holes e1, … en, after chapter 1 processing: emit `const L0` even when empty; for each hole emit its ordinary lowering then `concat`, followed by `const Li` and `concat` only if Li is nonempty. With no holes emit exactly one text constant. Never fold hole expressions. Constant-pool ordering, NFC, Fuel and allocation use the existing rules. The initial constant maps to the opener; generated hole concatenation and following literal-append instructions map to that hole's `${`; expression instructions retain their own positions.

### Prerelease Cost Model exception

While language 1.0 is unreleased and Cost Model is 0, a language prerelease revision may change lowering without advancing Cost Model 0. This explicit exception preserves the reservation of Cost Model 1 for calibration; the version-change requirement otherwise remains in force ([ADR 0053](../docs/adr/0053-backticks-interpolate-and-raw-fences-preserve-text.md)).

## Outside parity

- **Representation:** a Core's byte encoding, dispatch technique, value representation and any JIT ([ADR 0010](../docs/adr/0010-normative-lowering-onto-a-stack-abstract-machine.md)).
- **Fusion:** a Core may run several instructions as one only when the Fuel, the faulting instruction and a preemption opportunity at every boundary between them stay the same.
- **Pre-checks:** a Core may check a cheap bound before an instruction, or poll inside a long one, as long as the work it does stays proportional to the Fuel remaining.
